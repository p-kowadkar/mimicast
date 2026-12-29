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
