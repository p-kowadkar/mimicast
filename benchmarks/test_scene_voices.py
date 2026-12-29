import sys
import unittest
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "helper"))
from scene_voices import SceneVoices, register
from compare_scene import score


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

    def test_fixed_label_and_explicit_clear_win_over_repeated_caption_labels(self):
        cue = dict(start=0, end=1, who="Caption")
        for speaker in ("Caption", "Mira", "Jo", None):
            if speaker != "Caption":
                self.scene.annotate(self.pcm, [dict(cue, fixed=True, who=speaker)])
            self.assertEqual(self.scene.annotate(self.pcm, [cue])[0]["who"], speaker)
        self.assertFalse(self.scene.groups)
        self.scene.reset()
        self.assertEqual(self.scene.annotate(self.pcm, [cue])[0]["who"], "Caption")

    def test_corrections_hold_when_the_edges_move(self):
        self.scene.annotate(self.pcm, self.turns)
        fix = lambda who, a, b: self.scene.annotate(self.pcm, [dict(start=a, end=b, who=who, fixed=True)])
        ask = lambda a, b: self.scene.annotate(self.pcm, [dict(start=a, end=b)])[0]["who"]
        fix("Mira", 1, 2)
        for a, b in ((1.19, 2), (.81, 1.95), (1.1, 1.6), (.9, 2.1)):
            self.assertEqual(ask(a, b), "Mira")
        self.assertEqual((ask(0, 1), ask(2, 3)), ("voice-1", "voice-1"))
        # Changing your mind about the line after a jump replaces the first edit and what it taught.
        fix("Jo", 1.1, 2.05)
        for a, b in ((1, 2), (.95, 1.9)):
            self.assertEqual(ask(a, b), "Jo")
        self.assertNotIn("Mira", self.scene.groups)
        fix(None, 1, 2)
        self.assertIsNone(ask(1.1, 2.05))
        self.assertNotIn("Jo", self.scene.groups)
        # A short line inside a long one keeps its own edit.
        fix("Long", 0, 3)
        fix("Short", 1.2, 1.8)
        self.assertEqual((ask(1.25, 1.85), ask(.1, 3)), ("Short", "Long"))

    def test_hearing_a_line_again_counts_once(self):
        self.scene.annotate(self.pcm, self.turns[:1])
        again = self.scene.annotate(self.pcm, [dict(start=.1, end=1)])
        self.assertEqual((again[0]["who"], len(self.calls), len(self.scene.groups["voice-1"])), ("voice-1", 1, 1))

    def test_a_short_line_needs_less_agreement(self):
        def third(length, likeness):
            scene = SceneVoices(".")
            samples = iter([([1, 0], None), ([likeness, (1 - likeness ** 2) ** .5], None)])
            scene._embedding = lambda _: next(samples)
            scene.annotate(self.pcm, [dict(start=0, end=2)])
            return scene.annotate(self.pcm, [dict(start=0, end=length)], start=9)[0]["who"]
        self.assertEqual(third(.5, .46), "voice-1")
        self.assertNotEqual(third(2, .46), "voice-1")
        self.assertEqual(third(.5, .3), "voice-2")

    def test_usual_pitch_of_a_speaker(self):
        samples = iter([([1, 0], 200), ([1, 0], None), ([1, 0], 210)])
        self.scene._embedding, self.scene.feature = lambda _: next(samples), None
        self.scene.annotate(self.pcm, self.turns)
        self.assertEqual((self.scene.pitch("voice-1"), self.scene.pitch("nobody")), (205, None))

    def test_repeated_intervals_do_not_mix_speakers_on_overlapping_cues(self):
        cue = self.turns[0]
        self.scene.annotate(self.pcm, [dict(cue, who="Jo", fixed=True)])
        result = self.scene.annotate(self.pcm, [dict(cue, who="A"), dict(cue, who="B")])
        self.assertEqual([r["who"] for r in result], ["A", "B"])
        self.assertEqual(self.scene.annotate(self.pcm, [cue])[0]["who"], "Jo")
        self.assertEqual(list(self.scene.groups), ["Jo"])

    def test_streaming_delivery_is_scoped_to_one_watch(self):
        def mood(offset, level):
            line = dict(start=0, end=1, text="Here.", dbfs=level)
            return self.scene.annotate(self.pcm, [line], start=offset)[0]["mood"]
        for t in (0, 1, 2):
            mood(t, -32)
        self.assertEqual(mood(3, -48), "whisper")
        self.scene.reset()
        self.assertEqual(mood(3, -48), "neutral")

    def test_pitch_requires_periodic_frames(self):
        t = np.arange(16000) / 16000
        tone = np.sin(2 * np.pi * 200 * t)
        self.assertAlmostEqual(register(tone), 200, delta=2)
        self.assertIsNone(register(tone[:1000]))
        self.assertIsNone(register(np.zeros(16000)))
        self.assertIsNone(register(np.random.default_rng(15).normal(size=16000)))

    def test_pitch_only_weakens_a_match_and_never_supplies_identity(self):
        scene = SceneVoices(".")
        result = iter([([1, 0], 150), ([.60, .80], 240), ([1, 0], 152), ([0, -1], 152)])
        scene._embedding = lambda _: next(result)
        people = [scene.annotate(self.pcm, self.turns[:1], start=i)[0]["who"] for i in range(4)]
        self.assertEqual(people, ["voice-1", "voice-2", "voice-1", "voice-3"])

    def test_close_embeddings_diverge_only_with_a_stable_pitch_history(self):
        def identify(pitches):
            scene = SceneVoices(".")
            samples = iter([([1, 0], pitches[0]), ([1, 0], pitches[1]),
                            ([.72, .694], pitches[2]), ([.72, .694], pitches[2])])
            scene._embedding = lambda _: next(samples)
            return [scene.annotate(self.pcm, self.turns[:1], start=i)[0]["who"] for i in range(4)]
        self.assertEqual(identify([155, 155, 134]), ["voice-1", "voice-1", "voice-2", "voice-2"])
        self.assertEqual(identify([145, 165, 134]), ["voice-1"] * 4)
        self.assertEqual(identify([None, 155, None]), ["voice-1"] * 4)

    def test_an_unanswered_comparison_is_never_counted_as_a_match(self):
        self.assertEqual(score(["a", "b", "a", "b"], [None, "x", "x", None]),
                         dict(kept=0, merged=1, missed=2, unanswered=2))

    def test_no_inference_on_overlap_short_silence_or_noise(self):
        turns = [dict(start=0, end=1), dict(start=.5, end=2), dict(start=2, end=2.2),
                 dict(start=2.2, end=3, event="music")]
        self.assertTrue(all(t["who"] is None for t in self.scene.annotate(self.pcm, turns)))
        self.scene.annotate(self.pcm * 0, self.turns)
        self.assertFalse(self.calls)
        for pcm in (self.pcm * np.nan, self.pcm[:30], self.pcm[:, None]):
            with self.assertRaises(ValueError):
                self.scene.annotate(pcm, self.turns)
