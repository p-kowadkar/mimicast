"""Compare anonymous speaker profiles and within-caption changes on local speech."""
import argparse
import json
from collections import defaultdict
from functools import cached_property, lru_cache, partial
from itertools import combinations
from pathlib import Path
from time import perf_counter

import numpy as np

import engine
from continuity import _match, _unit, follow, scenes, score_returns
from engine import RATE, WINDOW, mono16
from measure import compare, generate, mix


def combine(character, speaker):
    """Give each model the same cosine weight regardless of vector scale."""
    a, b = _unit(character), _unit(speaker)
    if a is None or b is None:
        return None
    return _unit(np.concatenate((a, b)))


def profile(history, sample, new_id, *, cautious=True, cutoff=.45):
    """Score the mean direction of earlier turns per person, avoiding marginal calls."""
    examples = defaultdict(list)
    for _, vector, person in history:
        examples[person].append(vector)
    scores = {}
    for person, vectors in examples.items():
        center = _unit(np.mean(vectors, axis=0))
        if center is not None:
            scores[person] = float(center @ sample)
    best = sorted(scores, key=scores.get, reverse=True)
    if not best or scores[best[0]] < (cutoff - .1 if cautious else cutoff):
        return new_id
    margin = .05 if cautious else 1e-5
    if scores[best[0]] < cutoff or (len(best) > 1 and scores[best[0]] - scores[best[1]] < margin):
        return None
    return best[0]


