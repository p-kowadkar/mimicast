"""Score listening without captions on original scenes, where every line and speaker is known.

    ../benchmarks/.venv/bin/python measure_listening.py [ja ko en gaps mixed] [--target hi]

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

from fixture import scene
from studio import Models
from voices import Speech
from watch import HOP, RATE, WINDOW, Watch

DELAY = 14


def letters(text):
    return re.sub(r"[\W_]", "", text).lower()


def edits(a, b):
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        last, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            last, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, last + (x != y))
    return row[-1]


def after(first, second):
    """One scene following another."""
    shift = len(first[0]) / RATE
    later = [{**line, "start": line["start"] + shift, "end": line["end"] + shift} for line in second[2]]
    return np.concatenate([first[0], second[0]]), np.concatenate([first[1], second[1]]), first[2] + later


def build(name):
    if name == "gaps":  # nobody speaks for a while, then answers come fast
        return scene("ja", gap=.25, first=17)
    return after(scene("ja"), scene("ko")) if name == "mixed" else scene(name)


def score(name, models, target):
    dialogue, background, truth = build(name)
    mix = np.concatenate([dialogue + background, np.zeros(2 * WINDOW, "float32")])
    watch = Watch(models.split, models.people(), Speech(), "", target, models.ears)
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
    names, wrong, missing, errors, size = {}, 0, 0, 0, 0
    for line in truth:
        mine = [h for h in heard if line["start"] < (h["start"] + h["end"]) / 2 < line["end"]]
        missing += not mine
        size += len(letters(line["text"]))
        errors += edits(letters(line["text"]), letters("".join(h["source"] for h in mine)))
        for h in mine:
            wrong += h["who"] is not None and names.setdefault(line["who"], h["who"]) != h["who"]
    inside = [h for h in heard if any(t["start"] < (h["start"] + h["end"]) / 2 < t["end"] for t in truth)]
    return {"scene": name, "target": target, "lines": len(truth), "heard_as": len(heard), "missing": missing,
            "invented": len(heard) - len(inside), "overlapping": sum(b["start"] < a["end"] for a, b in zip(heard, heard[1:])),
            "letters_wrong": f"{100 * errors / size:.0f}%", "wrong_speaker": wrong, "not_sure_who": sum(not h["who"] for h in heard), "speakers_merged": len(names) - len(set(names.values())),
            "language": watch.listener.language(), "languages": sorted({h["language"] for h in heard}),
            "late": sum(s < 0 for s in spare), "least_spare_s": round(min(spare, default=0), 1),
            "slowest_listen_s": round(max(asked), 2)}, [(round(h["start"], 1), h["who"], h["source"], h["text"]) for h in heard]


def main():
    options = argparse.ArgumentParser()
    options.add_argument("scenes", nargs="*", default=["ja", "ko", "en", "gaps", "mixed"])
    options.add_argument("--target", default="en")
    options.add_argument("--lines", action="store_true")
    options = options.parse_args()
    models = Models()
    models.load()
    if models.error:
        raise SystemExit(models.error)
    for name in options.scenes:
        result, lines = score(name, models, options.target)
        print(json.dumps(result), flush=True)
        if options.lines:
            for line in lines:
                print("  ", *line, flush=True)


if __name__ == "__main__":
    main()
