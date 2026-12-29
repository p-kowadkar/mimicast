"""On-device speech. Only installed voices are passed to the system synthesizer."""
import io
import delivery
import copy
import hashlib
import json
import os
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


# These old voices drop by octaves when lowered at all, so they are only ever raised.
STIFF = {"Eddy", "Flo", "Grandma", "Grandpa", "Reed", "Rocko", "Sandy", "Shelley"}
# A language with too few voices offers its first one again at other pitches, so people can be told apart.
ENOUGH = 4
TONES = (("low", -4), ("high", 6), ("warm", -2))
ROOM = .7  # lowered voices are made quieter first, or their peaks are cut off
QUIETER = 2.29  # how much quieter that comes out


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
    voices = {key: voices[key] for key in sorted(voices, key=rank)}
    if voices and language != "en":
        first = next(iter(voices))
        short, region, name = voices[first]
        if short not in STIFF:
            for tone, _ in TONES[:max(0, ENOUGH - len(voices))]:
                voices[f"{first}-{tone}"] = (f"{short}, {tone}", region, name)
    return voices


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


class SystemSpeech:
    bends = False  # whether lines can be spoken at another pitch

    def __init__(self):
        self.voices = {}
        self.languages = {}
        self.language = "en"
        self.error = ""
        self.discover()

    def discover(self):
        raise NotImplementedError

    def render_line(self, name, body, output, gone):
        raise NotImplementedError

    @classmethod
    def for_language(cls, code):
        return cls().select(code)

    def select(self, code):
        language = code.lower().split("-")[0]
        if language == self.language:
            return self
        if language not in self.languages:
            raise SpeechError(400, f"Install a {language} voice in system speech settings.")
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
        pace, gain, pitch = delivery.PRESETS.get(mood, (175, 1, 0))
        if room is not None and room > 0:
            # Quantize rates so a short timing adjustment can reuse the same audio.
            words = max(len(text.split()), len(re.findall(r"[ぁ-ヿ一-鿿]", text)) / 2)
            needed = min(230, 10 * round(6 * words / max(.05, room)))
            pace = max(pace, needed)
        options = {"rate": pace, "gain": gain} if (pace, gain) != (175, 1) else {}
        ident = self.require(voice)
        short, _, tone = self.voices[ident][0].partition(", ")
        pitch += dict(TONES).get(tone, 0)
        if self.bends and pitch and (pitch > 0 or short not in STIFF):
            options["pitch"] = pitch
        locale = "en-US" if self.language == "en" else f"{self.language}-{self.voices[ident][1]}"
        return {"provider": "local", "model": self.engine, **options, "language_code": locale,
                "speaker": ident, "text": text, "speech_sample_rate": RATE}

    def speak(self, body, gone=None):
        """`gone` says whether the listener has left. Then the voice stops instead of holding up the next line."""
        name = self.voices[body["speaker"]][2]
        try:
            with tempfile.TemporaryDirectory() as folder:
                output = Path(folder) / "line.wav"
                self.render_line(name, body, output, gone)
                audio = output.read_bytes()
        except (OSError, subprocess.SubprocessError):
            raise SpeechError(503, "Local speech failed. Check the installed voice or choose another.") from None
        check_wav(audio)
        lowered = QUIETER if body.get("pitch", 0) < 0 else 1
        return delivery.amplify(audio, body.get("gain", 1) * lowered)


class MacSpeech(SystemSpeech):
    engine = "macos-say-v1"
    bends = True

    def discover(self):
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

    def render_line(self, name, body, output, gone):
        speed = ["-r", str(body["rate"])] if "rate" in body else []
        # The dialogue has had every command taken out by now. These are the only ones the voice sees.
        pitch = body.get("pitch", 0)
        tone = (f"[[volm {ROOM}]]" if pitch < 0 else "") + (f"[[pbas {pitch:+d}]]" if pitch else "")
        render([SAY, "-v", name, *speed, "--file-format=WAVE", f"--data-format=LEI16@{RATE}",
                "-o", str(output)], (tone + body["text"]).encode(), gone)


class WindowsSpeech(SystemSpeech):
    engine = "windows-speech-v1"

    @staticmethod
    def command(action):
        shell = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        script = """
            $ErrorActionPreference = 'Stop'
            Add-Type -AssemblyName System.Speech
            $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
            try {
        """ + action + """
            } finally { $voice.Dispose() }
        """
        return [str(shell), "-NoProfile", "-NonInteractive", "-Command", script]

    def discover(self):
        try:
            command = self.command("""
                $voices = @($voice.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object {
                    @{ name = $_.VoiceInfo.Name; culture = $_.VoiceInfo.Culture.Name }
                })
                [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
                [Console]::Write((ConvertTo-Json -InputObject $voices -Compress))
            """)
            result = subprocess.run(command, capture_output=True, timeout=12, check=True)
            rows = json.loads(result.stdout.decode("utf-8-sig"))
            for row in sorted(rows, key=lambda r: r["name"]):
                match = re.fullmatch(r"([a-z]{2,3})-(?:[A-Za-z]+-)?([A-Z]{2}|\d{3})", row["culture"])
                if match:
                    code, region = match.groups()
                    name = row["name"]
                    ident = "win-" + code + "-" + hashlib.sha256(name.encode()).hexdigest()[:16]
                    self.languages.setdefault(code, {})[ident] = (name, region, name)
            self.voices = self.languages.get("en", {})
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
            self.error = "Couldn't list Windows speech voices. Check Windows PowerShell and restart the helper."
            return
        if not self.voices:
            self.error = "Install an English Windows desktop speech voice or select another installed language."

    def render_line(self, name, body, output, gone):
        # Only the fixed program goes on the command line. Speak treats stdin text as plain words.
        command = self.command("""
            $line = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
            $voice.SelectVoice($line.name)
            $voice.Rate = [int]$line.rate
            $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(
                24000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
                [System.Speech.AudioFormat.AudioChannel]::Mono)
            $voice.SetOutputToWaveFile($line.output, $format)
            $voice.Speak([string]$line.text)
        """)
        rate = max(-5, min(5, round((body.get("rate", 175) - 175) / 16)))
        payload = dict(name=name, text=body["text"], output=str(output), rate=rate)
        render(command, json.dumps(payload, ensure_ascii=True).encode("ascii"), gone)


def local_speech():
    return WindowsSpeech() if sys.platform == "win32" else MacSpeech()


def selected_backend(backend, config):
    code = config.get("local_language", "en")
    return backend.select(code) if code != "en" else backend
