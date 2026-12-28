import unittest

import numpy as np

from continuity import follow
from engine import RATE, WINDOW
from profiles import boundaries, change_counts, combine, dialogue, evaluate, pair_errors, predict, profile


class ProfileTests(unittest.TestCase):
    def test_profile_uses_all_examples_and_rejects_uncertain_matches(self):
        x, y = np.eye(2)
        history = [(0, x, "A"), (1, y, "A"), (2, [.8, .6], "B")]
        self.assertEqual(profile(history, x, "new"), "B")  # A has one exact hit
        self.assertIsNone(profile([(0, x, "A"), (1, [.96, .28], "B")], x, "new"))
        self.assertIsNone(profile([(0, x, "A")], np.array([.4, .9165]), "new"))
        self.assertEqual(profile([(0, x, "A")], y, "new"), "new")

    def test_edits_win_and_abstention_is_not_an_anchor(self):
        x, y = np.eye(2)
        features = [x, [.4, .9165], y, x]
        answers = follow([(0, 1), (1, 2), (2, 3), (3, 4)], lambda a, b: features[a],
                         labels={0: "A"}, edits={0: "B"}, matcher=profile)
        self.assertEqual(answers, ["B", None, "anonymous:2", "B"])

    def test_wrong_joins_splits_and_unknown_pairs_are_distinct(self):
        self.assertEqual(pair_errors("AABB", ["a", "b", "b", None]),
                         dict(joined=1, split=1, unknown_pairs=3, pairs=6))

    def test_overlap_add_matches_browser_and_never_reaches_past_input(self):
        def split(block):
            self.assertEqual(len(block), WINDOW)
            calls.append(block.copy())
            return np.full(WINDOW, len(calls)), None

        calls = []
        source = np.ones(2 * WINDOW, dtype="float32")
        result = dialogue(source[:WINDOW + 1], split)
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(result), WINDOW + 1)
        self.assertEqual(result[[0, WINDOW - 1, WINDOW]].tolist(), [1., 1.5, 2.])
        self.assertEqual(calls[-1][-1], 0)
        self.assertEqual(len(dialogue(source[:WINDOW], split)), WINDOW)
        self.assertEqual(len(calls), 3)

    def test_changes_inside_one_cue_skip_overlap_repeats_and_blips(self):
        turns = [(0, 1, "A"), (1, 2, "A"), (2, 3, "B"), (3.5, 4, "A"),
                 (4, 4.2, "B"), (5, 6, "C"), (5.5, 7, "D")]
        self.assertEqual(boundaries(turns, 0, 7), [2, 3.5])
        self.assertEqual(boundaries(turns, 1.8, 3.7), [])

    def test_one_change_per_reference_and_no_credit_for_extra_splits(self):
        self.assertEqual(change_counts([(0, 1), (1.2, 2), (2, 3)], "AAB", [1.2, 2, 2.1]),
                         dict(changes=1, hit=1, missed=0, extra=2))

    def test_combined_cosine_is_equal_weight_and_missing_input_abstains(self):
        a = combine([1, 0], [0, 100, 0])
        b = combine([1, 0], [0, 0, 1])
        self.assertAlmostEqual(float(a @ b), .5)
        self.assertIsNone(combine([1, 0], [np.nan, 1]))
        self.assertIsNone(combine(None, [0, 1]))

    def test_preprocessing_only_sees_prefix_then_completed_turn_once(self):
        seen = []

        class Fake:
            @staticmethod
            def separate(data):
                seen.append(float(data.max()))
                return data, None

            @staticmethod
            def extract(data):
                return {"character": [1, 0], "speaker": [0, 1]}

        wave = np.repeat(np.arange(1, 4, dtype="float32"), RATE)
        got, elapsed = predict(Fake(), wave, [(0, 2), (2, 3)], True, observe=1)
        self.assertEqual(seen, [1, 2, 3])
        self.assertEqual(len(elapsed), 3)
        self.assertEqual(got["combined", "mean"], ["anonymous:0", "anonymous:0"])

    def test_same_sound_different_scoring_labels_and_no_separator(self):
        class Fake:
            @staticmethod
            def extract(data):
                return {"character": [1, 0], "speaker": [0, 1]}

            @staticmethod
            def turns(wave):
                return [(0, 1, 0), (1, 2, 1)]

        data = np.ones(2 * RATE, dtype="float32")

        def report(truth):
            return list(evaluate(Fake(), data, [(0, 1), (1, 2)], truth, [(0, 2)], mix_only=True))

        same, different = report("AA"), report("AB")
        self.assertEqual((same[0]["split"], different[0]["joined"]), (0, 1))
        self.assertEqual(same[-1]["inside_cues"], [1])
        self.assertEqual((same[-1]["extra"], different[-1]["hit"]), (1, 1))
        self.assertEqual((same[-1]["exact_cues"], different[-1]["exact_cues"]), (0, 1))
