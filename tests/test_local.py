import io
import json
import subprocess
import sys
import tempfile
import threading
import unittest
import wave
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "helper")]
import fake_sarvam
import helper
import speech
from local_cast import LocalCasts, label
from timings import Timings

VOICES = b"""Bad News     en_US    # test
Daniel (English (UK)) en_GB   # test
Daniel (English (UK)) en_GB   # duplicate
Karen       en_AU # test
Samantha (English (US))   en_US  # test
Paul        fr_FR # test"""


def installed(voices=VOICES):
    with patch.object(sys, "platform", "darwin"), patch("subprocess.run") as run:
        run.return_value.stdout = voices
        return speech.MacSpeech()


class WindowsTests(unittest.TestCase):
    def test_voice_listing_and_plain_text_render_contract(self):
        listing = [{"name":"Voice A", "culture":"en-US"}, {"name":"Voice B", "culture":"hi-IN"}]
        with patch.object(sys, "platform", "win32"), patch("speech.subprocess.run") as run:
            run.return_value.stdout = json.dumps(listing).encode()
            local = speech.local_speech()
        self.assertIsInstance(local, speech.WindowsSpeech)
        hindi = local.select("hi")
        body = hindi.request("नमस्ते! $(example)", "", "excited")
        self.assertEqual(body["language_code"], "hi-IN")
        self.assertNotIn(body["speaker"], local.voices)
        def synthesize(args, stdin, gone):
            self.assertNotIn("example", " ".join(args))
            line = json.loads(stdin)
            self.assertEqual(line["text"], body["text"])
            self.assertEqual(line["name"], "Voice B")
            self.assertGreater(line["rate"], 0)
            self.output = Path(line["output"])
            self.output.write_bytes(fake_sarvam.tone(.1, speech.RATE))
        with patch("speech.render", side_effect=synthesize):
            speech.check_wav(hindi.speak(body))
        self.assertFalse(self.output.exists())

    def test_missing_windows_voices_are_reported(self):
        with patch("speech.subprocess.run", side_effect=OSError):
            self.assertIn("Windows", speech.WindowsSpeech().error)


class SpeechTest(unittest.TestCase):
    def test_discovery_is_stable_and_filters_effects_duplicates_and_languages(self):
        backend = installed()
        choices = backend.status("")["local_voices"]
        self.assertEqual([v["name"] for v in choices], ["Samantha (US)", "Karen (AU)", "Daniel (GB)"])
        self.assertEqual(backend.require(""), choices[0]["id"])
        self.assertEqual(backend.require(choices[1]["id"]), choices[1]["id"])
        self.assertFalse(backend.status("vanished")["local_available"])
        with self.assertRaises(speech.SpeechError):
            backend.request("Test.", "vanished")

    def test_unavailable(self):
        self.assertIn("Install", installed(b"").error)
        with patch.object(sys, "platform", "linux"), patch("subprocess.run") as run:
            self.assertIn("macOS", speech.MacSpeech().error)
            run.assert_not_called()
        with patch.object(sys, "platform", "darwin"), patch("subprocess.run", side_effect=OSError):
            self.assertIn("restart", speech.MacSpeech().error)

    def test_plain_stdin_private_temp_and_timeout(self):
        backend = installed()
        body = backend.request("-o surprise [[rate 99]] Friend!", "")
        audio = fake_sarvam.tone(.1, speech.RATE)
        def render(args, text, gone):
            self.assertNotIn("surprise", " ".join(args))
            self.assertEqual(text.strip(), b"-o surprise   Friend!")
            self.assertIn("Samantha (English (US))", args)
            self.output = Path(args[args.index("-o") + 1])
            self.output.write_bytes(audio)
        with patch("speech.render", side_effect=render):
            self.assertEqual(backend.speak(body), audio)
        self.assertFalse(self.output.exists())
        with patch("speech.render", side_effect=subprocess.TimeoutExpired("say", 30)):
            with self.assertRaisesRegex(speech.SpeechError, "Local speech failed"):
                backend.speak(body)
        with self.assertRaises(speech.SpeechError):
            backend.request("[[rate 99]]", "")

    def test_rejects_invalid_silent_and_incomplete_audio(self):
        quiet = io.BytesIO()
        with wave.open(quiet, "wb") as wav:
            wav.setparams((1, 2, speech.RATE, 0, "NONE", ""))
            wav.writeframes(bytes(2400))
        for audio in (b"", b"RIFF", fake_sarvam.tone(.1, 8000), quiet.getvalue(),
                      fake_sarvam.tone(.1, speech.RATE)[:-10]):
            with self.assertRaises(speech.SpeechError):
                speech.check_wav(audio)


