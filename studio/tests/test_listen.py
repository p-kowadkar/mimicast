import random
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import numpy as np  # noqa: E402
from listen import (LONG, RATE, Listener, agreed, breaths, cut, distance, join, likelihood, once, part,  # noqa: E402
                    readings, spaced, tidy, timed, written)
from shared import Problem, Stale  # noqa: E402
from test_studio import make  # noqa: E402
from watch import HOP, WINDOW  # noqa: E402

MARK = {"ja": "あ", "ko": "가", "en": "w", "zh": "中"}
STEP = .5  # one word every half second, named after its place in the show


def talk(turns, seconds):
    """Speech whose loudness says what time it is, so a stand-in can read words from it."""
    pcm = np.zeros(round(seconds * RATE), np.float32)
    for a, b in turns:
        at = np.arange(round(a * RATE), round(b * RATE))
        pcm[at] = .1 + at / RATE / 1000
    return pcm


class FakeEars:
    def __init__(self, language=lambda time: "ja", event="speech", turns=None):
        self.turns = turns  # people who don't pause between them
        self.language, self.event, self.asked, self.during = language, event, [], None

    def segments(self, pcm):
        on = np.flatnonzero(np.diff(np.concatenate([[0], np.abs(pcm) > .05, [0]]).astype(int)))
        found = [(a / RATE, b / RATE, 0) for a, b in on.reshape(-1, 2)]
        if self.turns and found:
            first = (float(pcm[round(found[0][0] * RATE)]) - .1) * 1000 - found[0][0]
            return [(max(0, a - first), min(b - first, len(pcm) / RATE), i % 2) for i, (a, b) in enumerate(self.turns)
                    if b - first > 0 and a - first < len(pcm) / RATE]
        return found

    def hear(self, pcm, language):
        """Asked for the wrong language, it still writes the letters it hears."""
        on = np.flatnonzero(np.abs(pcm) > .05)
        time = (pcm.astype(float) - .1) * 1000
        first, last = time[on[0]], time[on[-1]]
        marks = np.arange(np.ceil(first / STEP - .01), np.ceil(last / STEP - .01)) * STEP
        tokens = [f" {MARK[self.language(first)]}{m:.1f}" for m in marks]
        return {"tokens": tokens, "text": "".join(tokens), "times": [on[0] / RATE + m - first for m in marks],
                "language": language or self.language(first)}

    def words(self, takes, *languages):
        self.asked += [(language, len(takes)) for language in languages]
        if self.during:
            self.during()
        return {code: [self.hear(pcm, code) for pcm, _ in takes] for code in languages}

    def settle(self, results, language):
        best = results[agreed([r["text"] for r in results])[0]]
        # Words are timed in the first take.
        return {**best, "times": results[0]["times"], "language": language, "emotion": "neutral", "event": self.event}


def whole(pcm):
    return np.stack([pcm, np.zeros_like(pcm)])


def run(ears, pcm, hop=3., language="", keep=48):
    listener, lines = Listener(ears, language), []
    ends = [*np.arange(hop, len(pcm) / RATE, hop), len(pcm) / RATE]
    for end in ends:
        end = round(end * RATE)
        start = max(0, end - keep * RATE)
        lines += listener.listen(pcm[start:end], start, over=end == len(pcm))
    return lines, listener


