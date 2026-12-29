import http.client
import json
import sys
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import shared  # noqa: E402
import numpy as np  # noqa: E402

from scene_voices import SceneVoices  # noqa: E402
from shared import Problem, Stale  # noqa: E402
from studio import Server, Studio  # noqa: E402
from voices import Cast, Speech  # noqa: E402
from watch import HOP, KEEP, RATE, WINDOW, Tape, Watch  # noqa: E402


class FakeBackend:
    def __init__(self, language, voices):
        self.language = language
        self.voices = {v: (v, "XX", v) for v in voices}
        self.spoken = []

    def request(self, text, voice, mood="neutral", room=None):
        return {"text": text, "speaker": voice, "mood": mood}

    def speak(self, body, gone=None):
        self.spoken.append(body)
        return b"RIFF" + json.dumps(body).encode()


class FakeSystem:
    def __init__(self):
        self.backends = {"en": FakeBackend("en", ["a", "b", "c", "d"]), "hi": FakeBackend("hi", ["only"])}
        self.languages = {code: b.voices for code, b in self.backends.items()}

    def select(self, code):
        from speech import SpeechError
        if code not in self.backends:
            raise SpeechError(400, "Install a voice.")
        return self.backends[code]


def people():
    # The sign of the first sample stands in for who is speaking.
    return SceneVoices(".", feature=lambda audio: [1, 0] if audio[0] > 0 else [0, 1])


def halves(pcm):
    return np.stack([pcm * .75, pcm * .25])


def make(split=halves, source="", target="en", translator=lambda texts, a, b: [f"{a}>{b} {t}" if a != b else t for t in texts], ears=None):
    return Watch(split, people(), Speech(FakeSystem()), source, target, ears, translator)


def cue(ident, start, end, text="Hello", **more):
    return {"id": ident, "start": start, "end": end, "room": end - start, "text": text, **more}


class TapeTest(unittest.TestCase):
    def test_replaces_the_provisional_end_and_forgets_the_oldest(self):
        tape = Tape(10, keep=6)
        tape.write(10, np.ones(4))
        tape.write(12, np.full(5, 2))
        self.assertEqual(tape.read(0, 99).tolist(), [1, 2, 2, 2, 2, 2])
        self.assertEqual((tape.start, tape.end), (11, 17))
        with self.assertRaises(ValueError):
            tape.write(18, np.ones(1))


