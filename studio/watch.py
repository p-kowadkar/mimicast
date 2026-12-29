"""One watch: short windows of sound in memory, dialogue apart from the background, and lines to speak.

Positions are seconds on the page's own clock. A jump starts a new generation, and answers from an
earlier one are refused, so nothing from the old place can be heard at the new one.
"""
import threading
from collections import OrderedDict

import numpy as np

import shared  # noqa: F401
from delivery import direction
from languages import TranslationError, base, translate
from local_cast import label
from listen import Listener
from shared import Problem, Stale
from voices import Cast

RATE = 44100
HOP = 3 * RATE
WINDOW = 2 * HOP
KEEP = 48 * RATE
TRANSLATION_LIMIT = 400
SILENT = 1e-4
KNOW = 4  # seconds of a line that are enough to tell who it is


class Tape:
    """The last seconds of one track, addressed by absolute sample."""

    def __init__(self, start=0, keep=KEEP):
        self.start = self.end = start
        self.keep = keep
        self.data = np.zeros(0, np.float32)

    def write(self, at, samples):
        if not self.start <= at <= self.end:
            raise ValueError("Gap in the recording")
        kept = self.data[:at - self.start]
        self.data = np.concatenate([kept, samples.astype(np.float32, copy=False)])
        self.end = self.start + len(self.data)
        if len(self.data) > self.keep:
            self.data = self.data[-self.keep:].copy()
            self.start = self.end - self.keep

    def read(self, a, b):
        a, b = max(a, self.start), min(b, self.end)
        return self.data[a - self.start:b - self.start] if b > a else np.zeros(0, np.float32)


