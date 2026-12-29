import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "helper"))
import languages


class TranslationTests(unittest.TestCase):
    def test_regions_alignment_deduplication_and_bounded_work(self):
        items = [str(i) for i in range(35)] + ["1", "2", "", "   "]
        with patch.object(languages, "_batch", side_effect=lambda batch, *_: ["t" + s for s in batch]) as call:
            self.assertEqual(languages.translate(items, "en_US", "en-IN"), items)
            call.assert_not_called()
            self.assertEqual(languages.translate(items, "ja-JP", "hi-IN"),
                             ["t" + s if s.strip() else s for s in items])
            self.assertEqual([len(a.args[0]) for a in call.call_args_list], [8, 8, 8, 8, 3])
            self.assertEqual(call.call_args.args[1:], ("ja", "hi"))
            call.reset_mock()
            languages.translate(items, "ja", "en")
            self.assertEqual([len(a.args[0]) for a in call.call_args_list], [32, 3])

    def test_a_spoken_question_is_sent_as_one(self):
        for source, lines in {
                "ja": ["切符はどこで買うの。", "誰が来た", "もう遅い。どこにいた。", "明日は休みですか"],
                "ko": ["표는 어디서 사요.", "누가 왔어", "늦었어. 왜 안 잤어."]}.items():
            for line in lines:
                sent = languages.asked(line, source)
                self.assertEqual((sent[:-1], sent[-1]), (line.rstrip("。."), "？" if source == "ja" else "?"))

    def test_statements_and_other_languages_are_sent_as_written(self):
        for source, lines in {
                "ja": ["誰も来なかった。", "何度も言った。", "何か食べたい。", "どこに行ったのかわからない。",
                       "誰が来ても開けるな。", "誰が来た？", "どうして！", "そうだった。", "。", ""],
                "ko": ["아무도 안 왔어.", "누가 왔는지 몰라.", "왜 왔냐고 물었어.", "누구나 알아.",
                       "왜냐하면 늦었어요.", "누가 왔어?", "."],
                "en": ["Who came."], "hi": ["कौन आया।"]}.items():
            for line in lines:
                self.assertEqual(languages.asked(line, source), line)

    def test_a_question_keeps_its_place_and_repeats(self):
        with patch.object(languages, "_batch", side_effect=lambda batch, *_: ["<" + s + ">" for s in batch]):
            self.assertEqual(languages.translate(["誰が来た。", "", "ごめん。", "誰が来た。"], "ja", "en"),
                             ["<誰が来た？>", "", "<ごめん。>", "<誰が来た？>"])

    def test_japanese_requests_keep_the_listener_as_the_actor(self):
        lines = ["外で待っていて。", "妹を呼んできて！", "予定を確認してきて", "先に行って。"]
        with patch.object(languages, "_batch", side_effect=lambda texts, *_: texts):
            for target in ("en", "hi"):
                self.assertEqual(languages.translate(lines, "ja", target),
                                 ["外で待っていてください。", "妹を呼んできてください！",
                                  "予定を確認してきてください", "先に行って。"])

    def test_lack_of_obligation_is_distinct_from_prohibition(self):
        self.assertEqual(languages.for_translation("あなたは来なくていい。", "ja", "hi"), "あなたは来なくてもいい。")
        for line in ("行かないで。", "行ってはいけない。", "行かなくていいの？", "行かなくてもいいよ。", "高くなくていい。"):
            self.assertEqual(languages.for_translation(line, "ja", "hi"), line)

    def test_short_korean_refusals_are_statements(self):
        lines = ["안 들어가.", "안 마셔", "안 나가!", "안 나가!", "", "안 잡아."]
        with patch.object(languages, "_batch", side_effect=lambda texts, *_: texts):
            for target in ("en", "hi"):
                self.assertEqual(languages.translate(lines, "ko", target),
                                 ["안 들어가요.", "안 마셔요", "안 나가요!", "안 나가요!", "", "안 잡아요."])

    def test_explicit_endings_leave_other_utterances_and_targets_alone(self):
        controls = {
            "ko": ["안 나가?", "안 가요.", "너는 안 가.", "가지 마.", "안 돼.", "안 갈래.", "안 가...",
                   "안 갔어.", "안 하자.", "안 한다.", "안 할 거야.", "안 가. 기다려.", "안 돼요!", "문 안 열어."],
            "ja": ["どこに行ってきて？", "待っていて…", "牛乳を買ってきてください。", "帰ってきて。寝たい。",
                   "仕事をしていて、気づかなかった。", "私が待っていて。", "あ" * 996 + "ってきて"],
        }
        with patch.object(languages, "_batch", side_effect=lambda texts, *_: texts):
            for src, lines in controls.items():
                self.assertEqual(languages.translate(lines, src, "en"), lines)
            for src, text in [("ko", "안 가."), ("ja", "立っていて。")]:
                self.assertEqual(languages.translate([text], src, "fr"), [text])

    def test_when_inside_a_japanese_word_does_not_make_a_question(self):
        for text in ["思いつきました。", "すぐに追いつきます。", "あいつが来た。", "こいつは強い。"]:
            self.assertEqual(languages.asked(text, "ja"), text)
        for text in ["いつ追いつくの。", "次はいつ来ます。"]:
            self.assertTrue(languages.asked(text, "ja").endswith("？"))

    def test_invalid_input_and_incomplete_translation_fail_closed(self):
        for code in (None, "english", "xx.", "", 3):
            with self.assertRaises(languages.TranslationError):
                languages.translate(["a"], code, "hi")
        with patch.object(languages, "executable", return_value="test"), patch("subprocess.run") as run:
            run.return_value.returncode = 0
            for result in ([""], [], [None], ["1", "2"], ["a"*1001]):
                run.return_value.stdout = json.dumps(result)
                with self.assertRaises(languages.TranslationError):
                    languages.translate(["a"], "en", "hi")
            run.return_value.returncode = 1
            run.return_value.stderr = b"missing"
            with self.assertRaisesRegex(languages.TranslationError, "Install offline"):
                languages.translate(["a"], "en", "hi")