class WatchTest(unittest.TestCase):
    def test_overlapping_windows_add_back_up_to_the_original(self):
        watch = make()
        rng = np.random.default_rng(4)
        sound = rng.normal(0, .1, WINDOW + 3 * HOP).astype("float32")
        out = [watch.window(0, k * HOP, sound[k * HOP:k * HOP + WINDOW]) for k in range(4)]
        whole = np.concatenate(out, axis=1)
        np.testing.assert_allclose(whole.sum(axis=0), sound[:4 * HOP], atol=1e-6)
        np.testing.assert_allclose(watch.dialogue.read(0, 4 * HOP), whole[0], atol=1e-6)

    def test_mix_and_dialogue_stay_aligned_after_the_history_fills(self):
        watch = make()
        sound = np.random.default_rng(9).uniform(-1, 1, KEEP + WINDOW).astype("float32")
        for start in range(0, len(sound) - WINDOW + 1, HOP):
            watch.window(0, start, sound[start:start + WINDOW])
        for track in (watch.mixed, watch.dialogue):
            self.assertEqual((track.start, track.end), (len(sound) - KEEP, len(sound)))
        np.testing.assert_array_equal(watch.mixed.data, sound[-KEEP:])
        np.testing.assert_allclose(watch.dialogue.data, sound[-KEEP:] * .75, atol=1e-6)

        watch.begin(1, 90 * RATE)
        for track in (watch.mixed, watch.dialogue):
            self.assertEqual((track.start, track.end, track.data.size), (90 * RATE, 90 * RATE, 0))

    def test_silence_needs_no_model(self):
        watch = make(split=lambda pcm: self.fail("separated silence"))
        self.assertFalse(watch.window(0, 0, np.zeros(WINDOW, "float32")).any())

    def test_a_jump_during_separation_discards_the_answer(self):
        def split(pcm):
            watch.begin(1, 90 * RATE)
            return halves(pcm)
        watch = make(split=split)
        with self.assertRaises(Stale):
            watch.window(0, 0, np.ones(WINDOW, "float32"))
        self.assertEqual((watch.next, watch.dialogue.data.size, watch.mixed.data.size), (90 * RATE, 0, 0))
        with self.assertRaises(Stale):
            watch.begin(1, 0)

    def test_a_skipped_window_is_refused(self):
        watch = make()
        with self.assertRaises(Problem) as caught:
            watch.window(0, HOP, np.ones(WINDOW, "float32"))
        self.assertEqual(caught.exception.status, 409)

    def hear(self, watch):
        sound = np.repeat(np.array([.3, -.3, .3], "float32"), 2 * RATE)
        watch.window(0, 0, sound)

    def test_a_direct_watch_uses_the_same_pitch_picker_as_the_server(self):
        watch = make()
        watch.speech.backend("en").voices = {n: (n, "US", n) for n in ("Samantha", "Karen", "Daniel")}
        watch.people.groups["Jo"] = {"line": (None, 130, 1)}
        [line] = watch.captions(0, [cue("next", 10, 12, name="Jo")])
        self.assertEqual(line["voice"], "Daniel")

    def test_speakers_return_and_keep_different_voices(self):
        watch = make(source="ja")
        self.hear(watch)
        lines = watch.captions(0, [cue("1", 0, 2), cue("2", 2, 4), cue("3", 4, 6)])
        self.assertEqual([r["who"] for r in lines], ["voice-1", "voice-2", "voice-1"])
        self.assertEqual([r["voice"] for r in lines], ["b", "c", "b"])
        self.assertEqual(lines[0]["text"], "ja>en Hello")
        self.assertNotIn("heard", lines[0])

    def test_captions_can_name_the_speaker(self):
        watch = make()
        self.hear(watch)
        lines = watch.captions(0, [cue("1", 0, 2, raw="MIRA: Hello"), cue("2", 2, 4, name="Jo"), cue("3", 40, 42, name="Mira")])
        self.assertEqual([r["who"] for r in lines], ["MIRA", "Jo", "Mira"])

    def test_directions_survive_translation_without_becoming_names_or_dialogue(self):
        watch = make(source="ja")
        self.hear(watch)
        lines = watch.captions(0, [
            cue("1", 0, 2, "待って！", raw="（小声）待って！"),
            cue("2", 2, 4, "はい。", raw="【皮肉】", name="Jo"),
            cue("3", 4, 6, "うん。", raw="[Mira] うん。"),
            cue("4", 40, 41, "ここ。", raw="[Shouting] ここ。"),
        ])
        self.assertEqual([r["mood"] for r in lines], ["whisper", "sarcastic", "neutral", "shouting"])
        self.assertEqual([r["who"] for r in lines], ["voice-1", "Jo", "Mira", None])
        watch.clip(0, "1")
        said = watch.speech.backend("en").spoken[-1]
        self.assertEqual((said["text"], said["mood"]), ("ja>en 待って！", "whisper"))

    def test_a_correction_moves_the_line_and_teaches_the_rest(self):
        watch = make()
        self.hear(watch)
        watch.captions(0, [cue("1", 0, 2), cue("2", 2, 4)])
        watch.correct(0, "2", "Mina")
        self.assertIn(b'"b"', watch.clip(0, "1"))
        self.assertIn(b'"d"', watch.clip(0, "2"))
        self.assertEqual(watch.lines["2"]["who"], "Mina")
        again = watch.captions(0, [cue("4", 2.5, 3.5)])
        self.assertEqual(again[0]["who"], "Mina")

    def test_a_correction_survives_a_jump_that_moves_the_line(self):
        watch = make()
        self.hear(watch)
        watch.captions(0, [cue("1", 0, 2), cue("2", 2, 4)])
        watch.correct(0, "2", "Mina")
        watch.begin(1, 0)
        watch.window(1, 0, np.repeat(np.array([.3, -.3, .3], "float32"), 2 * RATE))
        lines = watch.captions(1, [cue("a", .1, 1.9), cue("b", 2.15, 3.9), cue("c", 4.1, 6)])
        self.assertEqual([r["who"] for r in lines], ["voice-1", "Mina", "voice-1"])

    def test_clips_are_reused_and_stop_after_a_jump(self):
        watch = make()
        self.hear(watch)
        watch.captions(0, [cue("1", 0, 2)])
        self.assertEqual(watch.clip(0, "1"), watch.clip(0, "1"))
        self.assertEqual((watch.speech.made, watch.speech.reused), (1, 1))
        watch.begin(1, 0)
        for generation in (0, 1):
            with self.assertRaises(Stale):
                watch.clip(generation, "1")

    def test_translation_replay_only_reuses_matching_words_and_languages(self):
        calls = []

        def translate(texts, source, target):
            calls.append((source, target, texts))
            return [source + ">" + target + " " + t for t in texts]

        watch = make(source="ja", target="hi", translator=translate)
        watch.captions(0, [cue("a", 0, 2, "Oh"), cue("b", 2, 4, "Hi")])
        watch.begin(1, 0)
        rows = watch.captions(1, [cue("c", 0, 1, "Hi", name="Mina"), cue("a", 2, 3, "Oh!"),
                                  cue("d", 3, 4, "Hi", name="Ren")])
        self.assertEqual([r["text"] for r in rows], ["ja>hi Hi", "ja>hi Oh!", "ja>hi Hi"])
        self.assertEqual([rows[i]["who"] for i in (0, 2)], ["Mina", "Ren"])
        watch.captions(1, [cue("e", 4, 5, "Hi")], source="ko")
        self.assertEqual(calls, [("ja", "hi", ["Oh", "Hi"]), ("ja", "hi", ["Oh!"]), ("ko", "hi", ["Hi"])])
        watch.close()
        self.assertFalse(watch.translations)
        make(source="ja", target="hi", translator=translate).captions(0, [cue("a", 0, 1, "Hi")])
        self.assertEqual(calls[-1], ("ja", "hi", ["Hi"]))

    def test_translation_from_before_a_jump_cannot_fill_the_cache(self):
        def late(texts, *_):
            watch.begin(1, 0)
            return ["old"]

        watch = make(source="ko", translator=late)
        with self.assertRaises(Stale):
            watch.captions(0, [cue("a", 0, 1)])
        self.assertFalse(watch.lines)
        self.assertFalse(watch.translations)

    def test_translation_cache_is_bounded_and_refreshes_hits(self):
        from watch import TRANSLATION_LIMIT
        watch = make(source="ja")
        for i in range(TRANSLATION_LIMIT):
            watch.captions(0, [cue(str(i), 0, 1, str(i))])
        watch.captions(0, [cue("hit", 0, 1, "0"), cue("new", 1, 2, "new")])
        self.assertEqual(len(watch.translations), TRANSLATION_LIMIT)
        self.assertIn(("ja", "en", "0"), watch.translations)
        self.assertNotIn(("ja", "en", "1"), watch.translations)

    def test_incomplete_batch_never_saves_a_partial_answer(self):
        for invalid in (None, ["one"], ["one", "   "], ["one", None]):
            with self.subTest(invalid=invalid):
                watch = make(source="ko", translator=lambda *_: invalid)
                with self.assertRaises(Problem):
                    watch.captions(0, [cue("1", 0, 2, "a"), cue("2", 2, 3, "b")])
                self.assertFalse(watch.translations or watch.lines)

    def test_a_missing_translation_never_goes_elsewhere(self):
        from languages import TranslationError
        def broken(*_):
            raise TranslationError("Install offline translation languages.")
        watch = make(source="ko", translator=broken)
        self.hear(watch)
        with self.assertRaises(Problem) as caught:
            watch.captions(0, [cue("1", 0, 2)])
        self.assertEqual(caught.exception.status, 503)
        self.assertFalse(watch.lines)

    def test_closing_forgets_everything(self):
        watch = make()
        self.hear(watch)
        watch.captions(0, [cue("1", 0, 2)])
        watch.clip(0, "1")
        watch.close()
        self.assertEqual((watch.dialogue.data.size, watch.mixed.data.size), (0, 0))
        self.assertFalse(watch.lines or watch.people.groups or watch.speech.saved)
        with self.assertRaises(Stale):
            watch.window(0, HOP, np.ones(WINDOW, "float32"))


