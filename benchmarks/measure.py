"""Independent macOS control. Synthesize fresh speech, mix in known effects and score the live path."""
import argparse
import json
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.optimize import linear_sum_assignment
from scipy.signal import lfilter, resample_poly

from engine import RATE, MODELS, mono16, voice_for_span
from scene import score

LINES = {
    "ja": [
        ("Kyoko", "あれ、もう電車が来たの？"),
        ("Flo (Japanese (Japan))", "まだだよ。あと五分くらい。"),
        ("Kyoko", "ちゃんと時刻表を見た？"),
        ("Eddy (Japanese (Japan))", "すみません、駅はどこですか？"),
        ("Flo (Japanese (Japan))", "この道をまっすぐ行ってください。"),
        ("Eddy (Japanese (Japan))", "ありがとう、助かりました。"),
    ],
    "ko": [
        ("Yuna", "지금 어디야? 나 벌써 도착했어."),
        ("Flo (Korean (South Korea))", "미안해, 버스를 놓쳤어."),
        ("Yuna", "괜찮아. 여기서 기다릴게."),
        ("Eddy (Korean (South Korea))", "주문하시겠어요?"),
        ("Flo (Korean (South Korea))", "따뜻한 커피 한 잔 주세요."),
        ("Eddy (Korean (South Korea))", "잠시만 기다려 주세요."),
    ],
}

REPEAT = {
    "ja": [
        ("Sandy (Japanese (Japan))", "ねえ、どこに行くつもり？"),
        ("Sandy (Japanese (Japan))", "もう帰る時間だよ。"),
        ("Kyoko", "ちょっと待って。忘れ物がある。"),
        ("Reed (Japanese (Japan))", "なにか探してるの？"),
        ("Kyoko", "青いかばん、見なかった？"),
        ("Reed (Japanese (Japan))", "あ、ここにあるよ。"),
    ],
    "ko": [
        ("Yuna", "오늘 저녁에 시간이 있어요?"),
        ("Reed (Korean (South Korea))", "오늘은 조금 바쁜데요."),
        ("Reed (Korean (South Korea))", "내일은 어때요?"),
        ("Sandy (Korean (South Korea))", "내일은 같이 영화 보러 가자."),
        ("Yuna", "그럼 저녁 여섯 시에 만나자."),
        ("Sandy (Korean (South Korea))", "좋아. 극장 앞에서 봐."),
    ],
}


def balanced(lang):
    """Four continuations and four changes. Use three voices with returning speakers."""
    voices = list(dict.fromkeys(voice for voice, _ in REPEAT[lang]))
    texts = [text for _, text in REPEAT[lang] + LINES[lang]]
    return [(voices[i], text) for i, text in zip((0, 0, 1, 2, 2, 2, 0, 1, 1), texts)]


def generate(lines):
    gap = np.zeros(round(RATE * .25), dtype="float32")
    chunks, spans, pos = [], {}, 0
    with tempfile.TemporaryDirectory() as tmp:
        for i, (voice, text) in enumerate(lines, 1):
            path = Path(tmp, f"{i}.aiff")
            subprocess.run(["say", "-v", voice, "-o", path, text], check=True)
            raw, rate = sf.read(path, dtype="float32")
            speech = resample_poly(raw, RATE, rate)
            if not len(speech) or not np.any(speech):
                raise ValueError(f"Empty output from {voice}")
            chunks.extend((gap, speech))
            pos += len(gap)
            spans[i] = (pos / RATE, (pos + len(speech)) / RATE)
            pos += len(speech)
    return np.concatenate([*chunks, gap]), spans


def mix(speech):
    rng = np.random.default_rng(42)
    noise = lfilter([.08], [1, -.96], rng.standard_normal(len(speech)))
    for start in rng.integers(0, len(speech) - RATE, 8):
        noise[start:start + RATE] += 4 * rng.standard_normal(RATE) * np.exp(-np.arange(RATE) / 1800)
    noise *= np.linalg.norm(speech) / (2 * np.linalg.norm(noise))
    scale = .9 / np.max(np.abs(speech + noise))
    return speech * np.float32(scale), (noise * scale).astype("float32")


def sdr(reference, estimate):
    return round(float(20 * np.log10(np.linalg.norm(reference) / np.linalg.norm(estimate - reference))), 2)


