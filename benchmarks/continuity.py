"""Compare local speaker grouping with short and scene-wide memory on fresh speech."""
import argparse
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from engine import MODELS, RATE, mono16
from measure import LINES, balanced, compare, generate, mix


def _unit(vector):
    if vector is not None:
        norm = np.linalg.norm(vector)
        if np.isfinite(norm) and norm > 0:
            return np.asarray(vector) / norm
    return None


def _match(history, sample, new_id):
    # The same exploratory cosine threshold as engine.cluster. Ties across people abstain.
    best = {}
    for _, vector, person in history:
        best[person] = max(best.get(person, -1), float(vector @ sample))
    ranked = sorted(best, key=best.get, reverse=True)
    if not ranked or best[ranked[0]] < .45:
        return new_id
    if len(ranked) > 1 and np.isclose(best[ranked[0]], best[ranked[1]]):
        return None
    return ranked[0]


def follow(spans, feature, *, observe=1.5, lookback=None, labels=None, edits=None, matcher=_match,
           confirmed_only=False):
    """Known chronological spans in seconds. Only use a completed line for later matches."""
    labels, edits = labels or {}, edits or {}
    answers, history = [], []
    previous_end = 0
    for i, (start, end) in enumerate(spans):
        if end <= start or (i and spans[i - 1][0] > start):
            raise ValueError("Expected ordered cues with positive duration")
        cutoff = min(end, start + observe)
        overlap = start < previous_end or (i + 1 < len(spans) and spans[i + 1][0] < end)
        previous_end = max(previous_end, end)
        if lookback is not None:
            history = [row for row in history if row[0] >= cutoff - lookback]
        person = edits.get(i, labels.get(i))
        confirmed = person is not None
        sample = None
        if not overlap and cutoff - start >= .35:
            sample = _unit(feature(start, cutoff))
            if person is None and sample is not None:
                person = matcher(history, sample, f"anonymous:{i}")
        answers.append(person)
        # The tail can help the next speaker decision, never the decision just made.
        if confirmed_only and not confirmed:
            continue
        if person is not None and sample is not None and i + 1 < len(spans):
            full = sample if cutoff == end else _unit(feature(start, end))
            if full is not None:
                history.append((start, full, person))
    return answers


def score_returns(truth, predicted):
    """Separate preserving the first voice on return from detecting the next change."""
    if len(truth) != len(predicted):
        raise ValueError("One prediction per cue required")
    first = {}
    returns = kept = correct = 0
    for i, (speaker, voice) in enumerate(zip(truth, predicted)):
        if i:
            changed = speaker != truth[i - 1]
            prev = predicted[i - 1]
            if voice is not None and prev is not None and changed == (voice != prev):
                correct += 1
            if changed and speaker in first:
                returns += 1
                if voice is not None and voice == first[speaker] and prev is not None and voice != prev:
                    kept += 1
        first.setdefault(speaker, voice)
    return dict(returns=returns, kept=kept, adjacent=max(0, len(truth) - 1), correct=correct)


def scenes(lang):
    lines = balanced(lang)
    yield "balanced", lines
    voices = list(dict.fromkeys(v for v, _ in LINES[lang]))
    order = (0, 1, 2, 1, 0, 0, 2, 2, 1)
    yield "reordered", [(voices[k], text) for k, (_, text) in zip(order, reversed(lines))]


def run(session, lines, observe, offset):
    audio, times = generate(lines)
    speech, noise = mix(audio)
    wave = speech + noise
    spans = [(max(0, a + offset), min(len(wave) / RATE, b + offset)) for a, b in times.values()]
    timings = []

    def feature(start, end):
        began = perf_counter()
        samples = mono16(wave[round(start * RATE):round(end * RATE)])
        vector = session.run(None, {"waveform": samples[None]})[0][0]
        timings.append(1000 * (perf_counter() - began))
        return vector

    for seconds in (12, None):
        timings.clear()
        predicted = follow(spans, feature, observe=observe, lookback=seconds)
        truth = [who for who, _ in lines]
        groups = compare(dict(enumerate(truth)), dict(enumerate(predicted)))
        yield dict(lookback_s=seconds, observe_s=observe, offset_s=offset,
                   grouped=groups["grouped"], total=len(lines), assigned=groups["assigned"],
                   **score_returns(truth, predicted), features=len(timings),
                   feature_p50_ms=round(float(np.median(timings)), 2) if timings else None)


if __name__ == "__main__":
    import onnxruntime as ort
    ort.disable_telemetry_events()

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", type=Path, default=MODELS)
    parser.add_argument("--observe", type=float, default=1.5, help="Seconds of each new cue to use")
    parser.add_argument("--offset-ms", type=int, default=0, help="Shift known caption boundaries")
    args = parser.parse_args()
    if not .35 <= args.observe <= 12 or abs(args.offset_ms) > 1000:
        parser.error("Use 0.35 to 12 seconds of speech and at most one second of shift")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    # Reuse the prepared local model. Verify this is still current at openrouter.ai/models or the provider's docs.
    session = ort.InferenceSession(str(args.models / "anime.onnx"), options,
                                   providers=["CPUExecutionProvider"])
    for language in ("ja", "ko"):
        for case, source in scenes(language):
            for report in run(session, source, args.observe, args.offset_ms / 1000):
                print(json.dumps(dict(language=language, scene=case, **report)), flush=True)
