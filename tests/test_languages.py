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
            self.assertEqual([len(a.args[0]) for a in call.call_args_list], [32, 3])
            self.assertEqual(call.call_args.args[1:], ("ja", "hi"))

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
