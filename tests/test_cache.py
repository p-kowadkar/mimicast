import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "helper"))
import helper


class CacheTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = helper.Clips(Path(tmp.name), budget=8)
        self.addCleanup(self.store.db.close)

    def write(self, key, paid=False):
        self.store.save(key*32, dict(text="test", model="sample", speaker="example", language_code="hi"),
                        b"wave", billable=paid)
        self.store.note_use("episode", 1, key*32)

    def test_cache_evicts_only_old_newly_managed_local_speech(self):
        with patch("helper.time.time", side_effect=range(100, 130)):
            self.write("a", paid=True)
            self.write("b")
            self.write("c")
            self.store.read("b"*32)
            self.write("d")
        self.assertIsNone(self.store.read("c"*32))
        self.assertEqual(self.store.chars_since(0), 4)
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM uses").fetchone()[0], 3)
        for key in "abd":
            self.assertEqual(self.store.read(key*32), b"wave")

    def test_tiny_cache_skips_large_lines_without_orphans(self):
        self.store.budget = 0
        self.write("e")
        self.assertIsNone(self.store.read("e"*32))
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM uses").fetchone()[0], 0)
        self.write("f", paid=True)
        self.assertEqual(self.store.read("f"*32), b"wave")
