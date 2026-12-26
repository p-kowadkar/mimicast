import json
import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "helper"))
import casting


def line(index, start, text="Hello.", length=2.0):
    return {"index": index, "start": start, "end": start + length, "text": text}


def someone(number, sex, depth=3, softness=3, energy=3, age="adult"):
    return {"id": str(number), "name": f"P{number}", "sex": sex, "depth": depth, "softness": softness, "energy": energy, "age": age}


HEARD = {v: 100 + 6 * i if casting.KNOWN.get(v.partition("_en_")[0]) == "M" else 190 + 3 * i
         for i, v in enumerate(casting.V4_ENGLISH)}


class Alignment(unittest.TestCase):
    def test_nested_overlaps_and_input_order(self):
        lines = [line(0, 5), line(1, 0), line(2, 13)]
        original = [line(0, 0, "long", 10), line(1, 1, "short"), line(2, 3, "touching"),
                    line(3, 5, "overlap"), line(4, 6.5, "only a quarter")]
        self.assertEqual(casting.align(lines, original),
                         {0: ["long", "overlap"], 1: ["long", "short"], 2: []})
        self.assertEqual(casting.align(lines, original[::-1]),
                         {0: ["overlap", "long"], 1: ["short", "long"], 2: []})
        self.assertEqual(casting.align(lines, []), {0: [], 1: [], 2: []})


class Voices(unittest.TestCase):
    def setUp(self):
        self.voices = casting.roster("v4-en", HEARD)

    def test_sex_is_never_compromised_and_leads_never_share_a_name(self):
        people = [someone(i, "F" if i % 2 else "M", depth=1 + i % 5) for i in range(1, 11)]
        chosen = casting.assign(people, self.voices, {})
        sex = {v["id"]: v["sex"] for v in self.voices}
        for who in people:
            self.assertEqual(sex[chosen[who["id"]]["speaker"]], who["sex"])
        names = [c["speaker"].partition("_en_")[0] for c in chosen.values()]
        self.assertEqual(len(names), len(set(names)))

    def test_depth_and_softness_decide(self):
        chosen = casting.assign([someone(1, "F", depth=1, softness=5, energy=1), someone(2, "F", depth=5, softness=1, energy=4)], self.voices, {})
        by_id = {v["id"]: v for v in self.voices}
        soft, strong = by_id[chosen["1"]["speaker"]], by_id[chosen["2"]["speaker"]]
        self.assertGreater(soft["softness"], strong["softness"])
        self.assertLess(soft["depth"], strong["depth"])

    def test_sharing_shifts_the_pitch(self):
        few = [v for v in self.voices if v["name"] == "varun"]
        chosen = casting.assign([someone(i, "M") for i in range(1, 4)], few, {})
        self.assertEqual(len({c["pitch"] for c in chosen.values()}), 3)

    def test_the_series_keeps_its_voices(self):
        lock = {"speaker": "simran_en_sales", "pitch": 0}
        chosen = casting.assign([someone(1, "F"), someone(2, "F")], self.voices, {"P2": lock})
        self.assertEqual(chosen["2"], lock)
        self.assertNotIn("simran", chosen["1"]["speaker"])

    def test_a_voice_of_unknown_sex_is_left_out_until_measured(self):
        self.assertNotIn("sophia", {v["name"] for v in casting.roster("v4-en", {})})
        self.assertIn("sophia", {v["name"] for v in self.voices})
        self.assertEqual(len(casting.roster("v3", {})), 37)

    def test_which_roster(self):
        self.assertEqual(casting.roster_name("bulbul:v3", "hi-IN"), "v3")
        self.assertEqual(casting.roster_name("bulbul:v4-flash", "en-IN"), "v4-en")
        self.assertIsNone(casting.roster_name("bulbul:v4-flash", "hi-IN"))

    def test_measures_pitch(self):
        for hertz in (95, 130, 210, 290):
            rate = 24000
            buzz = [int(4000 * sum(math.sin(2 * math.pi * hertz * k * i / rate) / k for k in range(1, 6))) for i in range(rate)]
            self.assertAlmostEqual(casting.pitch_of(buzz, rate), hertz, delta=hertz * 0.04)
        self.assertIsNone(casting.pitch_of([0] * 24000, 24000))


