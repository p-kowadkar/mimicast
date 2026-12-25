import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "helper")]
import fake_sarvam
import helper

EXTENSION = "chrome-extension://abcdefghijklmnop"


class HelperTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.data = Path(self.temp.name)
        self.sarvam = fake_sarvam.start()
        helper.API = f"http://127.0.0.1:{self.sarvam.server_address[1]}/text-to-speech"
        helper.CONFIG = self.data / "config.json"
        self.open()

    def open(self, key="test-key"):
        self.server = helper.make_server(0, key, "secret", self.data)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        for server in (self.server, self.sarvam):
            server.shutdown()
            server.server_close()
        self.server.studio.clips.db.close()
        self.temp.cleanup()

    def ask(self, path, body=None, token="secret", **headers):
        request = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}",
                                         json.dumps(body).encode() if body is not None else None)
        for name, value in {"X-Mimicast-Token": token, **headers}.items():
            request.add_header(name.replace("_", "-"), value)
        try:
            with urllib.request.urlopen(request) as r:
                return r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            with e:
                return e.code, e.headers, e.read()

    def line(self, text="Hello there.", line=0, **more):
        return self.ask("/clip", {"video": "abc", "line": line, "text": text}, **more)

    def test_makes_a_clip_once_and_keeps_it(self):
        status, headers, audio = self.line()
        self.assertEqual((status, headers["X-Mimicast-Saved"], audio[:4]), (200, "0", b"RIFF"))
        status, headers, again = self.line(line=7)
        self.assertEqual((headers["X-Mimicast-Saved"], again), ("1", audio))
        self.assertEqual(len(self.sarvam.calls), 1)
        self.assertEqual(self.sarvam.calls[0]["model"], "bulbul:v4-flash")

    def test_saved_clips_survive_a_restart_and_need_no_key(self):
        self.line()
        self.server.shutdown()
        self.server.server_close()
        self.server.studio.clips.db.close()
        self.open(key="")
        self.assertEqual(self.line()[1]["X-Mimicast-Saved"], "1")
        self.assertEqual(self.line("Something new.")[0], 503)

    def test_the_same_line_asked_for_at_once_is_paid_for_once(self):
        self.sarvam.delay = 0.2
        with ThreadPoolExecutor(6) as pool:
            replies = list(pool.map(lambda i: self.line(line=i)[0], range(6)))
        self.assertEqual((replies, len(self.sarvam.calls)), ([200] * 6, 1))

    def test_refuses_strangers(self):
        self.assertEqual(self.line(token="wrong")[0], 401)
        self.assertEqual(self.line(token="")[0], 401)
        self.assertEqual(self.line(Origin="https://www.youtube.com")[0], 403)
        self.assertEqual(self.line(Host="evil.example")[0], 403)
        self.assertEqual(self.line(Origin=EXTENSION)[0], 200)
        self.assertEqual(len(self.sarvam.calls), 1)

    def test_listens_only_on_this_computer(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")

    def test_a_new_voice_applies_to_the_next_line(self):
        self.line()
        status, _, body = self.ask("/settings", {"speaker": "neha_en_latenight"})
        self.assertEqual((status, json.loads(body)["speaker"]), (200, "neha_en_latenight"))
        self.assertEqual(self.line()[1]["X-Mimicast-Saved"], "0")
        self.assertEqual(self.sarvam.calls[1]["speaker"], "neha_en_latenight")

    def test_settings_the_extension_must_not_touch(self):
        self.assertEqual(self.ask("/settings", {"daily_character_limit": "0"})[0], 400)
        self.assertEqual(self.ask("/settings", {"speaker": "../../x y"})[0], 400)

    def test_retries_when_busy_but_not_when_refused(self):
        self.sarvam.failures = [(429, "slow down")]
        self.assertEqual(self.line()[0], 200)
        self.sarvam.failures = [(400, "speaker not valid")]
        status, _, body = self.line("Another line.")
        self.assertEqual(status, 502)
        self.assertIn("speaker not valid", json.loads(body)["error"])
        self.assertEqual(len(self.sarvam.calls), 3)

    def test_daily_limit(self):
        helper.CONFIG.write_text(json.dumps({"daily_character_limit": 20}))
        self.assertEqual(self.line("Twelve chars")[0], 200)
        self.assertEqual(self.line("Twelve more!")[0], 429)
        self.assertEqual(self.line("Twelve chars")[0], 200)
        self.assertEqual(len(self.sarvam.calls), 1)

    def test_a_failed_line_does_not_use_up_the_limit(self):
        helper.CONFIG.write_text(json.dumps({"daily_character_limit": 20}))
        self.sarvam.failures = [(400, "no")]
        self.line("Twelve chars")
        self.assertEqual(self.line("Twelve chars")[0], 200)

    def test_the_key_never_comes_back(self):
        self.line()
        self.assertNotIn(b"test-key", self.ask("/status")[2])

    def test_bad_requests(self):
        self.assertEqual(self.line("   ")[0], 400)
        self.assertEqual(self.ask("/clip", [1])[0], 400)
        self.assertEqual(self.ask("/nowhere")[0], 404)

    def test_key_file(self):
        old, helper.HERE = helper.HERE, self.data / "helper"
        saved = os.environ.pop("SARVAM_API_KEY", None)
        try:
            helper.HERE.mkdir()
            (helper.HERE / ".env").write_text('# mine\nSARVAM_API_KEY="abc123"\n')
            self.assertEqual(helper.load_key(), "abc123")
        finally:
            helper.HERE = old
            if saved:
                os.environ["SARVAM_API_KEY"] = saved


if __name__ == "__main__":
    unittest.main()
