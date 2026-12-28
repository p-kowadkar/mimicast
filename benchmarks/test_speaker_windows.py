import unittest

from speaker_windows import evaluate, transcript_spans


class SpeakerWindowTest(unittest.TestCase):
    def setUp(self):
        self.spans = [(1, 2), (3, 4), (5, 6), (7, 8), (9, 10), (11, 12)]
        self.samples = []

    def check(self, offset=0, seconds=.75, cutoff=.45):
        def feature(start, end):
            self.samples.append((start, end))
            return [[1, 0], [0, 1], [1, 0], [0, 1], [1, 0], [.6, -.8]][int(start - offset / 1000) // 2]

        return evaluate(self.spans, feature, ["A", "B"], ["A", "B", "A", "C"], offset, seconds, cutoff)

    def test_at_cue_start_no_samples_or_answers(self):
        result = self.check(seconds=0)
        self.assertEqual(self.samples, [])
        self.assertEqual((result["unresolved"], result["unseen"], result["assigned"]), (3, 1, 0))

    def test_offsets_affect_references_and_probes_without_future_leakage(self):
        result = self.check(-1000)
        self.assertIn((0, 1), self.samples)
        self.assertIn((4, 4.75), self.samples)
        self.assertNotIn((4, 5), self.samples)
        self.assertEqual((result["returns"], result["recovered"]), (1, 1))
        self.assertEqual((result["by_caption"], result["by_speech"]), (0, 4))
        self.assertEqual(result["no_overlap"], 4)
        self.assertEqual(self.check(250)["by_speech"], 0)

    def test_whole_second_transcripts_do_not_invent_timing_for_shared_rows(self):
        spans = [(1.2, 1.9), (2.4, 2.6), (2.9, 3.4), (5.1, 5.9)]
        rows = transcript_spans(spans)
        self.assertEqual(rows, [[1, 2], [2, 5], [2, 5], [5, 9]])
        result = evaluate(spans, lambda a, b: [1., 0.], ["A"], ["A", "A", "A"],
                          None, .75, .45, transcript=rows)
        self.assertEqual((result["correct"], result["unresolved"]), (1, 2))
        self.assertEqual(result["timing"], "transcript")

    def test_tighter_match_can_reject_a_stranger_without_using_test_labels(self):
        loose, strict = self.check(), self.check(cutoff=.65)
        self.assertEqual((loose["false_matches"], strict["false_matches"]), (1, 0))
        self.assertEqual((strict["correct"], strict["wrong"], strict["assigned"]), (3, 0, 3))
        with self.assertRaises(ValueError):
            evaluate(self.spans, None, ["A", "B"], ["A"], 0, .75, .45)

    def test_replay_counts_only_existing_matches_and_skips_very_short_turns(self):
        self.spans[2] = (5, 5.1)
        result = self.check(seconds=None, cutoff=.65)
        self.assertEqual((result["by_caption"], result["correct"], result["unresolved"]), (2, 2, 1))
        self.assertNotIn((5, 5.1), self.samples)
