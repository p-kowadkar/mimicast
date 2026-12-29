"""Local casting uses explicit caption labels and the viewer's corrections only."""
import hashlib
import html
import json
import re
from collections import Counter

import casting
from delivery import direction
import turns
from cast_store import CastFiles
from speech import SpeechError, selected_backend

SOUND_LABELS = {
    "music", "applause", "laughter", "sighs", "laughs", "gasps", "screams",
    "panting", "gasping", "sighing", "laughing", "screaming", "sobbing", "coughing",
}
VOICE = re.compile(r"<v(?:\.[^\s<>]+)?\s+([^<>]{1,100})>")


def voice_label(text):
    """A WebVTT cue can repeat a voice tag across wraps. Leave shared cues to turns."""
    chunks = VOICE.split(text)
    if chunks[0] or len(chunks) == 1:
        return ""
    name = ""
    for raw, words in zip(chunks[1::2], chunks[2::2]):
        person = " ".join(html.unescape(raw).split())
        if (not person or len(person) > 100 or person.casefold() in SOUND_LABELS
                or not any(c.isalpha() for c in person) or "<" in person or ">" in person
                or (name and person.casefold() != name.casefold())):
            return ""
        if "<v" in words:
            return ""
        spoken, _, outside = words.partition("</v>")
        spoken = re.sub(r"<[^>]*>|\[[^\]]*\]|\([^)]*\)|【[^】]*】|（[^）]*）", "", spoken)
        if outside.strip() or not any(c.isalnum() for c in spoken):
            return ""
        name = name or person
    return name


def label(text):
    text = re.sub(r"^(?:(?:>>|[-–])\s*)?", "", text.strip())
    # A performance note can precede a speaker label.
    while (prefix := casting.LABEL.match(text)) and direction(prefix[0]):
        text = text[prefix.end():].lstrip()
    if text.startswith("<v"):
        return voice_label(text)
    match = casting.LABEL.match(text) or re.match(r"([^:：\n]{1,25})[:：]\s*", text)
    if not match or not text[match.end():].strip():
        return ""
    name = " ".join(match[1].split())
    if (not re.fullmatch(r"[^\W\d_][\w .’'-]*", name) or len(name.split()) > 3
            or name.casefold() in SOUND_LABELS):
        return ""
    # Avoid treating stage directions like [door opens] as names.
    return name if name.isupper() or name.istitle() or name.lower() == name.upper() else ""


def from_captions(body):
    lines, original = body["lines"], body["original"]
    under = casting.align(lines, original) if original else {}
    speakers, names, parts = {}, {}, {}
    for line in lines:
        heard = under.get(line["index"], [])
        name = label(line["text"])
        if not name and len(heard) == 1:
            name = label(heard[0])
        if name:
            who = speakers.setdefault(name.casefold(), str(len(speakers) + 1))
            names.setdefault(who, name)
        else:
            who = "0"
            names[who] = "Unlabelled"
        parts[str(line["index"])] = [who, "neutral"]
    return {"names": names, "lines": parts, "voices": {}, "series": body["title"]}


def missing_voice(cast, body):
    for line in body["lines"]:
        if "<v" in line["text"]:
            name = label(line["text"])
            who = cast["lines"][str(line["index"])][0]
            if name and (who == "0" or cast["names"][who].casefold() != name.casefold()):
                return True
    return "0" in cast["names"] and any("<v" in line["text"] for line in body["original"])


