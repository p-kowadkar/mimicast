"""Optional captions-only score for Kosys! #3.4. Cue numbers are one-based in reports."""
import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "helper" / "data"
VIDEO = "YHvzxVRL3E8"

# OPAP-JP contributors, Kosys! ep. 3, CC BY 4.0. Adapted from S11 C32-C37.
# https://kosys.gitlab.io/kosys-ep03/docs/storyboard/S11/
# No dialogue in cue 111. Names are for scoring only, never fed to inference.
REFERENCE = {
    100: "Akane", 101: "Uyagawa", 102: "Uyagawa", 103: "Uyagawa",
    104: "Katsuragi", 105: "Katsuragi", 106: "Uyagawa", 107: "Uyagawa",
    108: "Uyagawa", 109: "Uyagawa", 110: "Uyagawa", 112: "Chloe", 113: "Kotani",
}


def score(truth, predicted):
    """Unknowns count as incorrect. An unknown transition is never a correct change."""
    keys = list(truth)
    known = [k for k in keys if predicted.get(k)]
    correct = [k for k in known if predicted[k] == truth[k]]
    changes, detected, missing = [], [], []
    for prev, cur in zip(keys, keys[1:]):
        if truth[prev] != truth[cur]:
            changes.append(cur)
        if prev not in known or cur not in known:
            missing.append(cur)
        elif predicted[prev] != predicted[cur]:
            detected.append(cur)
    hits = len(set(changes) & set(detected))
    return {"correct": len(correct), "total": len(keys), "identified": len(known),
            "correct_cues": correct, "change_before": changes, "predicted_change_before": detected,
            "missed_changes": sorted(set(changes) - set(detected)),
            "extra_changes": sorted(set(detected) - set(changes)), "unresolved_boundaries": missing,
            "change_f1": round(2 * hits / (len(changes) + len(detected)), 3) if changes or detected else None}


def cast_rows(cache=CACHE):
    matches = []
    for path in (cache / "casts").glob("*.json"):
        cast = json.loads(path.read_text())
        if cast.get("video") == VIDEO:
            matches.append(cast)
    if len(matches) != 1:
        raise ValueError(f"Expected one saved cast for {VIDEO}, found {len(matches)}")
    cast = matches[0]
    people = {c["id"]: c for c in cast["characters"]}
    rows = {}
    for cue in REFERENCE:
        key = str(cue - 1)
        who, mood = cast["lines"][key]
        person = people[who]
        rows[cue] = {"name": person["name"], "mood": mood,
                     "with_edits": people[cast.get("fixed", {}).get(key, who)]["name"]}
    return rows


def baseline(rows):
    return {key: score(REFERENCE, {i: row[key] for i, row in rows.items()})
            for key in ("name", "with_edits")}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=CACHE)
    print(json.dumps(baseline(cast_rows(parser.parse_args().cache)), indent=2))
