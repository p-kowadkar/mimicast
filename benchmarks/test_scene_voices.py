import sys
import unittest
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "helper"))
from scene_voices import SceneVoices


class SceneTest(unittest.TestCase):
    def setUp(self):
        self.calls = []
        def feature(audio):
            self.calls.append(len(audio))
            return [1, 0] if audio[0] > 0 else [0, 1]
        self.scene = SceneVoices(".", feature=feature)
        self.pcm = np.repeat([.3, -.3, .3], 44100)
        self.turns = [dict(start=i, end=i+1) for i in range(3)]

    def test_return_across_windows_rewind_and_clear(self):
        first = self.scene.annotate(self.pcm, self.turns[:2])
        last = self.scene.annotate(self.pcm[-44100:], self.turns[:1], start=25)
        self.assertEqual([r["who"] for r in first+last], ["voice-1", "voice-2", "voice-1"])
        self.assertEqual(self.scene.annotate(self.pcm, self.turns[:2]), first)
        self.assertEqual(len(self.calls), 3)
        self.assertNotIn("who", self.turns[0])
        self.scene.reset()
        self.assertFalse(self.scene.decisions or self.scene.groups)

    def test_explicit_override_and_near_ties(self):
        known = [dict(self.turns[0], who="Mira"), dict(self.turns[1], who="Jo"), self.turns[2]]
        result = self.scene.annotate(self.pcm, known)
        self.assertEqual(result[-1]["who"], "Mira")
        self.assertEqual(len(self.scene.groups["Mira"]), 1)
        self.scene.feature = lambda _: [1, 1]
        self.assertIsNone(self.scene.annotate(self.pcm, self.turns[:1], 9)[0]["who"])
        fixed = self.scene.annotate(self.pcm, [dict(self.turns[2], who="Jo", fixed=True)])
        self.assertEqual(fixed[0]["who"], "Jo")
        self.assertEqual(self.scene.annotate(self.pcm, self.turns)[-1]["who"], "Jo")

    def test_no_inference_on_overlap_short_silence_or_noise(self):
        turns = [dict(start=0, end=1), dict(start=.5, end=2), dict(start=2, end=2.2),
                 dict(start=2.2, end=3, event="music")]
        self.assertTrue(all(t["who"] is None for t in self.scene.annotate(self.pcm, turns)))
        self.scene.annotate(self.pcm * 0, self.turns)
        self.assertFalse(self.calls)
        for pcm in (self.pcm * np.nan, self.pcm[:30], self.pcm[:, None]):
            with self.assertRaises(ValueError):
                self.scene.annotate(pcm, self.turns)