class PiecesTest(unittest.TestCase):
    def test_breaths_join_and_speakers_never_overlap(self):
        self.assertEqual(join([(0, 1, 0), (1.2, 2, 0), (1.8, 3, 1), (2.95, 3.05, 0), (4, 5, 1)]),
                         [[0, 2, 0], [2, 3, 1], [4, 5, 1]])

    def test_long_turns_split_at_a_sentence_then_at_a_breath(self):
        self.assertEqual(cut([" One", ".", " Two", " three"], [0, 2, 3, 7], 10, 18),
                         [("One.", 10, 13), ("Two three", 13, 18)])
        self.assertEqual([p[0] for p in cut([" a", " b", " c", " d"], [0, 1.5, 4, 5], 0, 8)], ["a b", "c d"])
        self.assertEqual(cut([" a"], [0], 0, 9), [("a", 0, 9)])

    def test_spaces_stay_only_where_the_language_uses_them(self):
        self.assertEqual(tidy(" 赤い 箱 です 。 "), "赤い箱です。")
        self.assertEqual(tidy(" 빨간  상자"), "빨간 상자")
        self.assertEqual(tidy("OK 行こう"), "OK 行こう")

    def test_word_break_errors_can_hide_in_an_exact_letter_match(self):
        from measure_listening import compare_line
        self.assertEqual(compare_line("상자는 비었다.", ["상 자는 비었다."]), (0, True))
        self.assertEqual(compare_line("한 번 더", ["한번 더"]), (0, True))
        self.assertEqual(compare_line("Hello, world!", ["Hello.", "World"]), (0, False))
        self.assertEqual(compare_line("안녕.반가워", ["안녕", "반가워"]), (0, False))
        self.assertEqual(compare_line("상자는 비었다.", ["상자는 비었어."]), (1, False))

    def test_korean_keeps_its_spaces_except_before_endings(self):
        say = lambda *tokens: tidy("".join(spaced(tokens)))
        self.assertEqual(say("왜", " 불", " 을", " 안", " ", "켜", " 요", "?"), "왜 불을 안 켜요?")
        self.assertEqual(say(" 있", " 었", " 어", "요", "."), "있었어요.")
        self.assertEqual(say("그", "럼", " 어", "제", " 어", "디", "에"), "그럼 어제 어디에")

    def test_a_lone_syllable_joins_the_next_unless_it_is_a_word(self):
        for wrong, right in (("상 자는 비었어요", "상자는 비었어요"), ("기 차가 떠 나요", "기차가 떠나요"), ("조용 해요", "조용해요"),
                             ("넘어 졌어", "넘어졌어"), ("다 리가 아파", "다리가 아파"), ("올 지도 몰라", "올지도 몰라")):
            self.assertEqual("".join(spaced(re.split("(?= )", wrong))), right)
        for text in ("이 길로 두 번 더 가 봐", "우리가 졌어", "아, 네 시야", "본 것 같아", "빨리 해", "지도 어디 있어?", "안 해요",
                     "라면 먹고 갈래?", "말을 할 줄은 몰랐어", "둘 다 조용히 해", "왜 안 와?"):
            self.assertEqual("".join(spaced(re.split("(?= )", text))), text)

    def test_a_syllable_written_twice_at_once_is_said_once(self):
        self.assertEqual(once([" 거예요", "요", "."], [0, .06, .12]), ([" 거예요", "."], [.06, .12]))
        self.assertEqual(once([" 어", "어요"], [0, .06]), ([" 어요"], [.06]))
        self.assertEqual(once(["네", " 네"], [0, .3])[0], ["네", " 네"])
        self.assertEqual(once([" ", "를", "は", "は"], [0, .06, .12, .18])[0], [" ", "를", "は", "は"])

    def test_every_take_has_a_say_in_each_reading(self):
        def take(*frames):  # a pause, then tokens 1 to 7
            scores = np.full((len(frames), 8), .001)
            for row, likely in zip(scores, frames):
                for token, p in likely.items():
                    row[token] = p
            return np.log(scores / scores.sum(axis=1, keepdims=True))
        first = take({0: 1}, {1: .55, 2: .45}, {0: 1}, {3: 1}, {3: 1}, {0: 1}, {3: 1})
        second = take({2: .9, 1: .1}, {0: 1}, {3: 1}, {0: 1}, {3: 1})
        self.assertEqual(readings(first)[0], (1, 3, 3))
        self.assertIn((2, 3, 3), readings(first))
        both = lambda said: likelihood(first, said) + likelihood(second, said)
        self.assertGreater(both((2, 3, 3)), both((1, 3, 3)))
        self.assertGreater(likelihood(first, (1, 3, 3)), likelihood(first, (1, 3)))  # a repeat needs a pause
        self.assertEqual(timed(first, (1, 3, 3)), [1, 3, 6])
        self.assertEqual((timed(first, ()), readings(take({0: 1}, {0: 1}))[0]), ([], ()))
        self.assertAlmostEqual(np.logaddexp.reduce([likelihood(take({1: .5, 0: .5}), s) for s in ((), (1,))]), 0, 1)

    def test_the_reading_most_like_the_others_is_kept(self):
        self.assertEqual([distance(*p) for p in (("", "ab"), ("abc", "abc"), ("kitten", "sitting"))], [2, 0, 3])
        self.assertEqual(agreed(["빨간 3자", "빨간 상자", "빨간상자.", "알간 상자"])[0], 1)
        self.assertEqual(agreed(["a", "a"]), (0, 1))
        self.assertEqual(agreed(["ab", "cd"]), (0, 0))
        self.assertEqual(agreed(["", ""]), (0, 1))
        self.assertEqual(agreed(["a"]), (0, 1))

    def test_letters_outrank_the_recognizer_about_the_language(self):
        self.assertEqual([written(t, "zh") for t in ("상자는 벌써", "箱はもう", "Mラげ", "你好", "OK")], ["ko", "ja", "ja", "zh", "zh"])

    def test_a_pause_separates_voices_the_model_took_for_one(self):
        self.assertEqual(part([(0, 5, 0), (6, 7, 1)], [(2, 3), (5, 6)]), [(0, 2, 0), (3, 5, 0), (6, 7, 1)])
        [(a, b)] = breaths(talk([(0, 2), (3, 5), (5.2, 6)], 6))
        self.assertAlmostEqual(a, 2, 1)
        self.assertAlmostEqual(b, 3, 1)