class Script(unittest.TestCase):
    PEOPLE = json.dumps({"series": "Kosys!", "characters": [
        {"name": "Akane", "aliases": ["アカネ", "祝園"], "sex": "female", "age": "adult", "depth": 3, "softness": 2, "energy": 2},
        {"name": "Uyagawa", "aliases": ["敬川"], "sex": "male", "age": "adult", "depth": 4, "softness": 1, "energy": 5},
        {"name": "akane"}, "nonsense"]}, ensure_ascii=False)

    def read(self, lines, original=(), labels=None, people=None, known=None):
        asked = []

        def ask(prompt, most):
            asked.append(prompt)
            if "casting director" in prompt:
                return "Sure!\n```json\n" + (people or self.PEOPLE) + "\n```"
            part = prompt.split("=== LABEL THESE ===")[1].split("=== STOP ===")[0]
            numbers = [int(row.split("|")[0]) for row in part.strip().splitlines()]
            return labels(numbers) if labels else "\n".join(f"{n}|1|angry" for n in numbers)

        return casting.read_script(ask, lines, list(original), "Episode 1", "OPAP-JP", known or {}, lambda t: None), asked

    def test_reads_a_script(self):
        (series, people, labels), asked = self.read([line(i, i * 3) for i in range(120)])
        self.assertEqual(series, "Kosys!")
        self.assertEqual([p["name"] for p in people], ["Akane", "Uyagawa", "Another man", "Another woman"])
        self.assertEqual(labels[119], ["1", "angry"])
        self.assertEqual(len(asked), 4)

    def test_names_in_the_captions_beat_the_guess(self):
        lines = [line(0, 0), line(1, 3), line(2, 6, length=4)]
        original = [{**line(0, 0), "text": "（敬川）違う！"}, {**line(1, 3), "text": "（キーボードの効果音）ピピピ"},
                    {**line(2, 6), "text": "（敬川）はい"}, {**line(3, 8), "text": "そうです"}]
        (_, _, labels), _ = self.read(lines, original)
        self.assertEqual([labels[i][0] for i in range(3)], ["2", "1", "1"])

    def test_rows_it_skipped_or_garbled(self):
        def labels(numbers):
            return "\n".join(["Here you go:"] + [f"- {n} | M | FURIOUS" for n in numbers if n % 2] + ["2|99|angry"])
        (_, _, found), asked = self.read([line(i, i * 3) for i in range(6)], labels=labels)
        self.assertEqual(found[0], ["M", "neutral"])
        self.assertEqual(found[1], ["M", "neutral"])  # skipped twice, so it stays with the last speaker
        self.assertEqual(len(asked), 3)

    def test_gives_up_when_the_model_makes_no_sense(self):
        with self.assertRaises(ValueError):
            self.read([line(0, 0)], people="{}")
        with self.assertRaises(ValueError):
            self.read([line(i, i) for i in range(4)], labels=lambda n: "I can't help with that.")

    def test_known_series_are_offered_by_name(self):
        _, asked = self.read([line(0, 0)], known={"Kosys!": ["Akane"]})
        self.assertIn("- Kosys!: Akane", asked[0])


class Mood(unittest.TestCase):
    def test_moods_change_the_settings_within_limits(self):
        text, settings = casting.perform("Get out.", "shouting", {}, {"pace": 2, "loudness": 2}, 0.45)
        self.assertEqual((text, settings["pace"], settings["pitch"], settings["loudness"]), ("Get out!", 2, 0.5, 2.5))
        self.assertEqual(casting.perform("Fine.", "neutral", {}, {}), ("Fine.", {}))
        self.assertEqual(casting.perform("Fine.", "no such mood", {}, {}), ("Fine.", {}))

    def test_a_mood_can_be_replaced(self):
        moods = {"angry": {"before": "(crossly) "}}
        self.assertEqual(casting.perform("No. Stop it!", "angry", moods, {}), ("(crossly) No. (crossly) Stop it!", {}))


if __name__ == "__main__":
    unittest.main()