def pair_errors(truth, predicted):
    joined = split = unknown = 0
    pairs = list(zip(truth, predicted, strict=True))
    for (a, p), (b, q) in combinations(pairs, 2):
        if p is None or q is None:
            unknown += 1
        elif a != b and p == q:
            joined += 1
        elif a == b and p != q:
            split += 1
    n = len(pairs)
    return dict(joined=joined, split=split, unknown_pairs=unknown, pairs=n * (n - 1) // 2)


def dialogue(wave, separator):
    """Mirror live.js. Pad the last window with silence, never with later speech."""
    output = np.zeros_like(wave)
    hop = WINDOW // 2
    for i in range(0, len(wave), hop):
        chunk = wave[i:i + WINDOW]
        n = len(chunk)
        speech, _ = separator(np.pad(chunk, (0, WINDOW - n)))
        output[i:i + n] += speech[:n]
        if i:
            output[i:i + hop] *= .5
        if i + n == len(wave):
            break
    return output


def boundaries(turns, start, end):
    """Candidate speaker onsets within one cue. Ambiguous neighbours break the chain."""
    result = []
    previous = None
    latest_end = start
    for i, (a, b, who) in enumerate(turns):
        a, b = max(a, start), min(b, end)
        if a >= b:
            continue
        overlap = a < latest_end or (i + 1 < len(turns) and turns[i + 1][0] < b)
        latest_end = max(b, latest_end)
        if overlap or b - a < .35 or who is None:
            previous = None
            continue
        if previous is not None and who != previous:
            result.append(a)
        previous = who
    return result


def change_counts(spans, truth, detected):
    """Match an onset at most once within 350 ms of a reference speaker change."""
    expected = [a for i, (a, _) in enumerate(spans) if i and truth[i - 1] != truth[i]]
    remaining = iter(sorted(detected))
    onset = next(remaining, None)
    hits = 0
    for start in expected:
        while onset is not None and onset < start - .35:
            onset = next(remaining, None)
        if onset is not None and onset <= start + .35:
            hits += 1
            onset = next(remaining, None)
    return dict(changes=len(expected), hit=hits, missed=len(expected) - hits, extra=len(detected) - hits)


def cue_counts(turns, cues, spans, truth):
    """Test each caption independently. Adjacent test captions can overlap."""
    counts = []
    exact = 0
    for start, end in cues:
        detected = boundaries(turns, start, end)
        counts.append(len(detected))
        indexes = [i for i, (a, b) in enumerate(spans) if a < end and b > start]
        score = change_counts([spans[i] for i in indexes], [truth[i] for i in indexes], detected)
        if not score["missed"] and not score["extra"]:
            exact += 1
    return dict(inside_cues=counts, exact_cues=exact, total_cues=len(counts))


class Models:
    def __init__(self):
        import onnxruntime as ort
        ort.disable_telemetry_events()
        import sherpa_onnx as sh

        config = engine.engine_config()
        self.diarizer = sh.OfflineSpeakerDiarization(config)
        self.speaker = sh.SpeakerEmbeddingExtractor(config.embedding)
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        # Reuse the prepared model. Verify this is still current at openrouter.ai/models or the provider's docs.
        self.character = ort.InferenceSession(str(engine.MODELS / "anime.onnx"), options,
                                              providers=["CPUExecutionProvider"])

    @cached_property
    def separate(self):
        return engine.Separator()

    def extract(self, wave):
        samples = mono16(wave)
        if np.max(np.abs(samples)) < 1e-5:
            return {"character": None, "speaker": None}
        stream = self.speaker.create_stream()
        stream.accept_waveform(16000, samples)
        stream.input_finished()
        speaker = self.speaker.compute(stream) if self.speaker.is_ready(stream) else None
        character = self.character.run(None, {"waveform": samples[None]})[0][0]
        return {"character": character, "speaker": speaker}

    def turns(self, wave):
        if len(wave) < .15 * RATE or np.max(np.abs(wave)) < 1e-5:
            return []
        segments = self.diarizer.process(mono16(wave)).sort_by_start_time()
        return [(seg.start, seg.end, seg.speaker) for seg in segments]


def predict(models, wave, spans, isolate, *, observe=1.5):
    """Slice *before* isolation. A first decision never sees the rest of the line."""
    elapsed = []

    @lru_cache(maxsize=None)
    def extract(start, end):
        began = perf_counter()
        chunk = wave[round(start * RATE):round(end * RATE)]
        features = models.extract(dialogue(chunk, models.separate) if isolate else chunk)
        features["combined"] = combine(features["character"], features["speaker"])
        elapsed.append(1000 * (perf_counter() - began))
        return features

    methods = {"nearest": _match, "mean": partial(profile, cautious=False), "cautious": profile,
               "relaxed": partial(profile, cutoff=.30)}
    results = {}
    for key in ("character", "speaker", "combined"):
        for name, matcher in methods.items():
            results[key, name] = follow(spans, lambda a, b: extract(a, b)[key],
                                        observe=observe, matcher=matcher)
    return results, elapsed


def evaluate(models, wave, spans, truth, cues=None, *, observe=1.5, mix_only=False):
    if len(spans) != len(truth) or not spans or any(
            not 0 <= a < b <= len(wave) / RATE for a, b in spans):
        raise ValueError("Expected labelled spans inside the recording")
    sources = (False,) if mix_only else (False, True)
    for isolate in sources:
        source = "dialogue" if isolate else "mix"
        results, elapsed = predict(models, wave, spans, isolate, observe=observe)
        for (feature, method), predicted in results.items():
            matched = compare(dict(enumerate(truth)), dict(enumerate(predicted)))
            yield dict(source=source, feature=feature, method=method, observe_s=observe,
                       total=len(truth), grouped=matched["grouped"], assigned=matched["assigned"],
                       **score_returns(truth, predicted), **pair_errors(truth, predicted))

        # A separate retrospective pass. Its boundaries never enter the prefix matcher.
        track = dialogue(wave, models.separate) if isolate else wave
        began = perf_counter()
        turns = models.turns(track)
        seconds = perf_counter() - began
        changes = boundaries(turns, 0, len(wave) / RATE)
        yield dict(source=source, feature="offline", **change_counts(spans, truth, changes),
                   **cue_counts(turns, cues or [], spans, truth),
                   diarization_s=round(seconds, 3), samples=len(elapsed),
                   extract_p50_ms=round(float(np.median(elapsed)), 2) if elapsed else None)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", type=Path, default=engine.MODELS)
    parser.add_argument("--mix-only", action="store_true", help="Skip all separation")
    parser.add_argument("--observe", type=float, default=1.5, help="Seconds from the start of a turn")
    args = parser.parse_args()
    if not .35 <= args.observe <= 12:
        parser.error("Use 0.35 to 12 seconds of speech")
    engine.MODELS = args.models
    models = Models()
    for language in ("ja", "ko"):
        for case, lines in scenes(language):
            audio, times = generate(lines)
            speech, noise = mix(audio)
            windows = list(times.values())
            # Treat each adjacent pair as a single coarse caption, including same-speaker pairs.
            cues = [(a, b) for (a, _), (_, b) in zip(windows, windows[1:])]
            for row in evaluate(models, speech + noise, windows, [who for who, _ in lines], cues,
                                observe=args.observe, mix_only=args.mix_only):
                print(json.dumps(dict(language=language, scene=case, **row)), flush=True)
