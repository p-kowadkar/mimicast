"""Speech for the studio: who gets which installed voice, and a bounded number of lines at once."""
import json
import threading
from collections import OrderedDict
from contextlib import contextmanager
from math import log2
from weakref import WeakValueDictionary

import shared  # noqa: F401  (puts the helper on the path)
from shared import Problem
from speech import PREFERRED, TONES, Cancelled, SpeechError, local_speech

AT_ONCE = 3  # one Mac voice engine gains nothing from more
KEEP_BYTES = 48 * 1024 * 1024
# How high the installed Mac voices speak, in Hz, measured on a question and an answer.
PITCH = {"Samantha": 181, "Karen": 192, "Daniel": 132, "Rishi": 115, "Moira": 193, "Tessa": 188, "Aman": 131, "Tara": 199,
         "Eddy": 133, "Flo": 260, "Fred": 106, "Grandma": 126, "Grandpa": 104, "Kathy": 212, "Ralph": 79, "Reed": 116,
         "Rocko": 90, "Sandy": 305, "Shelley": 196, "Lekha": 239}
MOVED = {"low": -5, "high": 3, "warm": -2.5}  # semitones, for the extra tones of one voice
assert set(MOVED) == {tone for tone, _ in TONES}


def height(name):
    """Semitones above 1 Hz, or None for a voice that hasn't been measured."""
    short, _, tone = name.partition(", ")
    return 12 * log2(PITCH[short]) + MOVED.get(tone, 0) if short in PITCH else None


class Cast:
    """People keep their number when the language changes, even if that language has one voice."""

    def __init__(self, pitch=None):
        self.people = []
        self.chosen = {}
        self.pitch = pitch  # tells how high somebody speaks in the original, in Hz
        self.given = {}

    def join(self, who):
        if who and who not in self.people:
            self.people.append(who)

    def voice(self, who, language, voices):
        names = list(voices)
        picked = self.chosen.get((language, who))
        if picked in voices:
            return picked
        if who not in self.people:
            return names[0]
        if self.given.get((language, who)) not in voices:
            self.given[language, who] = self.nearest(who, language, voices) or self.in_turn(who, language, names)
        return self.given[language, who]

    def used(self, language):
        return {self.chosen.get((language, p)) or self.given.get((language, p)) for p in self.people}

    def in_turn(self, who, language, names):
        # Use the default voice last, before the first known speaker has to share.
        first = self.people.index(who) + 1
        turns = [names[(first + i) % len(names)] for i in range(len(names))]
        if not self.pitch:
            return turns[0]
        taken = self.used(language)
        if turns[0] not in taken:
            return turns[0]
        # A manual edit took the usual slot. Reuse the freed slot before the fallback voice.
        return next((name for name in turns if name != names[0] and name not in taken),
                    names[0] if names[0] not in taken else turns[0])

    def nearest(self, who, language, voices):
        """An unused voice about as high as the original one. Newer voices count as five semitones nearer."""
        hz = self.pitch and self.pitch(who)
        if not hz:
            return None
        heights = {ident: height(voices[ident][0]) for ident in voices}
        if None in heights.values():
            return None
        used = self.used(language)
        free = [ident for ident in list(voices)[1:] if ident not in used]
        return min(free, default=None, key=lambda ident: abs(heights[ident] - 12 * log2(hz))
                   + 5 * (voices[ident][0] not in PREFERRED))

    def choose(self, who, language, voice, voices):
        if who not in self.people:
            raise Problem(400, "I don't know that speaker.")
        if voice not in voices:
            raise Problem(400, "Choose an installed voice.")
        self.chosen[language, who] = voice

    def view(self, language, voices):
        return [{"who": who, "voice": self.voice(who, language, voices)} for who in self.people]


class Speech:
    def __init__(self, system=None):
        self.system = system or local_speech()
        self.slots = threading.BoundedSemaphore(AT_ONCE)
        self.lock = threading.Lock()
        self.saved = OrderedDict()
        self.pending = WeakValueDictionary()
        self.generation = 0
        self.size = self.made = self.reused = 0

    def languages(self):
        return sorted(self.system.languages, key=lambda code: (code != "en", code != "hi", code))

    def backend(self, language):
        try:
            return self.system.select(language)
        except SpeechError as error:
            raise Problem(error.status, str(error)) from None

    def choices(self, language):
        return {key: f"{name} ({region})" for key, (name, region, _) in self.backend(language).voices.items()}

    @staticmethod
    @contextmanager
    def turn(lock, gone):
        while not lock.acquire(timeout=.1):
            if gone and gone():
                raise Cancelled
        try:
            if gone and gone():
                raise Cancelled
            yield
        finally:
            lock.release()

    def say(self, language, text, voice, mood="neutral", room=None, gone=None):
        """WAV bytes. Memory only, and nothing is made for a listener who has left."""
        backend = self.backend(language)
        try:
            body = backend.request(text, voice, mood, room)
            key = json.dumps(body, sort_keys=True)
            with self.lock:
                generation = self.generation
                lock = self.pending.setdefault((generation, key), threading.Lock())
            # Identical requests share a render. Waiting for it consumes no synthesis slot.
            with self.turn(lock, gone):
                with self.lock:
                    if generation == self.generation and key in self.saved:
                        self.saved.move_to_end(key)
                        self.reused += 1
                        return self.saved[key]
                with self.turn(self.slots, gone):
                    audio = backend.speak(body, gone=gone)
                with self.lock:
                    self.made += 1
                    if generation == self.generation:
                        self.saved[key] = audio
                        self.size += len(audio)
                        while self.size > KEEP_BYTES:
                            self.size -= len(self.saved.popitem(last=False)[1])
                return audio
        except SpeechError as error:
            raise Problem(error.status, str(error)) from None

    def clear(self):
        with self.lock:
            self.generation += 1
            self.saved.clear()
            self.size = 0
