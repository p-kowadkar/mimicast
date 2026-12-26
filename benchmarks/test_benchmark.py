import json
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import numpy as np

from engine import WINDOW, Listener, cluster, tag, voice_for_span
from live import serve
from measure import balanced, compare
from scene import score


class AnalysisTest(unittest.TestCase):
    def test_equal_mix_of_continuing_and_changing_speakers(self):
        for lang in ("ja", "ko"):
            voices = [voice for voice, _ in balanced(lang)]
            self.assertEqual(len(voices), 9)
            self.assertEqual(len(set(voices)), 3)
            self.assertEqual(sum(a == b for a, b in zip(voices, voices[1:])), 4)

    def test_ties_silence_and_overlap(self):
        turns = [dict(start=0, end=1, speaker=0), dict(start=.9, end=1.9, speaker=1)]
        self.assertIsNone(voice_for_span(turns, 0, 2))
        self.assertIsNone(voice_for_span(turns, 2, 3))
        self.assertEqual(voice_for_span(turns, .8, 2), "speaker-1")
        listener = Listener.__new__(Listener)
        listener.identify(None, turns)
        self.assertTrue(all(t["character"] is None for t in turns))
        self.assertEqual(listener.analyze(np.zeros(44100, "float32"))["turns"], [])
        self.assertEqual(tag("<|EMO_UNKNOWN|>"), "unknown")

    def test_groups_are_anonymous_and_unknowns_do_not_match(self):
        self.assertEqual(cluster([]), [])
        self.assertEqual(cluster([[1, 0], [0, 1], [1, .1]]), [0, 1, 0])
        truth = {1: "a", 2: "b", 3: "a"}
        labels = {1: "x", 2: "y", 3: "x"}
        self.assertEqual(compare(truth, labels)["grouped"], 3)
        self.assertEqual(score(truth, labels)["correct"], 0)
        labels[2] = None
        self.assertEqual(compare(truth, labels)["grouped"], 2)
        self.assertEqual(score(truth, labels)["missed_changes"], [2, 3])
        self.assertEqual(compare(truth, {})["grouped"], 0)


class LoopbackTest(unittest.TestCase):
    def setUp(self):
        def split(data):
            return np.stack([data, -data])
        split.device = "cpu"
        self.server = serve(0, split, Listener.__new__(Listener))
        self.url = "http://" + self.server.host
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def post(self, path="/turns", body=bytes(800), **headers):
        base = {"Origin": self.url, "Content-Type": "application/octet-stream"}
        try:
            response = urlopen(Request(self.url + path, body, {**base, **headers}), timeout=3)
        except HTTPError as error:
            response = error
        with response:
            return response.code, response.read()

    def test_loopback_permissions_and_sizes(self):
        self.assertEqual(self.post(Origin="https://example.org")[0], 403)
        self.assertEqual(self.post(Host="example.org")[0], 403)
        self.assertEqual(self.post(**{"Content-Type": "text/plain"})[0], 403)
        self.assertEqual(self.post(path="/window")[0], 400)
        self.assertEqual(self.post(body=b"123")[0], 400)
        self.assertEqual(self.post(body=np.array([np.nan], "<f4").tobytes())[0], 400)
        self.assertEqual(self.post(path="/other")[0], 404)
        with self.server.busy:
            self.assertEqual(self.post()[0], 409)

    def test_page_and_pcm_round_trip(self):
        for path in ("/", "/capture.js", "/live.js", "/rolling.js"):
            with urlopen(self.url + path, timeout=3) as response:
                self.assertEqual(response.headers["Cache-Control"], "no-store")
                self.assertIn("microphone=()", response.headers["Permissions-Policy"])
                self.assertTrue(response.read())
        data = np.linspace(-.5, .5, WINDOW, dtype="<f4")
        code, out = self.post("/window", data.tobytes())
        self.assertEqual(code, 200)
        np.testing.assert_array_equal(np.frombuffer(out, "<f4"), np.concatenate([data, -data]))
        self.assertEqual(json.loads(self.post()[1])["turns"], [])


if __name__ == "__main__":
    unittest.main()
