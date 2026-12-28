"""Optional speaker choices within a caption. Never change the parent script hash."""
import hashlib
import json
import math

from speech import SpeechError


def validate(parts, lines):
    spans = {str(line["index"]): line for line in lines}
    error = SpeechError(400, "Invalid caption parts.")
    if not isinstance(parts, dict):
        raise error
    for index, rows in parts.items():
        if index not in spans or not isinstance(rows, list) or not 2 <= len(rows) <= 64:
            raise error
        for row in rows:
            if (not isinstance(row, dict) or set(row) - {"name", "text", "start"}
                    or not isinstance(row.get("name", ""), str) or len(row.get("name", "")) > 100
                    or not isinstance(row.get("text"), str) or not row["text"].strip() or len(row["text"]) > 1000):
                raise error
            if "start" in row:
                t = row["start"]
                if (type(t) not in (float, int) or not spans[index]["start"] <= t < spans[index]["end"]
                        or not math.isfinite(t)):
                    raise error
    return parts


def fingerprint(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()[:32]


def register(cast, parts, speaker):
    """Bind keys to the entire ordered partition, including labels and supplied times."""
    keys, labels, edits = {}, {}, {}
    for line, rows in parts.items():
        tag = fingerprint([cast["mark"], line, rows])
        keys[line] = [f"{i}:{tag}" for i in range(len(rows))]
        saved = cast.get("turns", {}).get(line, {})
        for key, row in zip(keys[line], rows):
            if key in saved:
                edits.setdefault(line, {})[key] = saved[key]
            if line not in cast.get("fixed", {}):
                who = speaker(row.get("name", "").strip())
                if who is not None:
                    labels.setdefault(line, {})[key] = who
    cast.update(turn_keys=keys, turn_labels=labels, turns=edits,
                cast_id=fingerprint([cast["mark"], keys]))


def view(cast):
    if not cast.get("turn_keys"):
        return {}
    return {key: cast[key] for key in ("cast_id", "turn_keys", "turn_labels", "turns")}


def count_parts(cast, count, lines):
    for index, keys in cast.get("turn_keys", {}).items():
        parent, mood = lines.get(index, ("0", "neutral"))
        if mood == "sound":
            continue
        if index in lines:
            count[parent] -= 1
        saved = cast["turns"].get(index, {})
        labels = cast["turn_labels"].get(index, {})
        for key in keys:
            who = saved.get(key, labels.get(key, parent))
            count[who] = count.get(who, 0) + 1


def edit(cast, body):
    """Return the default line to change, or None for a voice or an individual part."""
    bad = SpeechError(400, "Choose a valid speaker and caption part. Reload if the captions changed.")
    if "cast_id" in body and body["cast_id"] != cast.get("cast_id"):
        raise bad
    if "part" in body or sum(field in body for field in ("line", "turn", "voice")) != 1:
        raise bad
    if "voice" in body:
        return None
    turn = body.get("turn", body)
    if not isinstance(turn, dict) or type(turn.get("line")) is not int:
        raise bad
    line = str(turn["line"])
    if "turn" in body:
        keys = cast.get("turn_keys", {}).get(line)
        if not keys:
            raise bad
        if set(turn) == {"line", "key"} and turn["key"] in keys:
            cast["turns"].setdefault(line, {})[turn["key"]] = body["who"]
            return None
        if set(turn) != {"line", "all"} or turn["all"] is not True:
            raise bad
        cast["turns"].pop(line, None)
    if line not in cast["lines"] and line not in cast.get("turn_keys", {}):
        raise bad
    cast.get("turn_labels", {}).pop(line, None)
    return line
