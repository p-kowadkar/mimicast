"""Score listening without captions on original scenes, where every line and speaker is known.

    ../benchmarks/.venv/bin/python measure_listening.py [ja ko en gaps mixed] [--target hi] [--told] [--noise 2.5]

`ja-tune-0` to `ko-last-2` are the scenes in tests/controls.py, in different voices and with short answers.

`spare` is how long before its turn a voice was ready, with the player's shortest delay.
"""
import argparse
import json
import re
import sys
from pathlib import Path
from time import perf_counter

sys.path.insert(0, str(Path(__file__).resolve().parent / "tests"))
import shared  # noqa: F401
import numpy as np

import controls
from engine import memory
from fixture import scene
from listen import distance, letters
from studio import Models
from voices import Speech
from watch import HOP, RATE, WINDOW, Watch

DELAY = 14


def after(first, second):
    """One scene following another."""
    shift = len(first[0]) / RATE
    later = [{**line, "start": line["start"] + shift, "end": line["end"] + shift} for line in second[2]]
    return np.concatenate([first[0], second[0]]), np.concatenate([first[1], second[1]]), first[2] + later


def build(name):
    if "-" in name:
        language, part, number = name.split("-")
        return scene(language, script=controls.script(language, part, int(number)))
    if name == "gaps":  # nobody speaks for a while, then answers come fast
        return scene("ja", gap=.25, first=17)
    return after(scene("ja"), scene("ko")) if name == "mixed" else scene(name)


def compare_line(expected, parts):
    """Keep the character score comparable and flag word breaks it would miss."""
    heard = " ".join(parts)
    errors = distance(letters(expected), letters(heard))
    # Punctuation and a turn boundary can both separate words.
    def words(text):
        return re.findall(r"[^\W_]+", text.lower())

    return errors, errors == 0 and words(expected) != words(heard)


def score(name, models, target, told=False, noise=1):
    dialogue, background, truth = build(name)
    mix = np.concatenate([dialogue + noise * background, np.zeros(2 * WINDOW, "float32")])
    watch = Watch(models.split, models.people(), Speech(), name[:2] if told else "", target, models.ears)
    heard, spare, asked, free = [], [], [], 0
    for at in range(0, len(dialogue), HOP):
        arrived = (at + WINDOW) / RATE
        began = perf_counter()
        watch.window(0, at, mix[at:at + WINDOW])
        middle = perf_counter()
        lines = watch.listen(0, over=at + HOP >= len(dialogue))
        asked.append(perf_counter() - middle)
        free = max(free, arrived)
        for line in lines:
            watch.clip(0, line["id"])
            spare.append(line["start"] + DELAY - free - (perf_counter() - began))
        free += perf_counter() - began
        heard += lines
    names, wrong, missing, errors, size, exact = {}, 0, 0, 0, 0, 0
    word_breaks_wrong = 0
    for line in truth:
        mine = [h for h in heard if line["start"] < (h["start"] + h["end"]) / 2 < line["end"]]
        missing += not mine
        size += len(letters(line["text"]))
        apart, changed_breaks = compare_line(line["text"], [h["source"] for h in mine])
        word_breaks_wrong += changed_breaks
        errors, exact = errors + apart, exact + (not apart)
        for h in mine:
            wrong += h["who"] is not None and names.setdefault(line["who"], h["who"]) != h["who"]
    inside = [h for h in heard if any(t["start"] < (h["start"] + h["end"]) / 2 < t["end"] for t in truth)]
    return {"scene": name, "target": target, "lines": len(truth), "heard_as": len(heard), "missing": missing,
            "invented": len(heard) - len(inside), "overlapping": sum(b["start"] < a["end"] for a, b in zip(heard, heard[1:])),
            "letters_wrong": f"{errors}/{size} {100 * errors / size:.0f}%", "heard_exactly": exact, "word_breaks_wrong": word_breaks_wrong,
            "wrong_speaker": wrong, "not_sure_who": sum(not h["who"] for h in heard), "speakers_merged": len(names) - len(set(names.values())),
            "language": watch.listener.language(), "languages": sorted({h["language"] for h in heard}),
            "late": sum(s < 0 for s in spare), "least_spare_s": round(min(spare, default=0), 1),
            "slowest_listen_s": round(max(asked), 2), "peak_memory_gb": round(memory() / 1024, 2)}, [(round(h["start"], 1), h["who"], h["source"], h["text"]) for h in heard]


def main():
    options = argparse.ArgumentParser()
    options.add_argument("scenes", nargs="*", default=["ja", "ko", "en", "gaps", "mixed"])
    options.add_argument("--target", default="en")
    options.add_argument("--told", action="store_true", help="choose the show's language instead of leaving it to be found")
    options.add_argument("--noise", type=float, default=1, help="how loud the music and effects are")
    options.add_argument("--lines", action="store_true")
    options = options.parse_args()
    models = Models()
    models.load()
    if models.error:
        raise SystemExit(models.error)
    for name in options.scenes:
        result, lines = score(name, models, options.target, options.told, options.noise)
        print(json.dumps(result), flush=True)
        if options.lines:
            for line in lines:
                print("  ", *line, flush=True)


if __name__ == "__main__":
    main()