class ListenerTest(unittest.TestCase):
    def test_quick_answers_never_share_a_word(self):
        for seed in range(12):
            dice, turns, at = random.Random(seed), [], .33
            while at < 50:
                end = at + dice.choice([.7, 1.3, 2.4, 4, 9])
                turns.append((at, end))
                at = end + dice.choice([0, .05, .2])
            lines, _ = run(FakeEars(turns=turns), talk(turns, at + 1))
            said = " ".join(line["text"] for line in lines).split()
            self.assertEqual(len(said), len(set(said)), seed)
            self.assertGreater(len(said), 95 * at / 100 / STEP - 3, seed)
            self.assertTrue(all(a["end"] <= b["start"] for a, b in zip(lines, lines[1:])), seed)

    def test_a_show_that_changes_language_is_followed(self):
        turns = [(k * 3 + .3, k * 3 + 2.3) for k in range(30)]
        lines, listener = run(FakeEars(lambda t: "ja" if t < 45 else "ko"), talk(turns, 92))
        self.assertEqual(listener.language(), "ko")
        self.assertEqual({line["language"] for line in lines if line["start"] > 63 * RATE}, {"ko"})

    def test_every_word_is_used_once_however_the_windows_fall(self):
        for seed in range(12):
            dice, turns, at = random.Random(seed), [], .33
            while at < 60:
                end = at + dice.choice([.6, 1.4, 3, 8, 17])
                turns.append((at, end))
                at = end + dice.choice([.6, 1.1, 5])
            pcm = talk(turns, at + 1)
            lines, _ = run(FakeEars(), pcm, dice.choice([1.7, 3]))
            said = " ".join(line["text"] for line in lines).split()
            wanted = [f"あ{m * STEP:.1f}" for m in range(200) if any(a <= m * STEP < b for a, b in turns)]
            self.assertEqual(said, wanted, seed)
            self.assertTrue(all(a["end"] <= b["start"] for a, b in zip(lines, lines[1:])))
            self.assertLessEqual(max(line["end"] - line["start"] for line in lines) / RATE, LONG + .6)

    def test_silence_costs_nothing_and_noises_are_not_lines(self):
        quiet = FakeEars()
        quiet.segments = lambda pcm: self.fail("silence was examined")
        self.assertEqual(run(quiet, np.zeros(20 * RATE, np.float32))[0], [])
        self.assertEqual(run(FakeEars(event="laughter"), talk([(1, 3)], 8))[0], [])

    def test_a_turn_waits_until_it_is_over(self):
        ears, pcm = FakeEars(), talk([(1, 4.5)], 9)
        listener = Listener(ears)
        self.assertEqual(listener.listen(pcm[:3 * RATE], 0), [])
        [line] = listener.listen(pcm[:6 * RATE], 0)
        self.assertAlmostEqual(line["start"] / RATE, 1, 2)
        self.assertAlmostEqual(line["end"] / RATE, 4.5, 2)

    def test_a_foreign_sentence_is_read_in_its_own_language_and_the_show_goes_on(self):
        ears = FakeEars(lambda t: "en" if 12 < t < 19 else "ja")
        lines, listener = run(ears, talk([(1, 4), (5, 8), (13, 17), (20, 23), (24, 27)], 30))
        self.assertEqual([line["language"] for line in lines], ["ja", "ja", "en", "ja", "ja"])
        self.assertEqual(listener.language(), "ja")

    def test_a_short_unclear_line_is_read_in_the_language_of_the_show(self):
        ears = FakeEars()
        hear = ears.hear
        # Too short to be sure of. It's called Chinese, and the readings in every language are poor.
        ears.hear = lambda pcm, language: ({**hear(pcm, language), "language": language or "zh", "text": "あ中w가"}
                                           if len(pcm) < 1.4 * RATE else hear(pcm, language))
        lines, _ = run(ears, talk([(1, 4), (5, 8), (10, 10.6), (13, 16)], 20))
        self.assertEqual([line["language"] for line in lines], ["ja"] * 4)

    def test_a_wrong_first_guess_about_the_language_is_noticed(self):
        ears = FakeEars(lambda t: "ko")
        hear = ears.hear
        ears.hear = lambda pcm, language: hear(pcm, language) if language else {**hear(pcm, ""), "language": "ja"}
        lines, listener = run(ears, talk([(1, 3), (4, 6), (7, 9)], 12))
        self.assertEqual({line["language"] for line in lines}, {"ko"})
        self.assertEqual(listener.language(), "ko")

    def test_a_reading_is_timed_from_where_it_was_cut(self):
        ears, pcm = FakeEars(), talk([(1, 9)], 12)
        for mixed in (None, pcm):
            lines = Listener(ears, "ja").listen(pcm, 0, True, mixed)
            self.assertEqual(lines[1]["text"].split()[0], f"あ{lines[1]['start'] / RATE:.1f}")

    def test_the_full_mix_is_only_used_beside_the_clean_dialogue(self):
        ears, pcm = FakeEars(), talk([(1, 3)], 6)
        Listener(ears, "ja").listen(pcm, 0, True)
        Listener(ears, "ja").listen(pcm, 0, True, pcm)
        self.assertEqual(ears.asked, [("ja", 3), ("ja", 5)])

    def test_a_chosen_language_is_used_from_the_start(self):
        ears = FakeEars()
        run(ears, talk([(1, 2)], 5), language="ko")
        self.assertEqual({code for code, _ in ears.asked}, {"ko"})
        with self.assertRaises(Problem) as caught:
            Listener(ears, "hi")
        self.assertIn("captions", str(caught.exception))