class LocalCasts(CastFiles):
    def __init__(self, folder, speech, config):
        super().__init__(folder / "local")
        self.speech, self.config = speech, config

    def voice_key(self, who, config):
        language = config.get("local_language", "en")
        return who if language == "en" else f"{language}:{who}"

    def version_path(self, video, mark):
        if not isinstance(mark, str) or not re.fullmatch(r"[0-9a-f]{64}", mark):
            raise SpeechError(500, "The local cast has an invalid caption identifier.")
        return self.path(video).with_suffix("") / f"{mark}.json"

    def begin(self, body, trace):
        video = body["video"]
        mark = hashlib.sha256(json.dumps([body["lines"], body["original"]], sort_keys=True).encode()).hexdigest()
        with self.lock:
            config = self.config()
            selected_backend(self.speech, config).require(config["local_voice"])
            cast = self.saved(video)
            hit = bool(cast and cast["mark"] == mark)
            current = None
            # Only discard a cached guess if we know the viewer never edited this cast.
            if hit and cast.get("edited") is False:
                hit = not any(name.casefold() in SOUND_LABELS for name in cast["names"].values())
                # Older versions kept these tags in the script but missed their names.
                if hit and missing_voice(cast, body):
                    current = from_captions(body)
                    hit = current["lines"] == cast["lines"] and all(
                        cast["names"].get(i) == name for i, name in current["names"].items())
            replace_active = not hit
            if replace_active:
                # The active file stays compatible with 0.3.0. Older casts have no
                # edit flag, so any of them could contain a manual line assignment.
                if cast and cast.get("edited", True):
                    previous = self.version_path(video, cast["mark"])
                    previous.parent.mkdir(exist_ok=True)
                    self.store(previous, cast)
                cast = self.load(self.version_path(video, mark), None)
                hit = bool(cast and cast["mark"] == mark)
                if not hit:
                    trace.mark("labels_start")
                    cast = {**(current or from_captions(body)), "mark": mark, "edited": False, "fixed": {}}
            register = "parts" in body and (body["parts"] or cast.get("turn_keys"))
            if register:
                self.register(cast, body["parts"])
            if replace_active or register:
                self.store(self.path(video), cast)
            result = self.render(cast)
            trace.mark("ready", hit=hit, calls=0)
            return result

    @staticmethod
    def register(cast, parts):
        # Older files have no per-line record of manual edits. Preserve their defaults.
        if "fixed" not in cast and cast.get("edited", True):
            cast["fixed"] = {i: who for i, (who, _) in cast["lines"].items()}
        names = cast["names"]
        by_name = {name.casefold(): who for who, name in names.items() if who != "0"}

        def speaker(name):
            if not name or name.casefold() in SOUND_LABELS:
                return None
            if name.casefold() not in by_name:
                who = str(len(by_name) + 1)
                names[who] = name
                by_name[name.casefold()] = who
            return by_name[name.casefold()]

        turns.register(cast, parts, speaker)

    def render(self, cast):
        config = self.config()
        speech = selected_backend(self.speech, config)
        default = speech.require(config["local_voice"])
        choices = [default] + [key for key in speech.voices if key != default]
        count = Counter(who for who, _ in cast["lines"].values())
        turns.count_parts(cast, count, cast["lines"])
        names = dict(cast["names"])
        # Offer one empty slot so even a completely unlabelled show can be corrected.
        if len(names) < 9 and all(count[who] or (cast.get("turn_keys") and not who.startswith("u")) for who in names):
            names[f"u{len(names)}"] = f"Speaker {len(names) + 1}"
        people = []
        for i, (who, name) in enumerate(sorted(names.items(), key=lambda pair: pair[0] != "0")):
            voice = cast["voices"].get(self.voice_key(who, config), choices[i % len(choices)])
            people.append({"id": who, "name": name, "voice": voice, "lines": count[who]})
        return {"state": "done", "series": cast["series"], "characters": people, "lines": cast["lines"],
                "voices": speech.status(default)["local_voices"], "rupees": 0, **turns.view(cast)}

    def view(self, video):
        with self.lock:
            cast = self.saved(video)
            return self.render(cast) if cast else {"state": "none"}

    def edit(self, body):
        video, who = body.get("video"), body.get("who")
        with self.lock:
            cast = self.saved(video) if isinstance(video, str) else None
            people = self.render(cast)["characters"] if cast else []
            person = next((p for p in people if p["id"] == who), None)
            if not person:
                raise SpeechError(400, "I don't know that character.")
            line = turns.edit(cast, body)
            cast["names"][who] = person["name"]
            if "voice" in body:
                voice = body["voice"]
                config = self.config()
                if not isinstance(voice, str) or voice not in selected_backend(self.speech, config).voices:
                    raise SpeechError(400, "Choose an installed local voice.")
                cast["voices"][self.voice_key(who, config)] = voice
            elif line is not None:
                cast["lines"][line][0] = who
                cast.setdefault("fixed", {})[line] = who
            cast["edited"] = True
            self.store(self.path(video), cast)
            return self.render(cast)

    def part(self, video, who):
        person = next((p for p in self.view(video).get("characters", []) if p["id"] == who), None)
        if not person:
            raise SpeechError(400, "Cast this video again to choose a local speaker.")
        return {"speaker": person["voice"]}