class ConcurrentSpeechTest(unittest.TestCase):
    def setUp(self):
        self.speech = Speech(FakeSystem())
        self.voice = self.speech.backend("en")
        self.started, self.resume = threading.Event(), threading.Event()
        original = self.voice.speak
        def blocked(body, gone):
            self.started.set()
            if not self.resume.wait(3):
                raise TimeoutError
            return original(body, gone)
        self.voice.speak = blocked

    def test_late_speech_cannot_refill_a_cleared_session(self):
        with ThreadPoolExecutor(1) as pool:
            audio = pool.submit(self.speech.say, "en", "Hello.", "a")
            self.assertTrue(self.started.wait(2))
            self.speech.clear()
            self.resume.set()
            audio.result()
        self.assertEqual(self.speech.size, 0)
        self.assertFalse(self.speech.saved)

    def test_simultaneous_requests_share_the_render(self):
        with ThreadPoolExecutor(3) as pool:
            first = pool.submit(self.speech.say, "en", "Hello.", "a")
            self.assertTrue(self.started.wait(2))
            second = pool.submit(self.speech.say, "en", "Hello.", "a")
            other = pool.submit(self.speech.say, "en", "Hello.", "b")
            self.resume.set()
            self.assertEqual(first.result(), second.result())
            self.assertNotEqual(first.result(), other.result())
        self.assertEqual(len(self.voice.spoken), 2)
        self.assertEqual(self.speech.reused, 1)


