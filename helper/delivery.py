"""Local speech direction from text, relative volume and optional acoustic tags."""
import array
import io
import math
import re
import sys
import wave
from statistics import median

# Words per minute and linear gain. Only these trusted values reach the renderer.
PRESETS = {"happy": (188, 1.07), "excited": (205, 1.16), "shouting": (194, 1.45),
           "angry": (190, 1.23), "sad": (145, .83), "scared": (202, .92),
           "whisper": (151, .56), "sarcastic": (148, 1.02), "hesitant": (154, .9)}
CUES = {
    "whisper": r"whisper(?:s|ing|ed)?|quietly|under (?:his|her|their) breath",
    "sarcastic": r"sarcastic(?:ally)?|mock(?:ing|ingly|s)|scoffs|dryly",
    "shouting": r"shout(?:s|ing)?|yell(?:s|ing)?|scream(?:s|ing)?",
    "angry": r"angrily|angry|furious|snaps",
    "scared": r"afraid|scared|terrified|trembling|gasps",
    "sad": r"sad(?:ly)?|sobs?|sobbing|crying|tearfully",
    "happy": r"laughs?|laughing|chuckles?|giggles?|happily",
    "excited": r"excited(?:ly)?|cheers?",
}
DIRECTIONS = re.compile(r"\[([^\]]+)\]|\(([^)]+)\)|【([^】]+)】|（([^）]+)）")


def infer(text, emotion="", relative=None, event=""):
    """Use explicit delivery before acoustic hints. Ordinary statements stay neutral."""
    hints = " ".join("".join(row) for row in DIRECTIONS.findall(text)).casefold()
    for mood, pattern in CUES.items():
        if re.search(r"\b(?:" + pattern + r")\b", hints):
            return mood
    words = DIRECTIONS.sub("", re.sub("<[^>]*>", "", text)).strip()
    if (words.isupper() and len(words) >= 5 and words.endswith("!")) or re.search("[!！]{2,}$", words):
        return "shouting"
    tag = {"fear": "scared", "fearful": "scared", "surprised": "excited",
           "happiness": "happy", "anger": "angry", "sadness": "sad"}.get(emotion, emotion)
    if relative is not None and relative > 9:
        return "shouting"
    if tag in PRESETS:
        return tag
    if event == "laughter":
        return "happy"
    if relative is not None and relative < -12:
        return "whisper"
    if re.match(r"^(?:oh,? (?:great|really|sure)|yeah,? right)\b", words, re.I):
        return "sarcastic"
    if re.match(r"^(?:h(?:a ?){2,}|heh|ho ho|wow|hooray|yay)\b", words, re.I):
        return "happy"
    if "..." in words or "…" in words:
        return "hesitant"
    return "excited" if words.endswith(("!", "！")) else "neutral"


def direct(turns):
    levels = [t["dbfs"] for t in turns if isinstance(t.get("dbfs"), (float, int))
              and math.isfinite(t["dbfs"]) and -75 < t["dbfs"] <= 0]
    center = median(levels) if len(levels) >= 3 else None
    for t in turns:
        if t.get("mood") in PRESETS or t.get("mood") == "sound":
            continue
        level = t.get("dbfs")
        relative = level - center if center is not None and level in levels else None
        t["mood"] = infer(t.get("text") or " ", t.get("emotion"), relative, t.get("event"))
    return turns


def amplify(audio, factor):
    if factor == 1:
        return audio
    with wave.open(io.BytesIO(audio)) as source:
        params = source.getparams()
        values = array.array("h", source.readframes(source.getnframes()))
    if sys.byteorder != "little":
        values.byteswap()
    peak = max(map(abs, values))
    scale = min(factor, 32000 / max(1, peak))
    out = array.array("h", (round(x * scale) for x in values))
    if sys.byteorder != "little":
        out.byteswap()
    dest = io.BytesIO()
    with wave.open(dest, "wb") as target:
        target.setparams(params)
        target.writeframes(out.tobytes())
    return dest.getvalue()
