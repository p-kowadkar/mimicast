import unittest

from references import recognize, score


class ReferenceTest(unittest.TestCase):
    def test_only_confirmations_can_teach_the_next_decision(self):
        voices = [[1, 0], [.6, .8], [0, 1], [0, 1], [0, 1]]
        got = recognize([(i, i + 1) for i in range(5)], lambda a, b: voices[a],
                        {0: "A", 3: "A"}, {3: "B"})
        self.assertEqual(got, ["A", "A", None, "B", "B"])

    def test_not_enough_speech_or_conflicting_evidence_abstains(self):
        spans = [(0, 1), (1, 2), (2, 3), (3, 3.1)]
        result = recognize(spans, lambda a, b: [1., 0.], {0: "A", 1: "B"}, {})
        self.assertEqual(result, ["A", "B", None, None])

    def test_no_credit_for_reference_lines_or_guesses_on_an_unseen_voice(self):
        result = score(["A", "A", "B", "C", "C"], ["A", "A", None, "B", None], {"A", "B"}, 1)
        self.assertEqual(result, dict(known=2, correct=1, wrong=0, unresolved=1, unseen=2, false_matches=1))
