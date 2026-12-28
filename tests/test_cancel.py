"""Speech nobody is waiting for any more, and how much is made at once."""
import http.client
import json
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "helper")]
import fake_sarvam
import helper
import speech


class SlowVoice:
    """Speaks for as long as it's told to, and counts how many speak at once."""
    voices = {"mac-one-us": ("One", "US", "One")}

    def __init__(self):
        self.go, self.lock = threading.Event(), threading.Lock()
        self.started, self.stopped, self.now, self.most = [], [], 0, 0

    def status(self, selected):
        return {"local_available": True, "local_error": "", "local_voice": "mac-one-us", "local_voices": []}

    def require(self, selected):
        return "mac-one-us"

    def request(self, text, voice):
        return {"provider": "local", "speaker": voice or "mac-one-us", "text": text, "model": "m", "language_code": "en-US"}

    def speak(self, body, gone=None):
        with self.lock:
            self.started.append(body["text"])
            self.now += 1
            self.most = max(self.most, self.now)
        try:
            while not self.go.wait(0.02):
                if gone and gone():
                    self.stopped.append(body["text"])
                    raise speech.Cancelled
            return fake_sarvam.tone(.1, speech.RATE)
        finally:
            with self.lock:
                self.now -= 1


class CancelTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.sarvam = fake_sarvam.start()
        for name in ("API", "CONFIG"):
            self.addCleanup(setattr, helper, name, getattr(helper, name))
        helper.API = f"http://127.0.0.1:{self.sarvam.server_address[1]}"
        helper.CONFIG = Path(temp.name) / "config.json"
        self.voice = SlowVoice()
        self.use("local")
        self.server = helper.make_server(0, "test-key", "secret", Path(temp.name), self.voice)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.studio.clips.db.close)
        for server in (self.server, self.sarvam):
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
        self.addCleanup(self.voice.go.set)

    def use(self, provider):
        self.provider = provider
        helper.CONFIG.write_text(json.dumps({"provider": provider}))

    def ask(self, text):
        link = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=10)
        link.request("POST", "/clip", json.dumps({"provider": self.provider, "video": "abc", "line": 0, "text": text,
                                                 "trace": {"session_id": "s", "cue_id": self.cue(text)}}), {"X-Mimicast-Token": "secret"})
        self.addCleanup(link.close)
        return link

    def until(self, check, what):
        end = time.monotonic() + 5
        while time.monotonic() < end:
            if check():
                return
            time.sleep(0.01)
        self.fail(what)

    @staticmethod
    def cue(text):
        return re.sub(r"\W", "_", text)

    def ended(self, text):
        cue = self.cue(text)
        return [e["event"] for e in self.server.timings.snapshot("s") if e["cue_id"] == cue][-1:]

    def test_only_a_few_voices_speak_at_once_and_saved_clips_do_not_wait(self):
        self.voice.go.set()
        self.assertEqual(self.ask("saved").getresponse().status, 200)
        self.voice.go.clear()
        links = [self.ask(f"new{i}") for i in range(6)]
        self.until(lambda: len(self.voice.started) == 4, "three to start")
        self.assertEqual(self.ask("saved").getresponse().getheader("X-Mimicast-Saved"), "1")
        self.voice.go.set()
        self.assertEqual([link.getresponse().status for link in links], [200] * 6)
        self.assertEqual(self.voice.most, 3)

    def test_a_closed_connection_stops_speech_and_frees_its_place(self):
        links = [self.ask(f"old{i}") for i in range(5)]
        self.until(lambda: len(self.voice.started) == 3, "three to start")
        for link in links:
            link.close()
        self.until(lambda: all(self.ended(f"old{i}") == ["cancelled"] for i in range(5)), "all five to be called off")
        self.assertEqual((len(self.voice.started), len(self.voice.stopped)), (3, 3))
        self.voice.go.set()
        reply = self.ask("wanted").getresponse()
        self.assertEqual((reply.status, reply.getheader("X-Mimicast-Saved")), (200, "0"))

    def test_someone_else_waiting_for_the_same_clip_still_gets_it(self):
        first = self.ask("same")
        self.until(lambda: self.voice.started, "it to start")
        second = self.ask("same")
        first.close()
        self.until(lambda: len(self.voice.started) == 2, "the second to take over")
        self.voice.go.set()
        self.assertEqual(second.getresponse().status, 200)

    def test_a_paid_call_already_out_is_saved_and_waiting_ones_are_never_made(self):
        self.use("sarvam")
        self.sarvam.delay = 0.6
        links = [self.ask(f"Line number {i}.") for i in range(7)]
        self.until(lambda: len(self.sarvam.calls) == 4, "four calls")
        for link in links:
            link.close()
        self.until(lambda: len([1 for i in range(7) if self.ended(f"Line number {i}.")]) == 7, "events")
        time.sleep(1.2)
        paid = {c["text"] for c in self.sarvam.calls}
        self.assertEqual(len(self.sarvam.calls), 4)
        self.assertEqual(self.server.studio.pending, 0)
        for text in paid:
            self.assertEqual(self.ask(text).getresponse().getheader("X-Mimicast-Saved"), "1")
        self.assertEqual(len(self.sarvam.calls), 4)

    def test_a_failed_paid_call_is_not_retried_for_nobody(self):
        self.use("sarvam")
        self.sarvam.failures = [(503, "busy")] * 3
        link = self.ask("Try me.")
        self.until(lambda: self.sarvam.calls, "one call")
        link.close()
        self.until(lambda: self.ended("Try me.") == ["cancelled"], "it to be called off")
        self.assertEqual(len(self.sarvam.calls), 1)


class RenderTest(unittest.TestCase):
    def test_kills_a_running_voice_and_reports_a_failed_one(self):
        began = time.monotonic()
        with self.assertRaises(speech.Cancelled):
            speech.render(["sleep", "20"], b"", lambda: time.monotonic() - began > 0.3)
        with self.assertRaises(subprocess.TimeoutExpired):
            speech.render(["sleep", "20"], b"", limit=0.3)
        self.assertLess(time.monotonic() - began, 5)
        with self.assertRaises(subprocess.CalledProcessError):
            speech.render(["false"], b"")
        speech.render(["cat"], b"x" * 200_000)


if __name__ == "__main__":
    unittest.main()
