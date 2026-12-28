import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "helper"))
import delivery
import speech
import fake_sarvam


class DeliveryTest(unittest.TestCase):
    def test_wording_and_explicit_delivery(self):
        for text, wanted in [("WAIT FOR ME!", "shouting"), ("[whispering] WAIT!", "whisper"),
                             ("(mocking) How sweet.", "sarcastic"), ("I… I see.", "hesitant"),
                             ("[laughs] Yes.", "happy"), ("A quiet morning.", "neutral")]:
            self.assertEqual(delivery.infer(text), wanted)

    def test_only_acoustic_hints_can_direct_a_turn_without_a_transcript(self):
        rows = delivery.direct([dict(emotion="fear"), dict(emotion="unknown")])
        self.assertEqual([row["mood"] for row in rows], ["scared", "neutral"])

    def test_stage_directions_need_delimiters(self):
        for text, expected in [("（小声）声が聞こえる。", "whisper"), ("【皮肉】はいはい。", "sarcastic"),
                               ("[소리치며] 어디야?", "shouting"), ("[웃음] 괜찮아.", "happy"),
                               ("[गुस्से में] कहाँ हो?", "angry"), ("(रोते हुए) रुको", "sad")]:
            self.assertEqual(delivery.infer(text), expected)
        self.assertEqual(delivery.infer("We were talking about 小声 and 皮肉."), "neutral")

    def test_single_turn_windows_keep_a_recent_baseline_without_counting_replays(self):
        levels = delivery.SceneLevels()
        def add(at, db, **kwargs):
            return levels.direct([dict(start=0, end=1, dbfs=db, **kwargs)], at)[0]["mood"]
        for at in (0, 1, 2):
            self.assertEqual(add(at, -34), "neutral")
        self.assertEqual(add(3, -20), "shouting")
        self.assertEqual(add(4, -52), "whisper")
        self.assertEqual(add(3, -20), "shouting")
        self.assertEqual(add(5, -55, mood="happy"), "happy")
        self.assertEqual(add(6, -5, event="music"), "neutral")
        self.assertEqual(len(levels.recent), 6)
        self.assertEqual(add(80, -20), "neutral")
        self.assertEqual(add(1.5, -50), "neutral")
        for i in range(100):
            add(100+i, -38)
        self.assertEqual(len(levels.recent), 64)

    def test_quiet_speaker_gets_own_baseline(self):
        levels = delivery.SceneLevels()
        for i, db in enumerate([-50]*3 + [-25]*5):
            levels.direct([dict(start=0, end=1, dbfs=db, who="A" if i < 3 else "B")], i)
        line = dict(start=0, end=1, dbfs=-50, who="A")
        self.assertEqual(levels.direct([line], 8)[0]["mood"], "neutral")

    def test_loudness_and_reactions(self):
        turns = [dict(text="Hey", dbfs=db) for db in (-20, -31, -32, -33, -50)]
        self.assertEqual([t["mood"] for t in delivery.direct(turns)],
                         ["shouting", "neutral", "neutral", "neutral", "whisper"])
        self.assertEqual(delivery.direct([dict(mood="sound")])[0]["mood"], "sound")

    def test_different_direction_changes_audio_cache_key_without_changing_words_or_voice(self):
        with patch.object(sys, "platform", "darwin"), patch("subprocess.run") as run:
            run.return_value.stdout = b"Samantha en_US # voice"
            mac = speech.MacSpeech()
        calm = mac.request("Come here.", "")
        raised = mac.request("Come here.", "", "shouting")
        self.assertNotIn("rate", calm)
        self.assertGreater(raised["rate"], 175)
        for key in ("speaker", "text"):
            self.assertEqual(calm[key], raised[key])
        self.assertEqual(mac.request("Come here.", "", "neutral", .1)["rate"], 230)
        wav = fake_sarvam.tone(.15, speech.RATE)
        louder = delivery.amplify(wav, 1.45)
        self.assertNotEqual(wav, louder)
        speech.check_wav(louder)
