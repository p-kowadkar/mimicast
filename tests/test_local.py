import io
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "helper")]
import fake_sarvam
import speech
from local_cast import LocalCasts, label
from timings import Timings

VOICES = b"""Bad News     en_US    # test
Daniel (English (UK)) en_GB   # test
Daniel (English (UK)) en_GB   # duplicate
Karen       en_AU # test
Samantha (English (US))   en_US  # test
Paul        fr_FR # test"""


def installed(voices=VOICES):
    with patch.object(sys, "platform", "darwin"), patch("subprocess.run") as run:
        run.return_value.stdout = voices
        return speech.MacSpeech()


class SpeechTest(unittest.TestCase):
    def test_discovery_is_stable_and_filters_effects_duplicates_and_languages(self):
        backend = installed()
        choices = backend.status("")["local_voices"]
        self.assertEqual([v["name"] for v in choices], ["Samantha (US)", "Karen (AU)", "Daniel (GB)"])
        self.assertEqual(backend.require(""), choices[0]["id"])
        self.assertEqual(backend.require(choices[1]["id"]), choices[1]["id"])
        self.assertFalse(backend.status("vanished")["local_available"])
        with self.assertRaises(speech.SpeechError):
            backend.request("Test.", "vanished")

    def test_unavailable(self):
        self.assertIn("Install", installed(b"").error)
        with patch.object(sys, "platform", "linux"), patch("subprocess.run") as run:
            self.assertIn("macOS", speech.MacSpeech().error)
            run.assert_not_called()
        with patch.object(sys, "platform", "darwin"), patch("subprocess.run", side_effect=OSError):
            self.assertIn("restart", speech.MacSpeech().error)

    def test_plain_stdin_private_temp_and_timeout(self):
        backend = installed()
        body = backend.request("-o surprise [[rate 99]] Friend!", "")
        audio = fake_sarvam.tone(.1, speech.RATE)
        def render(args, **kwargs):
            self.assertNotIn("surprise", " ".join(args))
            self.assertEqual(kwargs["input"].strip(), b"-o surprise   Friend!")
            self.assertIn("Samantha (English (US))", args)
            self.assertGreater(kwargs["timeout"], 0)
            self.output = Path(args[args.index("-o") + 1])
            self.output.write_bytes(audio)
        with patch("subprocess.run", side_effect=render):
            self.assertEqual(backend.speak(body), audio)
        self.assertFalse(self.output.exists())
        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired("say", 30)):
            with self.assertRaisesRegex(speech.SpeechError, "Local speech failed"):
                backend.speak(body)
        with self.assertRaises(speech.SpeechError):
            backend.request("[[rate 99]]", "")

    def test_rejects_invalid_silent_and_incomplete_audio(self):
        quiet = io.BytesIO()
        with wave.open(quiet, "wb") as wav:
            wav.setparams((1, 2, speech.RATE, 0, "NONE", ""))
            wav.writeframes(bytes(2400))
        for audio in (b"", b"RIFF", fake_sarvam.tone(.1, 8000), quiet.getvalue(),
                      fake_sarvam.tone(.1, speech.RATE)[:-10]):
            with self.assertRaises(speech.SpeechError):
                speech.check_wav(audio)


def script(*lines, original=()):
    def cues(texts):
        return [{"index": i, "start": i * 2, "end": i * 2 + 2, "text": line}
                for i, line in enumerate(texts)]
    return {"video": "episode", "title": "Test", "lines": cues(lines), "original": cues(original)}


class CastTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.casts = LocalCasts(self.folder, installed(), lambda: {"local_voice": ""})
        self.trace = Timings().begin({"session_id": "a"}, "cast")

    def test_labels_in_either_language_and_ambiguous_overlap(self):
        body = script(">> SUE: Hey!", "[Joe] Hi.", "[Sue] Bye.", "Huh?", "Again?", "Look.",
                      original=["", "", "", "（アキ）何？", "（アキ）何？", "（サキ）ほら"])
        body["original"].append({**body["original"][-1], "text": "（アキ）ほら"})
        view = self.casts.begin(body, self.trace)
        self.assertEqual([p["name"] for p in view["characters"][:4]], ["Unlabelled", "SUE", "Joe", "アキ"])
        self.assertEqual([p[0] for p in view["lines"].values()], ["1", "2", "1", "3", "3", "0"])
        self.assertNotEqual(self.casts.part("episode", "1"), self.casts.part("episode", "2"))
        for text in ("[door opens] Hello.", "[MUSIC]", "12:30", ">> Hello", "Nothing here."):
            self.assertEqual(label(text), "")

    def test_manual_changes_survive_restart_but_not_a_different_script(self):
        body = script("One.", "Two.", "Three.")
        view = self.casts.begin(body, self.trace)
        spare = view["characters"][1]["id"]
        voice = view["voices"][2]["id"]
        self.casts.edit({"video": "episode", "who": spare, "voice": voice})
        fixed = self.casts.edit({"video": "episode", "who": spare, "line": 1})
        self.assertEqual(fixed["lines"]["1"][0], spare)
        self.assertEqual(fixed["characters"][1]["voice"], voice)
        self.assertEqual(fixed["characters"][2]["lines"], 0)
        again = LocalCasts(self.folder, installed(), lambda: {"local_voice": ""})
        self.assertEqual(again.begin({**body, "again": True}, self.trace), fixed)
        self.assertNotIn("Three.", again.path("episode").read_text())
        self.assertEqual(again.begin(script("One.", "Different."), self.trace)["lines"]["1"][0], "0")
        self.assertEqual(again.view("unseen"), {"state": "none"})

    def test_invalid_corrections_do_not_mutate_the_cast(self):
        view = self.casts.begin(script("Hi."), self.trace)
        for change in ({"line": -1}, {"voice": "unknown"}, {"who": "nobody", "line": 0}):
            with self.assertRaises(speech.SpeechError):
                self.casts.edit({"video": "episode", "who": "0", **change})
        self.assertEqual(self.casts.view("episode"), view)