class CastTest(unittest.TestCase):
    def test_all_installed_voices_are_available_to_known_people(self):
        cast = Cast()
        cast.join("Jo")
        cast.join("Mina")
        self.assertEqual([cast.voice(w, "en", {"a": 0, "b": 0}) for w in cast.people], ["b", "a"])

    def test_identity_survives_a_language_with_one_voice(self):
        cast = Cast()
        for who in ("Mina", "Jo"):
            cast.join(who)
        self.assertEqual([cast.voice(w, "hi", {"only": 0}) for w in ("Mina", "Jo")], ["only", "only"])
        self.assertEqual([cast.voice(w, "en", {"a": 0, "b": 0, "c": 0}) for w in ("Mina", "Jo", None)], ["b", "c", "a"])
        cast.choose("Jo", "en", "a", {"a": 0})
        self.assertEqual(cast.voice("Jo", "en", {"a": 0, "b": 0}), "a")
        with self.assertRaises(Problem):
            cast.choose("Jo", "en", "z", {"a": 0})


    def test_missing_pitch_respects_another_speakers_manual_choice(self):
        voices = {n: (n, "US", n) for n in ("Samantha", "Karen", "Daniel")}
        cast = Cast(lambda _: None)
        cast.join("Mina")
        self.assertEqual(cast.voice("Mina", "en", voices), "Karen")
        cast.choose("Mina", "en", "Daniel", voices)
        cast.join("Jo")
        self.assertEqual(cast.voice("Jo", "en", voices), "Karen")
        self.assertEqual(cast.voice("Mina", "en", voices), "Daniel")
        self.assertEqual(cast.voice(None, "en", voices), "Samantha")

    def test_people_get_an_unused_voice_near_their_own_and_keep_it(self):
        voices = {n: (n, "US", n) for n in ("Samantha", "Karen", "Daniel", "Rishi", "Fred")}
        heard = {"deep": 105, "man": 130, "woman": 200}
        cast = Cast(heard.get)
        for who in ("woman", "man", "deep", "unknown"):
            cast.join(who)
        given = [cast.voice(w, "en", voices) for w in cast.people]
        self.assertEqual(given, ["Karen", "Daniel", "Rishi", "Fred"])
        heard["man"] = 300
        self.assertEqual([cast.voice(w, "en", voices) for w in cast.people], given)
        self.assertEqual(cast.voice(None, "en", voices), "Samantha")
        cast.choose("man", "en", "Fred", voices)
        self.assertEqual(cast.voice("man", "en", voices), "Fred")
        # A voice nobody has measured puts everybody back in the usual order.
        self.assertEqual(cast.voice("man", "hi", {"x": ("New", "IN", "New"), "y": ("Lekha", "IN", "Lekha")}), "x")


