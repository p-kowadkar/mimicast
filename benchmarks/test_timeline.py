import json
import unittest

from timeline import FIXTURE, dispatch, distribution, match_requests, replay, summarize


class TimelineTest(unittest.TestCase):
    def setUp(self):
        self.fixture = json.loads(FIXTURE.read_text())

    def test_all_reference_outcomes(self):
        for case in self.fixture["cases"]:
            with self.subTest(case=case["name"]):
                summary = summarize(replay(self.fixture, case))
                for key, value in case["expected"].items():
                    self.assertEqual(summary[key], value)
        seek, _, fast = self.fixture["cases"]
        self.assertEqual(summarize(replay(self.fixture, seek))["miss_rate"], 1 / 3)
        bad = replay(self.fixture, seek)
        bad[2]["start_media_ms"] = 5500
        self.assertEqual(summarize(bad)["stale_starts"], 1)
        self.assertEqual([r["ready_lead_ms"] for r in replay(self.fixture, fast)], [-100, -250])

    def test_retry_and_correction(self):
        case = self.fixture["cases"][1]
        requests = case["spans"][0]["requests"]
        requests[0]["failed"] = True
        requests.append({**requests[0], "failed": False, "attempt": 1, "media_ms": 600})
        requests.append({**requests[1], "revision": 1, "delay_ms": 1700})
        result = summarize(replay(self.fixture, case))
        self.assertEqual(result["scheduled"], ["E"])
        self.assertEqual(result["missed"], ["F"])
        self.assertEqual(result["due"], 2)

    def test_pause_and_missing_timings(self):
        with self.assertRaises(ValueError):
            dispatch("test", {"rate": 0}, {})
        self.assertIsNone(distribution([])["p95"])
        self.assertEqual(distribution([1, 2, 5]), {"n": 3, "p50": 2, "p95": 5})

    def test_partial_and_out_of_order_traces_do_not_cross_attempts_or_sessions(self):
        base = dict(generation=0, cue_id="4", revision=0, attempt=0)
        requests = [base, dict(base, attempt=1), dict(base, generation=1), dict(base, revision=1)]
        def mark(i, stage, ms, session="demo"):
            return dict(requests[i], kind="clip", session_id=session, event=stage, elapsed_ms=ms)
        events = [mark(1, "queued", 5), mark(0, "failed", 48), mark(1, "acquired", 25),
                  mark(2, "ready", 9, "other"), mark(1, "ready", 30), mark(3, "cancelled", 2)]
        rows = match_requests("demo", requests, events)
        self.assertEqual([r["status"] for r in rows], ["failed", "ready", None, "cancelled"])
        self.assertEqual(rows[1]["queue_ms"], 20)
        self.assertIsNone(rows[0]["queue_ms"])
        self.assertIsNone(rows[2]["elapsed_ms"])
