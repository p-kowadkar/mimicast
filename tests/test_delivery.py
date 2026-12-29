import array
import io
import math
import sys
import unittest
import wave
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

    def samples(self, audio):
        with wave.open(io.BytesIO(audio)) as source:
            return array.array("h", source.readframes(source.getnframes()))

    def test_a_loud_line_gets_louder_without_flat_tops(self):
        rate = speech.RATE
        wav = self.write([round(31000 * math.sin(2 * math.pi * 200 * i / rate)) for i in range(rate // 5)])
        before, after = self.samples(wav), self.samples(delivery.amplify(wav, 1.6))
        self.assertGreater(sum(x * x for x in after), 1.3 * sum(x * x for x in before))
        self.assertLessEqual(max(map(abs, after)), delivery.LOUDEST)
        # Order is kept, so peaks stay peaks and nothing flips over.
        pairs = sorted(zip(before, after))
        self.assertTrue(all(a[1] <= b[1] for a, b in zip(pairs, pairs[1:])))
        self.assertEqual(len(before), len(after))
        quiet = self.samples(delivery.amplify(self.write([-32768, 32767, 0, 5]), .5))
        self.assertEqual(list(quiet), [-16384, 16384, 0, 2])
        self.assertLessEqual(max(map(abs, self.samples(delivery.amplify(self.write([-32768, 32767]), 1.6)))), delivery.LOUDEST)

    def write(self, values):
        out = io.BytesIO()
        with wave.open(out, "wb") as dest:
            dest.setnchannels(1), dest.setsampwidth(2), dest.setframerate(speech.RATE)
            dest.writeframes(array.array("h", values).tobytes())
        return out.getvalue()

    def mac(self, listing=b"Samantha en_US # voice\nEddy (English (US)) en_US # voice\nLekha hi_IN # voice"):
        with patch.object(sys, "platform", "darwin"), patch("subprocess.run") as run:
            run.return_value.stdout = listing
            return speech.MacSpeech()

    def said(self, backend, body):
        sent = []
        def render(command, text, gone=None, limit=30):
            sent.append(text.decode())
            Path(command[command.index("-o") + 1]).write_bytes(fake_sarvam.tone(.1, speech.RATE))
        with patch("speech.render", side_effect=render):
            speech.check_wav(backend.speak(body))
        return sent[0]

    def test_moods_move_the_pitch_and_dialogue_cannot(self):
        mac = self.mac()
        samantha, eddy = mac.voices
        self.assertNotIn("pitch", mac.request("Come here.", samantha))
        self.assertEqual(self.said(mac, mac.request("Come here.", samantha)), "Come here.")
        self.assertEqual(self.said(mac, mac.request("Come here.", samantha, "excited")), "[[pbas +5]]Come here.")
        self.assertEqual(self.said(mac, mac.request("Come here.", samantha, "sad")), "[[volm 0.7]][[pbas -2]]Come here.")
        self.assertNotIn("[[", self.said(mac, mac.request("[[pbas 90]]Come here.", samantha)))
        # Lowering these older voices ruins them.
        self.assertNotIn("pitch", mac.request("Come here.", eddy, "sad"))
        self.assertIn("pitch", mac.request("Come here.", eddy, "excited"))

    def test_one_installed_voice_becomes_four_people(self):
        hindi = self.mac().select("hi")
        self.assertEqual([name for name, _, _ in hindi.voices.values()], ["Lekha", "Lekha, low", "Lekha, high", "Lekha, warm"])
        lines = [self.said(hindi, hindi.request("रुको।", voice)) for voice in hindi.voices]
        self.assertEqual(lines, ["रुको।", "[[volm 0.7]][[pbas -4]]रुको।", "[[pbas +6]]रुको।", "[[volm 0.7]][[pbas -2]]रुको।"])
        self.assertEqual(len(self.mac().voices), 2)
