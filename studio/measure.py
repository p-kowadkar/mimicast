"""Score the separation on original scenes, where the real dialogue and background are known.

    ../benchmarks/.venv/bin/python measure.py
"""
import json
import sys
from pathlib import Path
from time import perf_counter

sys.path.insert(0, str(Path(__file__).resolve().parent / "tests"))
import shared  # noqa: F401
import numpy as np

from fixture import scene
from studio import Models
from voices import Speech
from watch import HOP, RATE, WINDOW, Watch


def db(part, whole):
    return round(10 * np.log10(float(np.sum(part ** 2)) / float(np.sum(whole ** 2)) + 1e-12), 1)


def share(track, reference):
    """How much of `reference` is in `track`, whatever else is there."""
    return float(track @ reference / (reference @ reference))


def main():
    models = Models()
    models.load()
    if models.error:
        raise SystemExit(models.error)
    for language in ("ja", "ko", "en"):
        dialogue, background, lines = scene(language)
        mix = np.concatenate([dialogue + background, np.zeros(2 * WINDOW, "float32")])
        watch = Watch(models.split, None, Speech(), "", "en")
        parts, times = [], []
        for at in range(0, len(dialogue), HOP):
            began = perf_counter()
            parts.append(watch.window(0, at, mix[at:at + WINDOW]))
            times.append(perf_counter() - began)
        voice, rest = np.concatenate(parts, axis=1)[:, :len(dialogue)]
        spoken = np.zeros(len(dialogue), bool)
        for line in lines:
            spoken[round(line["start"] * RATE):round(line["end"] * RATE)] = True
        d, b, v, r = dialogue[spoken], background[spoken], voice[spoken], rest[spoken]
        print(json.dumps({
            "scene": language, "seconds": round(len(dialogue) / RATE, 1),
            "dialogue_to_background_db": db(d, b),
            "dialogue_left_in_background_db": round(20 * np.log10(abs(share(r, d)) + 1e-6), 1),
            "background_error_during_speech_db": db(r - b, b),
            "background_error_between_lines_db": db(rest[~spoken] - background[~spoken], background[~spoken]),
            "dialogue_error_db": db(v - d, d),
            "slowest_window_s": round(max(times), 2), "median_window_s": round(float(np.median(times)), 2)}))


if __name__ == "__main__":
    main()
