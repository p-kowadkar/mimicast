import unittest

import numpy as np

from continuity import follow, score_returns


class ContinuityTest(unittest.TestCase):
    def test_after_a_gap_no_future_cue_can_repair_a_previous_decision(self):
        speakers = {0: 1, 2: 2, 15: 1}
        spans = [(0, 2), (2, 4), (15, 17)]
        observed = []

        def sample(start, end):
            observed.append((start, end))
            return [1, 0] if speakers[start] == 1 else [0, 1]

        short = follow(spans, sample, lookback=12)
        self.assertNotEqual(short[0], short[2])
        observed.clear()
        scene = follow(spans, sample)
        self.assertEqual(scene[0], scene[2])
        self.assertNotEqual(scene[0], scene[1])
        self.assertEqual(observed, [(0, 1.5), (0, 2), (2, 3.5), (2, 4), (15, 16.5)])
        speakers[15] = 2
        self.assertEqual(follow(spans, sample)[:2], scene[:2])

    def test_a_late_change_of_voice_cannot_rewrite_the_first_decision(self):
        def sample(start, end):
            return [0, 1] if start == 2 and end > 3.5 else [1, 0]

        got = follow([(0, 2), (2, 4), (5, 6)], sample, labels={0: "A", 2: "B"})
        self.assertEqual(got, ["A", "A", "B"])

    def test_viewer_wins_over_caption_and_sound(self):
        labels = {0: "A", 1: "B"}
        got = follow([(0, 1), (1, 2), (2, 3)], lambda a, b: [1, 0],
                     labels=labels, edits={1: "C"})
        self.assertEqual(got[0], "A")
        self.assertEqual(got[1], "C")
        self.assertIsNone(got[2])  # identical evidence for different speakers
        self.assertEqual(labels[1], "B")

    def test_unusable_samples_abstain_and_cannot_anchor_a_return(self):
        features = [[0., 0.], [np.nan, 1], [1, 0], [0, 1], [1, 0], [1, 0]]
        got = follow([(0, 1), (1, 2), (2, 2.2), (3, 4.2), (4, 5), (5, 6)],
                     lambda a, b: features[a])
        self.assertEqual(got[:5], [None] * 5)
        self.assertIsNotNone(got[5])
        self.assertEqual(follow([(0, .2)], lambda a, b: self.fail(), labels={0: "A"}), ["A"])

    def test_return_is_separate_from_adjacent_changes_and_name_accuracy(self):
        truth = ["A", "A", "B", "A", "B"]
        self.assertEqual(score_returns(truth, ["a", "a", "b", "c", "b"]),
                         {"returns": 2, "kept": 1, "adjacent": 4, "correct": 4})
        self.assertEqual(score_returns(truth, [None] * 5)["kept"], 0)
        self.assertEqual(score_returns(truth, ["x"] * 5)["correct"], 1)
        self.assertEqual(score_returns(truth, ["x"] * 5)["kept"], 0)
        with self.assertRaises(ValueError):
            score_returns(truth, ["x"])
