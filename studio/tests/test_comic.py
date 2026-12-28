import io
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from comic import EACH, FPS, Comic, Reader  # noqa: E402
from languages import TranslationError  # noqa: E402
from shared import Problem  # noqa: E402
from test_studio import FakeSystem, ServerTest as Served  # noqa: E402
from voices import Speech  # noqa: E402

TOOLS = shutil.which("ffmpeg") and shutil.which("ffprobe")


def comic(**more):
    return Comic(Speech(FakeSystem()), **more)


def picture(frames):
    return subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"testsrc=s=320x180:r={FPS}", "-frames:v", str(frames),
                           "-c:v", "libx264", "-bf", "0", "-f", "h264", "pipe:1"], capture_output=True, check=True).stdout


class ComicTest(unittest.TestCase):
    def test_people_keep_their_voices_as_others_join(self):
        some = {p["who"]: p["voice"] for p in comic().cast("en", ["Aki", "Ren"], {})["people"]}
        more = {p["who"]: p["voice"] for p in comic().cast("en", ["Aki", "Ren", "Mio"], {})["people"]}
        self.assertEqual(some, {who: more[who] for who in some})
        self.assertEqual(len(set(more.values())), 3)

    def test_a_chosen_voice_holds_and_a_missing_one_is_ignored(self):
        view = comic().cast("en", ["Aki", "Ren"], {"Aki": "d", "Ren": "gone", "Nobody": "a"})
        self.assertEqual([p["voice"] for p in view["people"]], ["d", "c"])
        self.assertEqual({p["voice"] for p in comic().cast("hi", ["Aki", "Ren"], {"Aki": "d"})["people"]}, {"only"})

    def test_a_missing_language_is_explained(self):
        def missing(*_):
            raise TranslationError("Install offline translation languages ja and hi on this Mac.")
        with self.assertRaises(Problem) as caught:
            comic(translator=missing).translate(["x"], "ja", "hi")
        self.assertEqual(caught.exception.status, 503)

    def test_reading_without_developer_tools_is_explained(self):
        with mock.patch("comic.subprocess.run", side_effect=FileNotFoundError), self.assertRaises(Problem) as caught:
            Reader()(b"", "ja")
        self.assertIn("type them", str(caught.exception))

    @unittest.skipUnless(TOOLS, "needs ffmpeg")
    def test_film_joins_picture_and_sound_and_cleans_up(self):
        data = bytes(45 * EACH) + picture(45)
        folders = []
        real = tempfile.TemporaryDirectory

        def watched(**more):
            folders.append(real(**more))
            return folders[-1]
        with mock.patch("comic.tempfile.TemporaryDirectory", watched):
            film = comic().film(io.BytesIO(data), 45, len(data))
        self.assertEqual(film[4:8], b"ftyp")
        self.assertFalse(Path(folders[0].name).exists())

    @unittest.skipUnless(TOOLS, "needs ffmpeg")
    def test_film_refuses_lost_frames_nonsense_and_a_page_that_left(self):
        maker, good = comic(), picture(40)
        for body in (bytes(45 * EACH) + good, bytes(45 * EACH) + b"not a picture"):
            with self.assertRaises(Problem) as caught:
                maker.film(io.BytesIO(body), 45, len(body))
            self.assertEqual(caught.exception.status, 422)
        with self.assertRaises(ConnectionError):
            maker.film(io.BytesIO(bytes(10)), 45, 45 * EACH + 5)
        self.assertFalse(maker.joining.locked())

    def test_film_without_ffmpeg_says_how_to_get_it(self):
        with mock.patch("comic.shutil.which", return_value=None), self.assertRaises(Problem) as caught:
            comic().film(io.BytesIO(), 1, EACH + 1)
        self.assertIn("brew install ffmpeg", str(caught.exception))


class ComicServerTest(unittest.TestCase):
    setUp, ask = Served.setUp, Served.ask

    def test_the_page_can_use_it_and_others_cannot(self):
        self.assertIn(b"Turn panels into a video", self.ask("/comic", method="GET", headers={"X-Studio-Token": ""})[1])
        self.assertIn("en", self.ask("/api/comic")[1]["languages"])
        for path, body in (("/api/comic", None), ("/api/comic/cast", {}), ("/api/comic/film?frames=1", b"x"), ("/api/comic/read", b"x")):
            self.assertEqual(self.ask(path, body, {"X-Studio-Token": "wrong"})[0], 403)

    def test_voices_words_and_pictures(self):
        self.studio.comic.translator = lambda texts, a, b: [f"{a}>{b} {t}" for t in texts]
        self.studio.comic.read = lambda image, code: [{"text": code, "size": len(image)}]
        self.assertEqual(self.ask("/api/comic/words", {"texts": ["a"], "source": "ja", "target": "en"})[1], {"texts": ["ja>en a"]})
        self.assertEqual(self.ask("/api/comic/read?language=ko", b"1234")[1], {"words": [{"text": "ko", "size": 4}]})
        status, sound = self.ask("/api/comic/voice", {"language": "en", "text": "Hi", "voice": "b", "mood": "sad"})
        self.assertEqual((status, sound[:4]), (200, b"RIFF"))

    def test_bad_input_is_refused(self):
        for path, body, status in (
                ("/api/comic/cast", {"language": "en", "people": "Aki"}, 400), ("/api/comic/cast", {"language": "../", "people": []}, 400),
                ("/api/comic/words", {"texts": ["x" * 501], "source": "ja", "target": "en"}, 400),
                ("/api/comic/voice", {"language": "en", "text": "", "voice": "a", "mood": "sad"}, 400),
                ("/api/comic/read?language=--x", b"x", 400), ("/api/comic/film", b"x", 400),
                ("/api/comic/film?frames=99999999", b"x", 413), ("/api/comic/other", {}, 404)):
            self.assertEqual(self.ask(path, body)[0], status, path)


if __name__ == "__main__":
    unittest.main()
