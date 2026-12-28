"""Measure speaker grouping with fresh, labelled Mac speech. Never load or store a viewer's audio."""
import argparse
import sys
from itertools import combinations
from pathlib import Path
from time import perf_counter

import numpy as np

from measure import LINES, REPEAT, RATE, MODELS, generate, mix

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "helper"))
from scene_voices import SceneVoices


def scenes():
    for lang in ("ja", "ko"):
        basic = LINES[lang] + REPEAT[lang]
        yield lang, "return", basic
        suffix = basic[1][0].partition(" ")[2]
        voices = [f"{name} {suffix}" for name in ("Grandma", "Rocko", "Reed", "Grandpa", "Shelley", "Sandy")]
        order = (0, 1, 0, 2, 3, 1, 4, 2, 5, 4, 3, 5, 0, 1, 2, 3, 4, 5)
        yield lang, "crowd", [(voices[i], basic[(j + 3) % len(basic)][1]) for j, i in enumerate(order)]


def score(truth, guesses):
    """Count all pairs. A missing prediction never gets credit for two voices being equal."""
    if len(truth) != len(guesses):
        raise ValueError("One result per line required")
    kept = merged = split = 0
    for i, j in combinations(range(len(truth)), 2):
        same = truth[i] == truth[j]
        linked = guesses[i] is not None and guesses[i] == guesses[j]
        kept += same and linked
        merged += not same and linked
        split += same and not linked
    return dict(kept=kept, merged=merged, missed=split, unanswered=guesses.count(None))


def run(scene, rows):
    audio, spans = generate(rows)
    clean, noise = mix(audio)
    for kind, signal in (("clean", clean), ("noise", clean + noise)):
        scene.reset()
        predicted, times = [], []
        for start, end in spans.values():
            samples = signal[round(start * RATE):round(end * RATE)]
            began = perf_counter()
            result = scene.annotate(samples, [dict(start=0, end=len(samples) / RATE)], start=start)
            times.append((perf_counter() - began) * 1000)
            predicted.append(result[0]["who"])
        yield kind, score([name for name, _ in rows], predicted), round(np.median(times), 1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", type=Path, default=MODELS)
    args = parser.parse_args()
    matcher = SceneVoices(args.models)
    for language, group, script in scenes():
        for variation, counts, ms in run(matcher, script):
            print(language, group, variation, counts, f"median {ms} ms", flush=True)