def script(*lines, original=()):
    def cues(texts):
        return [{"index": i, "start": i * 2, "end": i * 2 + 2, "text": line}
                for i, line in enumerate(texts)]
    return {"video": "episode", "title": "Test", "lines": cues(lines), "original": cues(original)}


class CastTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.casts = LocalCasts(self.folder, installed(), lambda: {"local_voice": ""})
        self.trace = Timings().begin({"session_id": "a"}, "cast")

    def test_turns_survive_reload_and_default_changes_but_apply_all_clears(self):
        body = script("ANN: Yes. BOB: Yes.", "Again.")
        body["parts"] = {"0": [{"name": "ANN", "text": "Yes."}, {"name": "BOB", "text": "Yes."}]}
        view = self.casts.begin(body, self.trace)
        first, last = view["turn_keys"]["0"]
        self.assertEqual(view["turn_labels"]["0"], {first: "1", last: "2"})
        self.assertNotEqual(self.casts.part("episode", "1"), self.casts.part("episode", "2"))
        edit = {"video": "episode", "cast_id": view["cast_id"], "who": "0"}
        one = self.casts.edit({**edit, "turn": {"line": 0, "key": last}})
        self.assertEqual(one["lines"], view["lines"])
        self.assertEqual(one["turns"], {"0": {last: "0"}})
        default = self.casts.edit({**edit, "line": 0, "who": "2"})
        self.assertEqual(default["turns"], one["turns"])
        self.assertFalse(default["turn_labels"].get("0"))
        fresh = LocalCasts(self.folder, installed(), lambda: {"local_voice": ""})
        self.assertEqual(fresh.begin(body, self.trace), default)
        fresh.begin(script("Other."), self.trace)
        self.assertEqual(fresh.begin(body, self.trace), default)
        cleared = fresh.edit({**edit, "who": "1", "turn": {"line": 0, "all": True}})
        self.assertFalse(cleared["turns"])
        self.assertFalse(cleared["turn_labels"].get("0"))
        self.assertEqual(fresh.begin(body, self.trace), cleared)

    def test_repeated_parts_and_legacy_corrections_are_not_remapped(self):
        body = script("Yes. Yes.", "ANN: No.")
        self.casts.begin(body, self.trace)
        self.casts.edit({"video": "episode", "line": 0, "who": "1"})
        body["parts"] = {"0": [{"name": "ANN", "text": "Yes."}, {"name": "BOB", "text": "Yes."}]}
        current = self.casts.begin(body, self.trace)
        self.assertEqual(current["lines"]["0"][0], "1")
        self.assertFalse(current["turn_labels"].get("0"))
        key = current["turn_keys"]["0"][0]
        edit = {"video": "episode", "who": "0", "turn": {"line": 0, "key": key}}
        self.casts.edit(edit)
        body["parts"]["0"].reverse()
        other = self.casts.begin(body, self.trace)
        self.assertNotIn(key, other["turn_keys"]["0"])
        self.assertFalse(other["turns"])
        with self.assertRaises(speech.SpeechError):
            self.casts.edit(edit)
        self.assertEqual(self.casts.view("episode"), other)

    def test_labels_in_either_language_and_ambiguous_overlap(self):
        body = script(">> SUE: Hey!", "[Joe] Hi.", "[Sue] Bye.", "Huh?", "Again?", "Look.",
                      original=["", "", "", "（アキ）何？", "（アキ）何？", "（サキ）ほら"])
        body["original"].append({**body["original"][-1], "text": "（アキ）ほら"})
        view = self.casts.begin(body, self.trace)
        self.assertEqual([p["name"] for p in view["characters"][:4]], ["Unlabelled", "SUE", "Joe", "アキ"])
        self.assertEqual([p[0] for p in view["lines"].values()], ["1", "2", "1", "3", "3", "0"])
        self.assertNotEqual(self.casts.part("episode", "1"), self.casts.part("episode", "2"))
        for text in ("[door opens] Hello.", "[MUSIC]", "12:30", ">> Hello", "Nothing here."):
            self.assertEqual(label(text), "")

    def test_single_webvtt_voices_are_labels_even_without_a_second_turn(self):
        body = script("<v Mira>Hello.</v>", "<v.soft Tomas>Wait!", "<v MIRA>Go</v> <v Mira>now.</v>",
                      "Yes.", "Who?", original=["", "", "", "<v Tomas>はい", ""])
        cast = self.casts.begin(body, self.trace)
        self.assertEqual([p["name"] for p in cast["characters"] if p["lines"]],
                         ["Unlabelled", "Mira", "Tomas"])
        self.assertEqual([v[0] for v in cast["lines"].values()], ["1", "2", "1", "2", "0"])
        self.assertEqual(label("<v アキ><i>こんにちは</i>"), "アキ")
        self.assertEqual(label("<v Min &amp; Jo>Ready?"), "Min & Jo")
        for text in ("<v Mira>Hi.</v> <v Tomas>Bye.", "Wait. <v Tomas>Bye.",
                     "<v Mira>Hi.</v> Unknown.", "<v Mira></v>", "<v Mira>[sighs]</v>",
                     "<v Music>Noise.", "<v >Why?", "<v Mira><v Tomas>Yes."):
            self.assertEqual(label(text), "", text)

    def test_only_refresh_unedited_casts_missing_the_voice_tag(self):
        body = script("<v Mira>Hello.", "TOMAS: Wait.")
        with patch("local_cast.label", return_value=""):
            self.casts.begin(body, self.trace)
            stale = self.casts.saved("episode")
        fresh = self.casts.begin(body, self.trace)
        self.assertEqual(fresh["lines"]["0"][0], "1")
        self.assertEqual(self.casts.begin(body, self.trace), fresh)
        self.casts.store(self.casts.path("episode"), stale)
        changed = self.casts.edit({"video": "episode", "who": "u1", "line": 0})
        self.assertEqual(self.casts.begin(body, self.trace), changed)

    def test_directions_leave_the_real_speaker_label_intact(self):
        self.assertEqual(label("[Whispering] <v Mira>Hi.</v>"), "Mira")
        self.assertEqual(label("（小声）（アキ）待って"), "アキ")
        self.assertEqual(label("[Shouting] [Mira] Now!"), "Mira")
        self.assertEqual(label("【皮肉】そうですね。"), "")
        self.assertEqual(label("[소리치며] 어디야?"), "")

    def test_sound_directions_do_not_create_people_or_hide_original_labels(self):
        body = script("Panting: Wait!", "[PANTING] Here.", ">> Gasping：Go!", "Ling: OK.",
                      original=["（アキ）待って", "", "", ""])
        view = self.casts.begin(body, self.trace)
        self.assertEqual([p["name"] for p in view["characters"] if p["lines"]], ["Unlabelled", "アキ", "Ling"])
        self.assertEqual([p[0] for p in view["lines"].values()], ["1", "0", "0", "2"])
        self.assertEqual(label("PANTING: Catch up."), "")
        self.assertEqual(label("[Panting]"), "")

    def test_only_refresh_an_untouched_cast_with_a_stale_sound_label(self):
        body = script("Panting: Wait!")
        with patch("local_cast.label", return_value="Panting"):
            self.casts.begin(body, self.trace)
            stale = self.casts.saved("episode")
        fresh = self.casts.begin(body, self.trace)
        self.assertEqual(fresh["lines"]["0"][0], "0")
        self.assertNotIn("Panting", [p["name"] for p in fresh["characters"]])
        self.casts.store(self.casts.path("episode"), stale)
        changed = self.casts.edit({"video": "episode", "who": "u1", "line": 0})
        self.assertEqual(self.casts.begin(body, self.trace), changed)
        self.assertEqual(changed["lines"]["0"][0], "u1")

    def test_manual_changes_survive_restart_but_not_a_different_script(self):
        body = script("One.", "Two.", "Three.")
        view = self.casts.begin(body, self.trace)
        spare = view["characters"][1]["id"]
        voice = view["voices"][2]["id"]
        self.casts.edit({"video": "episode", "who": spare, "voice": voice})
        fixed = self.casts.edit({"video": "episode", "who": spare, "line": 1})
        self.assertEqual(fixed["lines"]["1"][0], spare)
        self.assertEqual(fixed["characters"][1]["voice"], voice)
        self.assertEqual(fixed["characters"][2]["lines"], 0)
        again = LocalCasts(self.folder, installed(), lambda: {"local_voice": ""})
        self.assertEqual(again.begin({**body, "again": True}, self.trace), fixed)
        self.assertNotIn("Three.", again.path("episode").read_text())
        self.assertEqual(again.begin(script("One.", "Different."), self.trace)["lines"]["1"][0], "0")
        self.assertEqual(again.view("unseen"), {"state": "none"})

    def test_switching_tracks_keeps_independent_edits_across_restarts(self):
        full = script("JO: Leave.", "SUE: Now.", "JO: Yes.")
        transcript = script("Leave now.", "Yes.")
        cast = self.casts.begin(full, self.trace)
        self.casts.edit({"video": "episode", "who": "1", "voice": cast["voices"][2]["id"]})
        fixed = self.casts.edit({"video": "episode", "who": "1", "line": 1})
        other = self.casts.begin(transcript, self.trace)
        self.assertEqual(other["lines"]["1"][0], "0")
        self.assertEqual(other["characters"][0]["voice"], cast["voices"][0]["id"])
        corrected = self.casts.edit({"video": "episode", "who": "u1", "line": 1})
        again = LocalCasts(self.folder, installed(), lambda: {"local_voice": ""})
        self.assertEqual(again.begin(full, self.trace), fixed)
        self.assertEqual(again.begin(transcript, self.trace), corrected)
        self.assertEqual(again.view("episode"), corrected)
        latest = again.edit({"video": "episode", "who": "u1", "line": 0})
        self.assertEqual(again.begin(full, self.trace), fixed)
        self.assertEqual(again.begin(transcript, self.trace), latest)
        self.assertEqual(again.begin({**transcript, "video": "other"}, self.trace), other)
        for path in self.folder.rglob("*.json"):
            self.assertNotIn("Leave", path.read_text())

    def test_legacy_line_only_correction_survives_missing_original(self):
        full = script("Hello.", "Welcome.", original=["（アキ）はい", "（ユキ）こんにちは"])
        self.casts.begin(full, self.trace)
        # 0.3.0 persisted a reassignment directly in lines with no edit flag.
        old = self.casts.saved("episode")
        old = {key: old[key] for key in ("mark", "series", "names", "voices", "lines")}
        old["lines"]["1"][0] = "1"
        self.casts.store(self.casts.path("episode"), old)
        missing = self.casts.begin({**full, "original": []}, self.trace)
        self.assertEqual(missing["lines"]["1"][0], "0")
        self.assertEqual(self.casts.begin(full, self.trace)["lines"]["1"][0], "1")

    def test_unedited_variants_do_not_accumulate(self):
        for i in range(5):
            self.casts.begin(script(f"Line {i}."), self.trace)
        self.assertEqual(list(self.folder.rglob("*.json")), [self.casts.path("episode")])

    def test_failed_archive_leaves_the_active_corrections_intact(self):
        self.casts.begin(script("First.", "Second."), self.trace)
        fixed = self.casts.edit({"video": "episode", "who": "u1", "line": 0})
        with patch.object(self.casts, "store", side_effect=OSError("disk full")) as save:
            with self.assertRaises(OSError):
                self.casts.begin(script("New transcript."), self.trace)
        self.assertNotEqual(save.call_args[0][0], self.casts.path("episode"))
        self.assertEqual(self.casts.view("episode"), fixed)

    def test_invalid_corrections_do_not_mutate_the_cast(self):
        view = self.casts.begin(script("Hi."), self.trace)
        for change in ({"line": -1}, {"voice": "unknown"}, {"who": "nobody", "line": 0}):
            with self.assertRaises(speech.SpeechError):
                self.casts.edit({"video": "episode", "who": "0", **change})
        self.assertEqual(self.casts.view("episode"), view)


class ProviderTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        data = Path(temp.name)
        self.addCleanup(setattr, helper, "CONFIG", helper.CONFIG)
        helper.CONFIG = data / "config.json"
        self.local = installed()
        self.local.speak = Mock(return_value=fake_sarvam.tone(.1, speech.RATE))
        block = patch.object(helper, "call", side_effect=AssertionError("Unexpected cloud call"))
        self.cloud = block.start()
        self.addCleanup(block.stop)
        self.addCleanup(self.cloud.assert_not_called)
        self.server = helper.make_server(0, "", "paired", data, self.local)
        self.addCleanup(self.server.studio.clips.db.close)
        self.addCleanup(self.server.server_close)
        threading.Thread(target=self.server.serve_forever, args=(.01,), daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.line = {"provider": "local", "video": "episode", "text": "Some dialogue.", "line": 0}

    def ask(self, path, body=None, status=200, token="paired"):
        conn = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            conn.request("GET" if body is None else "POST", path,
                         None if body is None else json.dumps(body), {"X-Mimicast-Token": token})
            response = conn.getresponse()
            data = response.read()
            self.assertEqual(response.status, status, data[:120])
            if response.getheader("Content-Type") == "audio/wav":
                return data, response.getheader("X-Mimicast-Saved"), response.getheader("X-Mimicast-Trace")
            return json.loads(data)
        finally:
            conn.close()

    def test_language_change_reuses_identity_and_restores_voice_and_clip(self):
        self.assertIn("fr", self.ask("/status")["local_languages"])
        self.ask("/settings", {"local_language": "xx"}, 400)
        en = self.ask("/status")["local_voices"][1]["id"]
        body = dict(script("JANE: Hi.", "Again."), provider="local")
        view = self.ask("/cast", body)
        who = view["lines"]["0"][0]
        edit = dict(video="episode", provider="local", who=who)
        self.ask("/cast/edit", dict(edit, line=1))
        self.ask("/cast/edit", dict(edit, voice=en))
        line = dict(self.line, who=who)
        self.assertEqual(self.ask("/clip", line)[1], "0")
        fr = self.ask("/settings", {"local_language": "fr"})
        self.assertEqual(fr["language_code"], "fr")
        self.ask("/clip", line, 409)
        self.ask("/settings", {"local_voice": en}, 400)
        self.assertEqual(self.ask("/cast", body)["lines"]["1"][0], who)
        self.assertEqual(self.ask("/clip", dict(line, target="fr"))[1], "0")
        self.assertEqual(self.local.speak.call_args.args[0]["language_code"], "fr-FR")
        self.ask("/settings", {"local_language": "en"})
        self.assertEqual(self.ask("/clip", line)[1], "1")
        self.assertEqual(self.server.local_casts.part("episode", who)["speaker"], en)

    def test_translate_is_local_and_rejects_stale_or_invalid_requests(self):
        body = dict(source="ja", target="en", texts=["行くよ。"])
        with patch.object(helper.languages, "_batch", return_value=["Let's go."]) as batch:
            self.assertEqual(self.ask("/translate", body)["texts"], ["Let's go."])
            self.ask("/translate", dict(body, target="fr"), 409)
            self.ask("/translate", dict(body, texts=["a"] * 33), 400)
            self.ask("/translate", dict(body, texts=[None]), 422)
            self.ask("/settings", {"provider": "sarvam"})
            self.ask("/translate", body, 409)
            batch.assert_called_once()

    def test_turn_contract(self):
        self.assertTrue(self.ask("/status")["turn_edits"])
        body = dict(script("Yes. No."), provider="local", parts={"0": [
            {"name": "", "text": "Yes."}, {"name": "", "text": "No.", "start": 1}]})
        view = self.ask("/cast", body)
        key = view["turn_keys"]["0"][1]
        change = {"provider": "local", "video": "episode", "who": "u1"}
        turn = {"line": 0, "key": key}
        for bad in [{"turn": turn, "line": 0}, {"turn": turn, "voice": "x"}, {"line": 0, "part": 1},
                    {"turn": []}, {"turn": {"line": True, "key": key}}, {"turn": {**turn, "all": True}},
                    {"turn": {**turn, "key": "missing"}}, {"turn": turn, "cast_id": "stale"}]:
            self.ask("/cast/edit", {**change, **bad}, status=400)
        for bad in [[], {"6": body["parts"]["0"]}, {"0": [None, {}]}]:
            self.ask("/cast", {**body, "parts": bad}, status=400)
        self.assertEqual(self.ask("/cast?video=episode&provider=local"), view)
        fixed = self.ask("/cast/edit", {**change, "turn": turn})
        self.assertEqual(fixed["turns"]["0"][key], "u1")
        self.assertEqual(fixed["characters"][1]["lines"], 1)
        self.assertEqual(self.ask("/cast", body), fixed)

    def test_fresh_local_replay_edits_and_trace(self):
        self.ask("/clip", self.line, 401, token="wrong")
        status = self.ask("/status")
        self.assertEqual((status["provider"], status["key"], status["local_available"]), ("local", False, True))
        self.assertEqual((status["language_code"], status["local_error"]), ("en-US", ""))
        trace = {"session_id": "run", "cue_id": 0, "generation": 0, "revision": 0, "attempt": 0}
        cast = self.ask("/cast", {**script("JANE: Some dialogue.", "FRED: Some more."), "provider": "local"})
        self.assertEqual(self.ask("/cast?video=episode&provider=local"), cast)
        self.assertEqual((cast["rupees"], cast["voices"]), (0, status["local_voices"]))
        who = cast["lines"]["0"][0]
        body = {**self.line, "who": who, "trace": trace}
        audio, saved, stamp = self.ask("/clip", body)
        self.assertEqual((audio[:4], saved, json.loads(stamp)), (b"RIFF", "0", trace))
        self.assertEqual(self.ask("/clip", body)[1], "1")
        voice = cast["voices"][-1]["id"]
        self.ask("/cast/edit", {"video": "episode", "provider": "local", "who": who, "voice": voice})
        self.assertEqual(self.ask("/clip", body)[1], "0")
        self.assertEqual(self.local.speak.call_args[0][0]["speaker"], voice)
        self.assertEqual(self.local.speak.call_count, 2)
        events = json.dumps(self.ask("/trace"))
        for private in ("JANE", "episode", "Some dialogue.", voice, "paired"):
            self.assertNotIn(private, events)
        status = self.ask("/status")
        self.assertEqual((status["rupees_today"], status["chars"]), (0, 0))

    def test_legacy_key_never_implies_consent_and_settings_stay_separate(self):
        self.server.studio.key = "unused"
        helper.CONFIG.write_text(json.dumps({"speaker": "original", "language_code": "hi-IN"}))
        status = self.ask("/status")
        self.assertEqual((status["provider"], status["key"], status["sarvam_language_code"]), ("local", True, "hi-IN"))
        self.ask("/clip", self.line)
        for invalid in ({"local_voice": "unknown"}, {"provider": "other"}, {"provider": "local", "speaker": "test"},
                        {"provider": "sarvam", "local_voice": status["local_voice"]}):
            self.ask("/settings", invalid, 400)
        choice = status["local_voices"][1]["id"]
        self.ask("/settings", {"provider": "local", "local_voice": choice})
        self.assertEqual(self.ask("/clip", self.line)[1], "0")
        cloud = self.ask("/settings", {"provider": "sarvam"})
        self.assertEqual((cloud["speaker"], cloud["language_code"]), ("original", "hi-IN"))
        self.assertEqual(self.ask("/settings", {"provider": "local"})["local_voice"], choice)
        self.assertEqual(self.ask("/clip", self.line)[1], "1")

    def test_voice_and_clip_restored_after_an_alternate_transcript(self):
        body = {**script("JO: Some dialogue."), "provider": "local"}
        cast = self.ask("/cast", body)
        voice = cast["voices"][2]["id"]
        self.ask("/cast/edit", {"video": "episode", "provider": "local", "who": "1", "voice": voice})
        self.assertEqual(self.ask("/clip", {**self.line, "who": "1"})[1], "0")
        self.ask("/cast", {**script("Some dialogue."), "provider": "local"})
        self.assertEqual(self.ask("/clip", {**self.line, "who": "0"})[1], "0")
        restored = self.ask("/cast", body)
        self.assertEqual(restored["characters"][0]["voice"], voice)
        self.assertEqual(self.ask("/clip", {**self.line, "who": "1"})[1], "1")
        self.assertEqual(self.local.speak.call_count, 2)

    def test_stale_and_unspecified_requests_rejected_before_work(self):
        self.server.studio.key = "unused"
        for active, stale in (("local", "sarvam"), ("sarvam", "local")):
            self.ask("/settings", {"provider": active})
            for route in ("/clip", "/cast", "/cast/edit"):
                self.ask(route, {"provider": stale}, 409)
                self.ask(route, {}, 400)
                self.ask(route, {"provider": "other"}, 400)
            self.ask("/cast?video=episode&provider=" + stale, status=409)
            self.ask("/cast?video=episode", status=400)
        self.local.speak.assert_not_called()

    def test_no_voices_and_runtime_failure_never_fall_back(self):
        self.server.studio.key = "unused"
        self.local.speak.side_effect = speech.SpeechError(503, "Local failure")
        self.ask("/clip", self.line, 503)
        self.assertEqual(self.ask("/status")["made"], 0)
        self.local.speak.side_effect = None
        self.assertEqual(self.ask("/clip", self.line)[1], "0")
        self.local.voices = {}
        self.local.error = "Install an English voice."
        self.ask("/settings", {"provider": "sarvam"})
        unavailable = self.ask("/settings", {"provider": "local"})
        self.assertFalse(unavailable["local_available"])
        self.assertIn("Install", unavailable["local_error"])
        self.ask("/cast", {**script("Hi."), "provider": "local"}, 503)
        self.ask("/clip", self.line, 503)

    def test_local_render_is_shared_and_does_not_use_cloud_quota(self):
        self.server.studio.key = "unused"
        helper.CONFIG.write_text(json.dumps({"daily_character_limit": len(self.line["text"])}))
        with ThreadPoolExecutor(5) as pool:
            saved = list(pool.map(lambda i: self.ask("/clip", {**self.line, "line": i})[1], range(5)))
        self.assertEqual(saved.count("0"), 1)
        self.local.speak.assert_called_once()
        self.ask("/settings", {"provider": "sarvam"})
        with patch.object(helper, "speak", return_value=fake_sarvam.tone(.1, speech.RATE, 440)) as cloud:
            line = {**self.line, "provider": "sarvam"}
            self.assertEqual(self.ask("/clip", line)[1], "0")
            self.assertEqual(self.ask("/clip", line)[1], "1")
            self.ask("/clip", {**line, "text": "New line."}, 429)
            cloud.assert_called_once()
        self.assertEqual(self.server.studio.clips.chars_since(0), len(self.line["text"]))
        self.ask("/settings", {"provider": "local"})
        self.assertEqual(self.ask("/clip", self.line)[1], "1")

    def test_switch_discards_an_in_flight_reply(self):
        def change_provider(body, gone=None):
            self.ask("/settings", {"provider": "sarvam"})
            return fake_sarvam.tone(.1, speech.RATE)
        self.local.speak.side_effect = change_provider
        self.ask("/clip", self.line, 409)
