import io
import unittest
from contextlib import redirect_stdout

from first_watch import run


class FirstWatchTest(unittest.TestCase):
    def test_warm_pass_reuses_cast_and_speech(self):
        with redirect_stdout(io.StringIO()):
            result = run()
        cold, warm = result["cold"], result["warm"]
        self.assertEqual(result["reference"]["due"], 3)
        self.assertEqual(cold["clip_cache_hits"], 0)
        self.assertGreater(cold["calibration_chars"], 0)
        self.assertGreater(cold["generated_chars"], 0)
        self.assertEqual(cold["provider_calls"], cold["fake_provider_ms"]["n"])
        self.assertEqual(warm["clip_cache_hits"], 4)
        self.assertEqual(warm["provider_calls"], 0)
        self.assertEqual(warm["calibration_chars"] + warm["generated_chars"], 0)
        for a, b in zip(cold["requests"], warm["requests"]):
            self.assertEqual(a["cue_id"], b["cue_id"])
            self.assertEqual(a["duration_ms"], b["duration_ms"])
            self.assertGreater(a["synthesis_ms"], 0)
            self.assertIsNone(b["synthesis_ms"])
