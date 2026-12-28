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
