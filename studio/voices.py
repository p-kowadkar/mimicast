"""Speech for the studio: who gets which installed voice, and a bounded number of lines at once."""
import json
import threading
from collections import OrderedDict

import shared  # noqa: F401  (puts the helper on the path)
from shared import Problem
from speech import Cancelled, SpeechError, local_speech

AT_ONCE = 3  # one Mac voice engine gains nothing from more
KEEP_BYTES = 48 * 1024 * 1024


class Cast:
    """People keep their number when the language changes, even if that language has one voice."""

    def __init__(self):
        self.people = []
        self.chosen = {}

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
        # The first voice reads the lines nobody could be matched to, so people share the others.
        others = names[1:] or names
        return others[self.people.index(who) % len(others)]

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

    def say(self, language, text, voice, mood="neutral", room=None, gone=None):
        """WAV bytes. Memory only, and nothing is made for a listener who has left."""
        backend = self.backend(language)
        try:
            body = backend.request(text, voice, mood, room)
            key = json.dumps(body, sort_keys=True)
            with self.lock:
                if key in self.saved:
                    self.saved.move_to_end(key)
                    self.reused += 1
                    return self.saved[key]
            while not self.slots.acquire(timeout=.1):
                if gone and gone():
                    raise Cancelled
            try:
                if gone and gone():
                    raise Cancelled
                audio = backend.speak(body, gone=gone)
            finally:
                self.slots.release()
        except SpeechError as error:
            raise Problem(error.status, str(error)) from None
        with self.lock:
            self.made += 1
            if key not in self.saved:
                self.saved[key] = audio
                self.size += len(audio)
            while self.size > KEEP_BYTES:
                self.size -= len(self.saved.popitem(last=False)[1])
        return audio

    def clear(self):
        with self.lock:
            self.saved.clear()
            self.size = 0
