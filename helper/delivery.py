"""Local speech direction from text, relative volume and optional acoustic tags."""
import array
import io
import math
import re
import sys
import wave
from collections import OrderedDict
from functools import lru_cache
from statistics import median

# Words per minute, linear gain and steps of pitch. Only these trusted values reach the renderer.
PRESETS = {"happy": (188, 1.07, 3), "excited": (205, 1.16, 5), "shouting": (194, 1.6, 4),
           "angry": (190, 1.3, 2), "sad": (145, .83, -2), "scared": (202, .92, 6),
           "whisper": (151, .5, -1), "sarcastic": (148, 1.02, -1), "hesitant": (154, .9, 0)}
LOUDEST = 32000
BENDS = 20000  # samples below this keep their shape, and the rest are squeezed under the limit
CUES = {
    "whisper": r"whisper(?:s|ing|ed)?|quietly|under (?:his|her|their) breath|小声|囁く|ささやき|속삭임|소곤소곤|फुसफुसाकर",
    "sarcastic": r"sarcastic(?:ally)?|mock(?:ing|ingly|s)|scoffs|dryly|皮肉|비꼬며|व्यंग्य",
    "shouting": r"shout(?:s|ing)?|yell(?:s|ing)?|scream(?:s|ing)?|叫ぶ|大声|외침|소리치며|चिल्लाकर",
    "angry": r"angrily|angry|furious|snaps|怒って|화내며|गुस्से में",
    "scared": r"afraid|scared|terrified|trembling|gasps",
    "sad": r"sad(?:ly)?|sobs?|sobbing|crying|tearfully|泣きながら|울면서|रोते हुए",
    "happy": r"laughs?|laughing|chuckles?|giggles?|happily|笑い|笑う|웃음|हँसते हुए",
    "excited": r"excited(?:ly)?|cheers?",
}
DIRECTIONS = re.compile(r"\[([^\]]+)\]|\(([^)]+)\)|【([^】]+)】|（([^）]+)）")


def direction(text):
    """Only bracketed performance hints can override a delivery choice."""
    hints = " ".join("".join(row) for row in DIRECTIONS.findall(text)).casefold()
    if not hints:
        return None
    for mood, pattern in CUES.items():
        if re.search(r"(?<!\w)(?:" + pattern + r")(?!\w)", hints):
            return mood
    return None


def infer(text, emotion="", relative=None, event=""):
    """Use explicit delivery before acoustic hints. Ordinary statements stay neutral."""
    explicit = direction(text)
    if explicit:
        return explicit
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


def _level(turn):
    db = turn.get("dbfs")
    if (turn.get("event") not in ("noise", "music", "applause", "silence", "laughter")
            and turn.get("mood") != "sound" and type(db) is not bool
            and isinstance(db, (float, int)) and math.isfinite(db) and -75 < db <= 0):
        return db
    return None


def _direct(turn, level, center):
    if turn.get("mood") not in PRESETS and turn.get("mood") != "sound":
        relative = level - center if level is not None and center is not None else None
        turn["mood"] = infer(turn.get("text") or " ", turn.get("emotion"), relative, turn.get("event"))


def direct(turns):
    levels = [db for t in turns if (db := _level(t)) is not None]
    center = median(levels) if len(levels) >= 3 else None
    for turn in turns:
        _direct(turn, _level(turn), center)
    return turns


class SceneLevels:
    """Compare a line against recent speech even when windows arrive one line at a time."""

    def __init__(self):
        self.recent = OrderedDict()

    def direct(self, turns, start):
        for turn in sorted(turns, key=lambda row: row["start"]):
            key = (round((start + turn["start"]) * 1000), round((start + turn["end"]) * 1000))
            who = turn.get("who")
            level = _level(turn)
            if key in self.recent:
                # A correction or a replay is the same observation, not an extra vote.
                level, _, center = self.recent[key]
                self.recent[key] = (level, who, center)
            elif level is not None:
                prior = [(db, person) for (_, end), (db, person, _) in self.recent.items()
                         if 0 <= key[0] - end <= 45000]
                own = [db for db, person in prior if who and person == who]
                baseline = own if len(own) >= 3 else [db for db, _ in prior]
                center = median(baseline) if len(baseline) >= 3 else None
                self.recent[key] = (level, who, center)
                if len(self.recent) > 64:
                    self.recent.popitem(last=False)
            else:
                center = None
            _direct(turn, level, center)
        return turns


@lru_cache(maxsize=16)
def curve(factor):
    """What each sample size becomes. Installed voices already peak near the limit, so a plain gain can't raise them."""
    room = LOUDEST - BENDS
    return array.array("h", (round(y if (y := x * factor) <= BENDS else BENDS + room * math.tanh((y - BENDS) / room))
                             for x in range(32769)))


def amplify(audio, factor):
    if factor == 1:
        return audio
    with wave.open(io.BytesIO(audio)) as source:
        params = source.getparams()
        values = array.array("h", source.readframes(source.getnframes()))
    if sys.byteorder != "little":
        values.byteswap()
    if max(map(abs, values)) * factor <= LOUDEST:
        out = array.array("h", (round(x * factor) for x in values))
    else:
        louder = curve(factor)
        out = array.array("h", (louder[x] if x >= 0 else -louder[-x] for x in values))
    if sys.byteorder != "little":
        out.byteswap()
    dest = io.BytesIO()
    with wave.open(dest, "wb") as target:
        target.setparams(params)
        target.writeframes(out.tobytes())
    return dest.getvalue()