class Watch:
    def __init__(self, split, people, speech, source, target, ears=None, translator=translate):
        self.split, self.people, self.speech, self.translator = split, people, speech, translator
        self.cast = Cast(people.pitch if people is not None else None)
        self.translations = OrderedDict()
        self.state = threading.RLock()
        self.splitting = threading.Lock()
        self.reading = threading.Lock()
        self.generation = -1
        self.closed = False
        self.speak_in(source, target)
        self.ears, self.listener, self.serial = ears, None, 0
        self.begin(0, 0)

    def speak_in(self, source, target):
        try:
            self.source = base(source) if source else ""
            self.target = base(target)
        except TranslationError as error:
            raise Problem(400, str(error)) from None
        self.speech.backend(self.target)

    def begin(self, generation, start):
        with self.state:
            if generation <= self.generation:
                raise Stale
            self.generation = generation
            self.next = start
            self.tail = None
            self.dialogue, self.mixed = Tape(start), Tape(start)
            self.lines = {}
            self.origin = start
            self.fresh = True

    def current(self, generation):
        if self.closed or generation != self.generation:
            raise Stale

    def window(self, generation, start, pcm):
        """Six seconds in, the first three of them out as (dialogue, background).

        Neighbouring windows cross-fade over the three seconds they share.
        """
        with self.splitting:
            with self.state:
                self.current(generation)
                if start != self.next:
                    raise Problem(409, "The recording skipped. Start again.")
                tail = self.tail
            quiet = np.abs(pcm).max() < SILENT
            stems = np.zeros((2, WINDOW), np.float32) if quiet else self.split(pcm)
            out = stems[:, :HOP].copy()
            if tail is not None:
                fade = np.linspace(0, 1, HOP, endpoint=False, dtype=np.float32)
                out = tail * (1 - fade) + out * fade
            with self.state:
                self.current(generation)
                self.tail = stems[:, HOP:].copy()
                self.next = start + HOP
                self.mixed.write(start, pcm)
                self.dialogue.write(start, out[0])
                # Good enough to recognise who is speaking three seconds sooner. Replaced by the next window.
                self.dialogue.write(start + HOP, self.tail[0])
            return out

    def captions(self, generation, cues, source=""):
        """Give timed captions a speaker, a delivery and words in the dub language."""
        with self.reading:
            with self.state:
                self.current(generation)
                heard, first = self.dialogue.data.copy(), self.dialogue.start
            end = first + len(heard)
            rows, others = [], []
            for cue in cues:
                a = round(cue["start"] * RATE) - first
                b = min(round(cue["end"] * RATE), round((cue["start"] + KNOW) * RATE), end) - first
                row = {"id": cue["id"], "text": cue["text"], "start": a / RATE, "end": b / RATE, "heard": (a + first, b + first)}
                raw = cue.get("raw") or ""
                mood = direction(raw)
                if mood:
                    row["mood"] = mood
                name = cue.get("name") or label(raw)
                if name:
                    row["who"] = name
                if a < 0 or b - a < RATE // 10:
                    others.append({**row, "who": name or None, "mood": mood or "neutral"})
                    continue
                level = float(np.mean(heard[a:b] ** 2))
                row["dbfs"] = 10 * np.log10(level) if level > 1e-8 else -80.0
                rows.append(row)
            found = {r["id"]: r for r in others}
            if rows:
                found.update((r["id"], r) for r in self.people.annotate(heard, rows, start=first / RATE))
            rows = [{**found[c["id"]], "language": source or self.source or self.target} for c in cues]
            return self.finish(generation, cues, rows)

    def listen(self, generation, over=False):
        """Lines heard since the last call, for a show without captions."""
        with self.reading:
            with self.state:
                self.current(generation)
                heard, first = self.dialogue.data.copy(), self.dialogue.start
                mixed = self.mixed.data.copy()
                if not self.listener:
                    self.listener = Listener(self.ears, self.source)
                if self.fresh:
                    self.listener.restart(self.origin)
                    self.fresh = False
            spans, rows = [], []
            found = self.listener.listen(heard, first, over, mixed)
            for line, after in zip(found, [*found[1:], None]):
                if line["language"] == self.target:
                    continue  # already in the viewer's language, in the actor's own voice
                a, b = line["start"] - first, line["end"] - first
                level = float(np.mean(heard[a:b] ** 2))
                self.serial += 1
                ident = f"h{generation}-{self.serial}"
                until = min(line["end"] / RATE + 1, after["start"] / RATE if after else np.inf)
                spans.append({"id": ident, "start": line["start"] / RATE, "end": line["end"] / RATE,
                              "room": max(.3, until - line["start"] / RATE)})
                rows.append({"id": ident, "text": line["text"], "start": a / RATE, "end": b / RATE,
                             "heard": (line["start"], line["end"]), "language": line["language"],
                             "emotion": line["emotion"], "event": line["event"],
                             "dbfs": 10 * np.log10(level) if level > 1e-8 else -80.0})
            if not rows:
                return []
            return self.finish(generation, spans, self.people.annotate(heard, rows, start=first / RATE))

    def finish(self, generation, spans, rows):
        # Keep words across seeks, but always re-evaluate names, delivery and timing.
        keys = [(row["language"], self.target, row["text"]) for row in rows]
        with self.state:
            self.current(generation)
            answers = {k: self.translations[k] for k in keys if k in self.translations}
        pending = {}
        for key in keys:
            source, target, text = key
            if source == target:
                answers[key] = text
            elif key not in answers:
                pending.setdefault(source, {})[text] = key
        try:
            for source, batch in pending.items():
                translated = self.translator(list(batch), source, self.target)
                if (not isinstance(translated, list) or len(translated) != len(batch)
                        or any(not isinstance(t, str) or not t.strip() for t in translated)):
                    raise TranslationError("Local translation lost a line.")
                answers.update(zip(batch.values(), translated))
        except TranslationError as error:
            raise Problem(503, str(error)) from None
        voices = self.speech.backend(self.target).voices
        result = []
        with self.state:
            self.current(generation)
            for span, row, key in zip(spans, rows, keys):
                text = answers[key]
                if key[0] != key[1]:
                    self.translations[key] = text
                    self.translations.move_to_end(key)
                    if len(self.translations) > TRANSLATION_LIMIT:
                        self.translations.popitem(last=False)
                self.cast.join(row["who"])
                line = {"id": span["id"], "start": span["start"], "end": span["end"], "room": span["room"],
                        "who": row["who"], "mood": row["mood"], "text": text, "source": row["text"],
                        "language": row["language"]}
                self.lines[line["id"]] = {**line, "heard": row["heard"]}
                result.append({**line, "voice": self.cast.voice(line["who"], self.target, voices)})
            while len(self.lines) > 400:
                del self.lines[next(iter(self.lines))]
        return result

    def clip(self, generation, ident, gone=None):
        with self.state:
            self.current(generation)
            line = self.lines.get(ident)
            if not line:
                raise Stale
            line = dict(line)
            voice = self.cast.voice(line["who"], self.target, self.speech.backend(self.target).voices)
        left = lambda: self.closed or generation != self.generation or bool(gone and gone())
        audio = self.speech.say(self.target, line["text"], voice, line["mood"], line["room"], left)
        with self.state:
            self.current(generation)
        return audio

    def choose(self, who, voice):
        with self.state:
            self.cast.choose(who, self.target, voice, self.speech.backend(self.target).voices)

    def correct(self, generation, ident, who):
        """The viewer says who spoke. It also teaches the voice matching for the rest of this watch."""
        with self.reading:
            with self.state:
                self.current(generation)
                line = self.lines.get(ident)
                if not line:
                    raise Stale
                line["who"] = who
                self.cast.join(who)
                heard, first = self.dialogue.data.copy(), self.dialogue.start
            a, b = (at - first for at in line["heard"])
            if a >= 0 and a + RATE // 10 < b <= len(heard):
                self.people.annotate(heard, [{"start": a / RATE, "end": b / RATE, "who": who, "fixed": True,
                                              "text": line["source"]}], start=first / RATE)

    def view(self):
        voices = self.speech.choices(self.target)
        with self.state:
            return {"target": self.target, "people": self.cast.view(self.target, voices), "voices": voices}

    def close(self):
        with self.state:
            self.closed = True
            self.translations.clear()
            self.dialogue, self.mixed = Tape(), Tape()
            self.tail = None
            self.lines = {}
        with self.reading:
            self.people.reset()
        self.speech.clear()