class WatchListenTest(unittest.TestCase):
    def feed(self, watch, pcm, generation=0, start=0):
        lines = []
        for at in range(0, len(pcm) - WINDOW + 1, HOP):
            watch.window(generation, start + at, pcm[at:at + WINDOW])
            lines += watch.listen(generation)
        return lines

    def test_lines_come_translated_with_a_voice_and_can_be_spoken(self):
        watch = make(whole, ears=FakeEars())
        [line] = self.feed(watch, talk([(1, 3)], 12))
        self.assertTrue(line["text"].startswith("ja>en あ1.0"))
        self.assertEqual((line["language"], line["voice"]), ("ja", "b"))
        self.assertLessEqual(line["room"], 3.1)
        self.assertTrue(watch.clip(0, line["id"]).startswith(b"RIFF"))

    def test_speech_already_in_the_dub_language_is_left_alone(self):
        self.assertEqual(self.feed(make(whole, ears=FakeEars(lambda t: "en")), talk([(1, 3)], 12)), [])

    def test_each_language_is_translated_from_itself(self):
        watch = make(whole, ears=FakeEars(lambda t: "ja" if t < 4 else "ko"))
        lines = self.feed(watch, talk([(1, 2.5), (4.2, 8.4)], 12))
        self.assertEqual([line["text"][:5] for line in lines], ["ja>en", "ko>en"])

    def test_a_jump_starts_again_and_the_same_scene_can_be_heard_twice(self):
        watch, pcm = make(whole, ears=FakeEars()), talk([(1, 3)], 12)
        first = self.feed(watch, pcm)
        watch.begin(1, 0)
        again = self.feed(watch, pcm, 1)
        self.assertEqual([x["text"] for x in first], [x["text"] for x in again])
        self.assertNotEqual(first[0]["id"], again[0]["id"])
        with self.assertRaises(Stale):
            watch.listen(0)

    def test_an_answer_overtaken_by_a_jump_is_dropped(self):
        ears = FakeEars()
        watch = make(whole, ears=ears)
        watch.window(0, 0, talk([(1, 3)], 6))
        ears.during = lambda: watch.begin(1, 9 * RATE)
        with self.assertRaises(Stale):
            watch.listen(0)
        self.assertEqual(watch.lines, {})


if __name__ == "__main__":
    unittest.main()