def compare(truth, predicted):
    """Find the best one-to-one relabeling after inference. This cannot tell us a speaker's name."""
    names = sorted(set(truth.values()))
    labels = sorted({x for x in predicted.values() if x})
    matrix = np.zeros((len(names), len(labels)))
    for cue, label in predicted.items():
        if label:
            matrix[names.index(truth[cue]), labels.index(label)] += 1
    a, b = linear_sum_assignment(matrix, maximize=True)
    scores = score(truth, predicted)
    return {"grouped": int(matrix[a, b].sum()), "total": len(truth), "assigned": scores["identified"],
            "change_f1": scores["change_f1"], "labels": list(predicted.values())}


def match_characters(dialogue, spans, truth):
    """Separate diagnostic with known boundaries. Compare every line to the other five by cosine."""
    import onnxruntime as ort
    ort.disable_telemetry_events()
    session = ort.InferenceSession(str(MODELS / "anime.onnx"), providers=["CPUExecutionProvider"])
    embeddings = []
    for start, end in spans.values():
        samples = mono16(dialogue[round(start * RATE):round(end * RATE)])
        embeddings.append(session.run(None, {"waveform": samples[None]})[0][0])
    features = np.array(embeddings)
    features /= np.linalg.norm(features, axis=1, keepdims=True)
    similarity = features @ features.T
    np.fill_diagonal(similarity, -np.inf)
    labels = np.array(list(truth.values()))
    return int(np.sum(labels == labels[similarity.argmax(axis=1)]))


def run(lang, lines, listen=False, pace=False, rolling=False):
    truth = {i: voice for i, (voice, _) in enumerate(lines, 1)}
    speech, spans = generate(lines)
    speech, bg = mix(speech)
    command = ["node", Path(__file__).with_name("probe.js")]
    if rolling:
        labels = {voice: i for i, voice in enumerate(dict.fromkeys(truth.values()))}
        expected = [dict(start=a, end=b, voice=labels[truth[i]]) for i, (a, b) in spans.items()]
        result = subprocess.check_output([*command, "--rolling", json.dumps(expected)],
                                         input=(speech + bg).astype("<f4").tobytes())
        print(json.dumps({"language": lang, **json.loads(result)}), flush=True)
        return
    if pace:
        command.append("--pace")
    output = subprocess.check_output(command, input=(speech + bg).astype("<f4").tobytes())
    header, data = output.split(b"\n", 1)
    report = json.loads(header)
    dialogue, residual = np.frombuffer(data, "<f4").reshape(2, len(speech))
    if listen:
        for name, wave in [("mix", speech + bg), ("dialogue", dialogue), ("background", residual)]:
            sf.write(MODELS.parent / f"{lang}-{name}.wav", wave, RATE)
    result = {"language": lang, "duration_s": round(len(speech) / RATE, 2),
              "separator_s": round(report["separator_s"], 2), "mix_sdr_db": sdr(speech, speech + bg),
              "speech_sdr_db": sdr(speech, dialogue), "effects_sdr_db": sdr(bg, residual),
              "nearest_voice_known_spans": match_characters(dialogue, spans, truth)}
    if pace:
        result.update(first_block_s=report["first_block_s"], after_capture_s=report["after_capture_s"])
    for track in ("original", "dialogue"):
        stats = report[track]
        turns = stats.pop("turns")
        groups = {field: compare(truth, {i: voice_for_span(turns, *span, field) for i, span in spans.items()})
                  for field in ("speaker", "character")}
        result[track] = {**stats, **groups, "emotions": [t["emotion"] for t in turns],
                         "languages": [t["language"] for t in turns]}
    print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--listen", action="store_true", help="Save synthetic comparison tracks in .local")
    cases = parser.add_mutually_exclusive_group()
    cases.add_argument("--repeat", action="store_true", help="Include consecutive lines by the same speaker")
    cases.add_argument("--balanced", action="store_true", help="Use equal numbers of changes and continuations")
    parser.add_argument("--pace", action="store_true", help="Feed samples at playback speed")
    parser.add_argument("--rolling", action="store_true", help="Measure speaker changes at playback speed")
    args = parser.parse_args()
    if args.rolling and args.listen:
        parser.error("--rolling skips separation and cannot save comparison tracks")
    for language, lines in (REPEAT if args.repeat else LINES).items():
        run(language, balanced(language) if args.balanced else lines, args.listen, args.pace, args.rolling)