class Models:
    ears = None
    def __init__(self):
        self.ready, self.error, self.split, self.people = threading.Event(), "", halves, people
        self.ready.set()


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.models = Models()
        self.studio = Studio(self.models, Speech(FakeSystem()), token="secret", clock=lambda: self.now)
        self.server = Server(0, self.studio)
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": .02}, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def ask(self, path, body=None, headers=None, method=None):
        link = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        data = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
        link.request(method or ("GET" if body is None else "POST"), path, data, {"X-Studio-Token": "secret", **(headers or {})})
        reply = link.getresponse()
        raw = reply.read()
        link.close()
        return reply.status, json.loads(raw) if reply.headers["Content-Type"].startswith("application/json") else raw

    def open(self, **more):
        return self.ask("/api/open", {"target": "en", **more})

    def test_only_its_own_page_with_the_link_gets_in(self):
        self.assertEqual(self.ask("/api/status")[0], 200)
        for headers in ({"X-Studio-Token": "nope"}, {"Host": "evil.test"}, {"Origin": "https://evil.test"}):
            self.assertEqual(self.ask("/api/status", headers=headers)[0], 403)
            self.assertEqual(self.ask("/api/open", {"target": "en"}, headers=headers)[0], 403)
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        self.assertEqual(self.ask("/", headers={"Host": "evil.test"})[0], 403)

    def test_serves_the_page_and_nothing_else(self):
        status, page = self.ask("/")
        self.assertIn(b"Mimicast Studio", page)
        for path in ("/lib/audio.js", "/lib/captions.js", "/watch.js", "/capture.js"):
            self.assertEqual(self.ask(path)[0], 200, path)
        for path in ("/../studio.py", "/studio.py", "/lib/helper.js", "/api/nothing"):
            self.assertEqual(self.ask(path)[0], 404, path)

    def test_a_watch_from_start_to_finish(self):
        status, opened = self.open()
        self.assertEqual((status, opened["voices"]["a"]), (200, "a (XX)"))
        session = opened["session"]
        sound = np.repeat(np.array([.3, -.3], "float32"), 3 * RATE)
        status, stems = self.ask(f"/api/window?session={session}&generation=0&start=0", sound.tobytes())
        self.assertEqual((status, len(stems)), (200, 2 * HOP * 4))
        status, reply = self.ask("/api/captions", {"session": session, "generation": 0, "cues": [cue("1", 0, 3), cue("2", 3, 6)]})
        self.assertEqual([p["who"] for p in reply["people"]], ["voice-1", "voice-2"])
        self.assertTrue(self.ask("/api/clip", {"session": session, "generation": 0, "id": "1"})[1].startswith(b"RIFF"))
        status, view = self.ask("/api/cast", {"session": session, "generation": 0, "who": "voice-1", "voice": "c"})
        self.assertEqual(view["people"][0], {"who": "voice-1", "voice": "c"})
        self.assertEqual(self.ask("/api/jump", {"session": session, "generation": 1, "start": 88200})[0], 200)
        self.assertEqual(self.ask("/api/clip", {"session": session, "generation": 0, "id": "1"})[0], 410)
        self.assertEqual(self.ask("/api/stop", {"session": session})[0], 200)
        self.assertEqual(self.ask("/api/ping", {"session": session})[0], 410)
        self.assertIsNone(self.studio.watch)

    def test_one_watch_at_a_time_and_a_lost_page_is_cleared(self):
        self.open()
        watch = self.studio.watch
        self.assertEqual(self.open()[0], 409)
        self.now = 1000
        self.ask("/api/status")
        for _ in range(100):
            if watch.closed:
                break
            threading.Event().wait(.02)
        self.assertTrue(watch.closed)
        self.assertEqual(self.open()[0], 200)

    def test_bad_input_is_refused(self):
        session = self.open()[1]["session"]
        window = f"/api/window?session={session}&generation=0&start=0"
        self.assertEqual(self.ask(window, b"1234")[0], 400)
        self.assertEqual(self.ask(window, np.full(WINDOW, np.nan, "float32").tobytes())[0], 400)
        self.assertEqual(self.ask(window, b"", {"Content-Length": str(WINDOW * 4 + 4)})[0], 413)
        for cues in ([], [cue("1", 3, 2)], [cue("1", 0, 1), cue("1", 1, 2)], [cue("1", 0, 1, text="x" * 1001)], "no"):
            self.assertEqual(self.ask("/api/captions", {"session": session, "generation": 0, "cues": cues})[0], 400)
        self.assertEqual(self.ask("/api/open", {"target": "xx", "replace": True})[0], 400)
        self.assertEqual(self.ask("/api/open", b"[]")[0], 400)

    def test_missing_models_are_explained(self):
        self.models.error = "Set it up."
        self.assertEqual(self.open(), (503, {"error": "Set it up."}))
        self.assertFalse(self.ask("/api/status")[1]["ready"])


if __name__ == "__main__":
    unittest.main()
