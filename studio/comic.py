"""Manga to video: words, voices and the finished file. The page keeps the project and draws every frame."""
import json
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

import shared
from shared import Problem
from delivery import PRESETS
from languages import TranslationError, translate
from voices import Cast

FPS, SOUND = 30, 48000
LONGEST = 600  # seconds
EACH = SOUND // FPS * 2  # bytes of 16-bit sound under one frame
MOODS = ["neutral", *PRESETS]


class Reader:
    """Built once per run, like the helper's translator."""

    def __init__(self):
        self.lock, self.folder = threading.Lock(), None

    def program(self):
        with self.lock:
            if not self.folder:
                folder = tempfile.TemporaryDirectory(prefix="mimicast-read-")
                try:
                    subprocess.run(["/usr/bin/swiftc", str(shared.HERE / "read.swift"), "-o", f"{folder.name}/read"],
                                   capture_output=True, check=True, timeout=90)
                except (OSError, subprocess.SubprocessError):
                    folder.cleanup()
                    raise Problem(503, "Reading words from a panel needs the Mac developer tools. You can type them instead.") from None
                self.folder = folder
            return f"{self.folder.name}/read"

    def __call__(self, image, language):
        try:
            result = subprocess.run([self.program(), language], input=image, capture_output=True, timeout=40)
            if result.returncode:
                raise Problem(422, "This Mac can't read that language from a picture. Type the words instead."
                              if result.stderr.strip() == b"language" else "That panel couldn't be read. Type the words instead.")
            return json.loads(result.stdout)
        except (OSError, subprocess.SubprocessError, ValueError):
            raise Problem(503, "That panel couldn't be read. Type the words instead.") from None


class Comic:
    def __init__(self, speech, translator=translate, reader=None):
        self.speech, self.translator, self.read = speech, translator, reader or Reader()
        self.joining = threading.Lock()

    def about(self):
        return {"languages": self.speech.languages(), "moods": MOODS, "video": bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))}

    def cast(self, language, people, chosen):
        """The same people in the same order always get the same voices."""
        voices, cast = self.speech.backend(language).voices, Cast()
        for who in people:
            cast.join(who)
        for who, voice in chosen.items():
            if who in cast.people and voice in voices:
                cast.choose(who, language, voice, voices)
        return {"people": cast.view(language, voices), "unsure": cast.voice("", language, voices), "voices": self.speech.choices(language)}

    def translate(self, texts, source, target):
        try:
            return {"texts": self.translator(texts, source, target)}
        except TranslationError as error:
            raise Problem(503, str(error)) from None

    def film(self, stream, frames, size):
        """Join frames the page has already encoded with their sound. Returns an MP4."""
        ffmpeg, ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
        if not ffmpeg or not ffprobe:
            raise Problem(503, "Saving a video needs ffmpeg. Install it with: brew install ffmpeg")
        if size <= frames * EACH:
            raise Problem(400, "The video came without its picture or sound.")
        if not self.joining.acquire(blocking=False):
            raise Problem(409, "Another video is being saved.")
        try:
            with tempfile.TemporaryDirectory(prefix="mimicast-film-") as folder:
                sound, picture, film = (Path(folder) / name for name in ("sound.pcm", "picture.h264", "film.mp4"))
                for file, left in ((sound, frames * EACH), (picture, size - frames * EACH)):
                    with file.open("wb") as out:
                        while left:
                            data = stream.read(min(left, 1 << 20))
                            if not data:
                                raise ConnectionError
                            out.write(data)
                            left -= len(data)
                try:
                    subprocess.run([ffmpeg, "-v", "error", "-nostdin", "-f", "h264", "-r", str(FPS), "-i", str(picture),
                                    "-f", "s16le", "-ar", str(SOUND), "-ac", "1", "-i", str(sound), "-map", "0:v", "-map", "1:a",
                                    "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-map_metadata", "-1", "-movflags", "+faststart", str(film)],
                                   capture_output=True, check=True, timeout=300)
                    found = subprocess.run([ffprobe, "-v", "error", "-count_packets", "-select_streams", "v", "-show_entries",
                                            "stream=nb_read_packets,duration", "-of", "json", str(film)], capture_output=True, check=True, timeout=60)
                    [made] = json.loads(found.stdout)["streams"]
                    whole = int(made["nb_read_packets"]) == frames and abs(float(made["duration"]) - frames / FPS) < 1 / FPS
                except (OSError, subprocess.SubprocessError, ValueError, KeyError):
                    raise Problem(422, "The video couldn't be put together. Try again.") from None
                if not whole:
                    raise Problem(422, "The picture came out the wrong length, so the video wasn't saved. Try again.")
                return film.read_bytes()
        finally:
            self.joining.release()
