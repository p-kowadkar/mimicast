import json
import os
import sys
import tempfile
import threading
import time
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
        helper.API = f"http://127.0.0.1:{self.sarvam.server_address[1]}"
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

    def line(self, text="Hello there.", line=0, who=None, mood=None, **more):
        return self.ask("/clip", {"video": "abc", "line": line, "text": text, "who": who, "mood": mood}, **more)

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

    def cast(self, video="abc", wait=True, **more):
        lines = [{"index": i, "start": i * 3, "end": i * 3 + 2, "text": f"Line {i}."} for i in range(6)]
        status, _, body = self.ask("/cast", {"video": video, "title": "Episode", "channel": "OPAP", "lines": lines, "original": [], **more})
        view = json.loads(body)
        for _ in range(300):
            if view.get("state") != "working" or not wait:
                break
            time.sleep(0.05)
            view = json.loads(self.ask(f"/cast?video={video}")[2])
        return view

    def test_casts_a_script_once_and_speaks_in_character(self):
        view = self.cast()
        self.assertEqual(view["state"], "done", view)
        people = {p["name"]: p for p in view["characters"]}
        self.assertEqual((people["Akane"]["sex"], people["Uyagawa"]["sex"], people["Akane"]["lines"]), ("F", "M", 3))
        self.assertEqual(view["lines"]["2"], ["1", "angry"])
        self.assertAlmostEqual(view["rupees"], 0.25)
        self.assertIn("sophia_en_conversational", {v["id"] for v in view["voices"]})
        chats, before = len(self.sarvam.chats), len(self.sarvam.calls)
        self.assertEqual(self.cast()["lines"], view["lines"])
        self.assertEqual((len(self.sarvam.chats), len(self.sarvam.calls)), (chats, before))
        self.line(who="1", mood="angry")
        self.line(who="2")
        angry, calm = self.sarvam.calls[-2:]
        self.assertEqual((angry["speaker"], calm["speaker"]), (people["Akane"]["voice"], people["Uyagawa"]["voice"]))
        self.assertEqual((angry["text"], angry["loudness"]), ("Hello there!", 1.6))
        self.assertNotIn("loudness", calm)

    def test_corrections_last_and_the_series_keeps_its_voices(self):
        self.cast()
        view = json.loads(self.ask("/cast/edit", {"video": "abc", "who": "1", "voice": "sophia_en_conversational"})[2])
        view = json.loads(self.ask("/cast/edit", {"video": "abc", "who": "1", "line": 3})[2])
        self.assertEqual(view["lines"]["3"][0], "1")
        self.assertEqual(self.cast()["lines"]["3"][0], "1")
        self.assertIn("Akane", self.cast("next") and self.sarvam.chats[-2]["messages"][0]["content"])
        akane = next(p for p in self.cast("next")["characters"] if p["name"] == "Akane")
        self.assertEqual(akane["voice"], "sophia_en_conversational")
        self.assertEqual(self.ask("/cast/edit", {"video": "abc", "who": "9", "line": 3})[0], 400)
        self.assertEqual(self.ask("/cast/edit", {"video": "abc", "who": "1", "voice": "nobody"})[0], 400)

    def test_a_failed_cast_says_so_and_can_be_tried_again(self):
        self.sarvam.chat_failures = [(402, "no credits")]
        view = self.cast()
        self.assertEqual(view["state"], "failed")
        self.assertIn("no credits", view["error"])
        self.assertEqual(self.line(who="1")[0], 200)
        self.assertEqual(self.cast()["state"], "done")

    def test_drops_chat_settings_a_model_refuses(self):
        self.sarvam.chat_failures = [(400, "reasoning_effort")]
        self.assertEqual(self.cast()["state"], "done")
        self.assertIn("reasoning_effort", self.sarvam.chats[0])
        self.assertNotIn("reasoning_effort", self.sarvam.chats[1])

    def test_a_model_that_only_thinks_is_swapped(self):
        self.sarvam.thinking = True
        self.assertEqual(self.cast()["state"], "done")
        self.assertEqual(self.sarvam.chats[-1]["model"], "sarvam-105b-conversations")

    def test_no_casting_without_voices_for_the_language(self):
        helper.CONFIG.write_text(json.dumps({"language_code": "hi-IN"}))
        self.assertIn("Casting needs English", self.cast()["error"])
        self.assertEqual(self.sarvam.chats, [])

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
