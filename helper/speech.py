"""On-device speech. Only installed voices are passed to the system synthesizer."""
import io
import delivery
import copy
import re
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

SAY = "/usr/bin/say"
RATE = 24000
PREFERRED = ("Samantha", "Karen", "Daniel", "Rishi", "Moira", "Tessa", "Aman", "Tara")
EFFECTS = {"Albert", "Bad News", "Bahh", "Bells", "Boing", "Bubbles", "Cellos", "Good News",
           "Jester", "Junior", "Organ", "Superstar", "Trinoids", "Whisper", "Wobble", "Zarvox"}


class Cancelled(Exception):
    """Whoever asked has gone, for example after a jump in the video. Nobody is left to tell."""


class SpeechError(Exception):
    """Something the viewer should read. The status is the HTTP code for the extension."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def english_voices(listing, language="en"):
    voices = {}
    for row in listing.splitlines():
        match = re.fullmatch(r"(.+?)\s+" + re.escape(language) + r"_([A-Z]{2,3}|[0-9]{3})\s*", row.partition("#")[0].strip())
        if not match:
            continue
        name, region = match.groups()
        short = name.partition(" (")[0]
        if short in EFFECTS:
            continue
        ident = "mac-" + re.sub(r"[^\w-]+", "-", short.lower()) + "-" + region.lower()
        if language != "en":
            ident = "mac-" + language + "-" + ident[4:]
        voices[ident] = (short, region, name)
    def rank(ident):
        short = voices[ident][0]
        return (PREFERRED.index(short) if short in PREFERRED else len(PREFERRED), ident)
    return {key: voices[key] for key in sorted(voices, key=rank)}


def check_wav(audio):
    try:
        with wave.open(io.BytesIO(audio), "rb") as wav:
            if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) == (1, 2, RATE):
                size = wav.getnframes()
                if 0 < size <= 180 * RATE:
                    samples = wav.readframes(size)
                    if len(samples) == size * 2 and any(samples):
                        return
    except (wave.Error, EOFError):
        pass
    raise SpeechError(503, "The local voice returned silent or invalid audio. Choose another voice.")


def render(command, text, gone=None, limit=30):
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as voice:
        end = time.monotonic() + limit
        try:
            while True:
                try:
                    voice.communicate(text, timeout=0.1)
                    break
                except subprocess.TimeoutExpired:
                    text = None  # it has been handed over
                    if gone and gone():
                        raise Cancelled from None
                    if time.monotonic() > end:
                        raise
        except BaseException:
            voice.kill()
            raise
    if voice.returncode:
        raise subprocess.CalledProcessError(voice.returncode, command)


class MacSpeech:
    def __init__(self):
        self.voices = {}
        self.languages = {}
        self.language = "en"
        self.error = ""
        if sys.platform != "darwin":
            self.error = "Local speech currently requires macOS with an installed voice."
            return
        try:
            result = subprocess.run([SAY, "-v", "?"], capture_output=True, timeout=8, check=True)
            listing = result.stdout.decode("utf-8", errors="replace")
            codes = set(re.findall(r"\s([a-z]{2,3})_(?:[A-Z]{2,3}|[0-9]{3})\s", listing))
            self.languages = {code: voices for code in sorted(codes) if (voices := english_voices(listing, code))}
            self.voices = self.languages.get("en", {})
        except (OSError, subprocess.SubprocessError):
            self.error = "Couldn't list local voices. Check macOS speech settings and restart the helper."
            return
        if not self.voices:
            self.error = "Install an English voice in macOS speech settings and restart the helper."

    @classmethod
    def for_language(cls, code):
        return cls().select(code)

    def select(self, code):
        language = code.lower().split("-")[0]
        if language == self.language:
            return self
        if language not in self.languages:
            raise SpeechError(400, f"Install a {language} voice in macOS speech settings.")
        backend = copy.copy(self)
        backend.voices = self.languages[language]
        backend.language = language
        backend.error = ""
        return backend

    def status(self, selected):
        selected = selected or next(iter(self.voices), "")
        error = self.error
        if not error and selected not in self.voices:
            error = "The saved local voice is missing. Choose an installed voice."
        choices = [{"id": key, "name": f"{short} ({region})"}
                   for key, (short, region, _) in self.voices.items()]
        return {"local_available": not error, "local_error": error,
                "local_voice": selected, "local_voices": choices}

    def require(self, selected):
        status = self.status(selected)
        if status["local_error"]:
            raise SpeechError(503, status["local_error"])
        return status["local_voice"]

    def request(self, text, voice, mood="neutral", room=None):
        # Captions are untrusted. Keep speech commands out of the synthesizer and its cache.
        text = re.sub(r"\[\[.*?\]\]", " ", text, flags=re.S).translate(str.maketrans("[]\0", "   ")).strip()
        if not text:
            raise SpeechError(400, "There is no dialogue to speak.")
        if mood == "auto":
            mood = delivery.infer(text)
        pace, gain = delivery.PRESETS.get(mood, (175, 1))
        if room is not None and room > 0:
            # Quantize rates so a short timing adjustment can reuse the same audio.
            words = max(len(text.split()), len(re.findall(r"[ぁ-ヿ一-鿿]", text)) / 2)
            needed = min(230, 10 * round(6 * words / max(.05, room)))
            pace = max(pace, needed)
        options = {"rate": pace, "gain": gain} if (pace, gain) != (175, 1) else {}
        ident = self.require(voice)
        locale = "en-US" if self.language == "en" else f"{self.language}-{self.voices[ident][1]}"
        return {"provider": "local", "model": "macos-say-v1", **options, "language_code": locale,
                "speaker": ident, "text": text, "speech_sample_rate": RATE}

    def speak(self, body, gone=None):
        """`gone` says whether the listener has left. Then the voice stops instead of holding up the next line."""
        name = self.voices[body["speaker"]][2]
        try:
            with tempfile.TemporaryDirectory() as folder:
                output = Path(folder) / "line.wav"
                speed = ["-r", str(body["rate"])] if "rate" in body else []
                render([SAY, "-v", name, *speed, "--file-format=WAVE", f"--data-format=LEI16@{RATE}",
                        "-o", str(output)], body["text"].encode(), gone)
                audio = output.read_bytes()
        except (OSError, subprocess.SubprocessError):
            raise SpeechError(503, "Local speech failed. Check the installed voice or choose another.") from None
        check_wav(audio)
        return delivery.amplify(audio, body.get("gain", 1))


def selected_backend(backend, config):
    code = config.get("local_language", "en")
    return backend.select(code) if code != "en" else backend
