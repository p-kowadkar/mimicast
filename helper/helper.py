#!/usr/bin/env python3
"""Mimicast helper: cast captions and make speech locally or with opt-in Sarvam.

Python 3.9+, nothing to install. It holds the API key, so the browser never sees it.

  python3 helper/helper.py            # start it, then leave this window open
  python3 helper/helper.py --check    # test the selected voice (paid only in Sarvam mode)
  python3 helper/helper.py --token    # print the token the extension asks for

Settings live in helper/config.json, made on first run. Edits apply to the next line spoken.
"""
import argparse
import array
import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import select
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from weakref import WeakValueDictionary

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import casting  # noqa: E402
import delivery  # noqa: E402
import languages  # noqa: E402
import turns  # noqa: E402
from cast_store import CastFiles  # noqa: E402
from local_cast import LocalCasts  # noqa: E402
from speech import Cancelled, SpeechError, SystemSpeech, local_speech, selected_backend  # noqa: E402
from timings import Timings  # noqa: E402

VERSION = "0.6.0"
DATA = Path(os.environ.get("MIMICAST_DATA") or HERE / "data")
CONFIG = Path(os.environ.get("MIMICAST_CONFIG") or HERE / "config.json")
EXAMPLE = HERE / "config.example.json"
API = os.environ.get("MIMICAST_API_URL", "https://api.sarvam.ai")
PORT = 8765  # the extension looks here
MAX_BODY = 16_384
MAX_SCRIPT = 2_000_000
MAX_LINES = 3_000
MAX_TEXT = 1_000
# What the extension may change. The key and the token are not on this list.
CLOUD_SETTINGS = ("model", "speaker", "language_code")
PROVIDERS = ("local", "sarvam")
# Clips made at once. Mac voices share one engine: past three, each takes longer and no more get done.
AT_ONCE = {"local": 3, "sarvam": 4}


# ---- settings and secrets ----------------------------------------------------------------

def load_config():
    config = json.loads(EXAMPLE.read_text(encoding="utf-8"))
    if CONFIG.exists():
        try:
            config.update(json.loads(CONFIG.read_text(encoding="utf-8")))
        except ValueError as e:
            raise SpeechError(500, f"{CONFIG.name} isn't valid JSON: {e}") from None
    if config["provider"] not in PROVIDERS:
        raise SpeechError(500, f"Choose local or sarvam in {CONFIG.name}.")
    return config


def require_provider(provider, target=None):
    if provider not in PROVIDERS:
        raise SpeechError(400, "Specify local or sarvam. Update the extension and reload the page.")
    config = load_config()
    if provider != config["provider"]:
        raise SpeechError(409, "The speech provider changed. Stop and choose Dub this again.")
    if provider == "local" and target is not None and config.get("local_language", "en") != target:
        raise SpeechError(409, "The dub language changed. Restart the dub.")
    return config


def save_config(changes, local=None):
    config = load_config()
    provider = changes.get("provider", config["provider"])
    if provider not in PROVIDERS:
        raise SpeechError(400, "Choose local or sarvam.")
    editable = ("local_voice", "local_language") if provider == "local" else CLOUD_SETTINGS
    if provider == "local" and local is not None:
        old = config.get("local_language", "en")
        code = changes.get("local_language", old)
        if not isinstance(code, str) or code not in getattr(local, "languages", {}) and code != "en":
            raise SpeechError(400, "Choose a language with an installed voice.")
        if old != code:
            defaults = config.setdefault("local_defaults", {})
            defaults[old] = config["local_voice"]
            config["local_voice"] = defaults.get(code, "")
            config["local_language"] = code
        local = selected_backend(local, config)
    for name, value in changes.items():
        if name != "provider" and name not in editable:
            raise SpeechError(400, f"The extension can't change {name}.")
        if not isinstance(value, str) or not re.fullmatch(r"[\w:.\-]{1,80}", value):
            raise SpeechError(400, f"That {name} doesn't look right.")
        if name == "local_voice" and (local is None or value not in local.voices):
            raise SpeechError(400, "Choose an installed local voice.")
        config[name] = value
    part = CONFIG.with_suffix(".part")
    part.write_text(json.dumps(config, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    part.replace(CONFIG)
    return config


def load_key():
    """The environment wins, then helper/.env, then .env at the top of the repo."""
    key = os.environ.get("SARVAM_API_KEY", "").strip()
    for path in (HERE / ".env", HERE.parent / ".env"):
        if key or not path.exists():
            continue
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            match = re.match(r"\s*(?:export\s+)?SARVAM_API_KEY\s*=\s*(.*)", line)
            if match:
                key = match.group(1).strip().strip("'\"")
    return key


def load_token():
    path = DATA / "token"
    if not path.exists():
        DATA.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(secrets.token_urlsafe(24))
    return path.read_text().strip()


# ---- saved clips -------------------------------------------------------------------------

class Clips:
    """WAV files on disk, plus a SQLite index of what each one says and which line used it."""

    def __init__(self, folder, budget=512 * 1024 * 1024):
        self.budget = budget
        self.folder = folder / "clips"
        self.folder.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.db = sqlite3.connect(folder / "clips.sqlite", check_same_thread=False)
        self.db.execute("""CREATE TABLE IF NOT EXISTS clips (
            id TEXT PRIMARY KEY, text TEXT, model TEXT, speaker TEXT, language_code TEXT,
            chars INTEGER, bytes INTEGER, made_at REAL)""")
        self.db.execute("""CREATE TABLE IF NOT EXISTS uses (
            video TEXT, line INTEGER, clip TEXT, PRIMARY KEY (video, line, clip))""")
        self.db.execute("CREATE TABLE IF NOT EXISTS reading (at REAL, model TEXT, rupees REAL)")
        # Manage only newly created, reproducible Local speech. Paid and legacy files stay untouched.
        self.db.execute("CREATE TABLE IF NOT EXISTS local_cache (id TEXT PRIMARY KEY, used REAL, bytes INTEGER)")
        self.db.execute("CREATE INDEX IF NOT EXISTS oldest ON local_cache(used)")
        self.db.commit()

    def trim(self):
        total = self.db.execute("SELECT COALESCE(SUM(bytes),0) FROM local_cache").fetchone()[0]
        if total <= self.budget:
            return
        for clip, size in self.db.execute("SELECT id,bytes FROM local_cache ORDER BY used").fetchall():
            if not re.fullmatch(r"[0-9a-f]{32}", clip):
                continue
            try:
                (self.folder / f"{clip}.wav").unlink(missing_ok=True)
            except OSError:
                continue
            self.db.execute("DELETE FROM local_cache WHERE id=?", (clip,))
            self.db.execute("DELETE FROM clips WHERE id=? AND chars=0", (clip,))
            self.db.execute("DELETE FROM uses WHERE clip=?", (clip,))
            total -= size
            if total <= self.budget:
                break

    def spent_on_reading(self, when):
        with self.lock:
            return self.db.execute("SELECT COALESCE(SUM(rupees), 0) FROM reading WHERE at >= ?", (when,)).fetchone()[0]

    def note_reading(self, model, rupees):
        with self.lock, self.db:
            self.db.execute("INSERT INTO reading VALUES (?,?,?)", (time.time(), model, rupees))

    def read(self, clip):
        path = self.folder / f"{clip}.wav"
        with self.lock, self.db:
            try:
                audio = path.read_bytes()
            except FileNotFoundError:
                return None
            self.db.execute("UPDATE local_cache SET used=? WHERE id=?", (time.time(), clip))
            return audio

    def save(self, clip, body, audio, *, billable):
        part = self.folder / f"{clip}.part"
        if not billable and len(audio) > self.budget:
            return
        part.write_bytes(audio)
        with self.lock, self.db:
            part.replace(self.folder / f"{clip}.wav")
            if not billable:
                self.db.execute("INSERT OR REPLACE INTO local_cache VALUES (?,?,?)", (clip, time.time(), len(audio)))
                self.trim()
            self.db.execute("INSERT OR REPLACE INTO clips VALUES (?,?,?,?,?,?,?,?)", (
                clip, body["text"], body["model"], body["speaker"], body["language_code"],
                len(body["text"]) if billable else 0, len(audio), time.time()))

    def note_use(self, video, line, clip):
        with self.lock, self.db:
            self.db.execute("INSERT OR IGNORE INTO uses SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM clips WHERE id=?)",
                            (video, line, clip, clip))

    def chars_since(self, when):
        with self.lock:
            return self.db.execute("SELECT COALESCE(SUM(chars), 0) FROM clips WHERE made_at >= ?",
                                   (when,)).fetchone()[0]


# ---- Sarvam ------------------------------------------------------------------------------

def request_body(text, config, part=None, mood="neutral"):
    """`part` is who speaks: { speaker, pitch }. Without one, the voice in config.json reads the line."""
    part = part or {}
    text, settings = casting.perform(text, mood, config.get("moods") or {}, config.get("extra") or {}, part.get("pitch", 0.0))
    return {"text": text, "language_code": config["language_code"], "model": config["model"],
            "speaker": part.get("speaker") or config["speaker"],
            "speech_sample_rate": config["speech_sample_rate"], **settings}


def clip_id(body):
    return hashlib.sha256(json.dumps(body, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:32]


def explain(code, detail):
    try:
        detail = json.loads(detail)["error"]["message"]
    except (ValueError, KeyError, TypeError):
        pass
    detail = str(detail)[:400]
    hint = {401: "Sarvam didn't accept the key. ", 403: "Sarvam didn't accept the key. ",
            402: "The Sarvam account is out of credits. ",
            400: "Sarvam refused the request, often because the voice doesn't belong to the model. ",
            422: "Sarvam refused the model or a setting. It may not be switched on for this key. ",
            429: "Sarvam's rate limit was hit. "}.get(code, "")
    return f"{hint}(HTTP {code}) {detail}"


def call(path, body, key, gone=None):
    request = urllib.request.Request(API + path, json.dumps(body).encode(), {
        "api-subscription-key": key, "Content-Type": "application/json"})
    for attempt in range(3):
        # A cast job or a retry can outlive the session that started it.
        require_provider("sarvam")
        if gone and gone():
            raise Cancelled
        try:
            with urllib.request.urlopen(request, timeout=90) as reply:
                return json.load(reply)
        except urllib.error.HTTPError as e:
            with e:
                detail = e.read().decode(errors="replace")
            if e.code in (429, 500, 503) and attempt < 2:
                time.sleep(1.5 * 2 ** attempt)
                continue
            raise SpeechError(502, explain(e.code, detail)) from None
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            # Not retried here: the call may have gone through and been charged.
            reason = str(getattr(e, "reason", e))
            if "CERTIFICATE_VERIFY_FAILED" in reason:
                reason = ("Python can't check certificates. On a python.org install, run "
                          "'Install Certificates.command' from the Python folder in Applications.")
            raise SpeechError(502, f"Couldn't reach Sarvam. {reason}") from None
        except ValueError:
            raise SpeechError(502, "Sarvam's reply wasn't readable.") from None


def speak(body, key, gone=None):
    try:
        audio = base64.b64decode(call("/text-to-speech", body, key, gone)["audios"][0])
    except (ValueError, KeyError, IndexError, TypeError):
        raise SpeechError(502, "Sarvam's reply had no audio in it.") from None
    if audio[:4] != b"RIFF":
        raise SpeechError(502, "Sarvam's reply wasn't a WAV file.")
    return audio


def chat(prompt, max_tokens, config, key, model=None):
    """One question to the chat model. Returns its answer and what it cost in rupees."""
    model = model or config["chat_model"]
    body = {"model": model, "messages": [{"role": "user", "content": prompt}], "max_tokens": max_tokens, "temperature": 0.2}
    try:
        reply = call("/v2/chat/completions", {**body, **config["chat_extra"]}, key)
    except SpeechError as e:
        if "HTTP 400" not in str(e) and "HTTP 422" not in str(e):
            raise
        reply = call("/v2/chat/completions", body, key)  # not every model takes the extra settings
    try:
        answer = reply["choices"][0]["message"]["content"]
        if not answer or not isinstance(answer, str):
            raise TypeError
    except (KeyError, IndexError, TypeError):
        if model == "sarvam-105b":  # it can spend its whole allowance thinking; this version never thinks
            return chat(prompt, max_tokens, config, key, "sarvam-105b-conversations")
        raise SpeechError(502, f"{model} sent an empty answer.") from None
    usage = reply.get("usage") or {}
    price_in, price_out = config["chat_rupees_per_million"]
    rupees = ((usage.get("prompt_tokens") or 0) * price_in + (usage.get("completion_tokens") or 0) * price_out) / 1e6
    return answer, rupees


def duration_ms(audio):
    """Report the untrimmed duration when available. Diagnostics must never reject a clip."""
    try:
        with wave.open(io.BytesIO(audio), "rb") as clip:
            return round(1000 * clip.getnframes() / clip.getframerate(), 3)
    except (EOFError, wave.Error, ValueError, ZeroDivisionError):
        return None


def measure(audio):
    """The pitch of a WAV clip in hertz, or None."""
    with wave.open(io.BytesIO(audio)) as clip:
        if clip.getsampwidth() != 2 or clip.getnchannels() != 1:
            return None
        samples = array.array("h", clip.readframes(clip.getnframes()))
        if sys.byteorder == "big":
            samples.byteswap()
        return casting.pitch_of(samples, clip.getframerate())


class Studio:
    """Share concurrent renders while keeping local and Sarvam cache keys distinct."""

    def __init__(self, key, clips, local):
        self.key, self.clips = key, clips
        self.local = local
        self.guard = threading.Lock()
        self.busy = WeakValueDictionary()
        self.slots = {provider: threading.Semaphore(most) for provider, most in AT_ONCE.items()}
        self.pending = 0
        self.made = self.reused = self.chars = 0

    def reserve(self, chars, limit):
        """Counts characters before the call, so parallel lines can't slip past the limit."""
        midnight = time.mktime(time.localtime()[:3] + (0, 0, 0, 0, 0, -1))
        with self.guard:
            used = self.clips.chars_since(midnight) + self.pending
            if limit and used + chars > limit:
                raise SpeechError(429, f"Today's limit of {limit:,} characters is used up. "
                                       "Raise daily_character_limit in helper/config.json to go on.")
            self.pending += chars

    @staticmethod
    @contextmanager
    def turn(lock, gone):
        """Waits for a lock, but only as long as someone still wants the answer."""
        while not lock.acquire(timeout=0.1):
            if gone and gone():
                raise Cancelled
        try:
            if gone and gone():
                raise Cancelled
            yield
        finally:
            lock.release()

    def clip(self, text, video, line, part=None, mood="neutral", trace=None, *, provider, gone=None, room=None, target=None):
        """`gone` says whether the viewer has moved on. Speech that hasn't started then never does. A Sarvam
        call that's already out is charged either way, so it's finished and saved for the next time."""
        config = require_provider(provider, target)
        local = provider == "local"
        if local:
            voice = (part or {}).get("speaker") or config["local_voice"]
            if isinstance(self.local, SystemSpeech):
                body = selected_backend(self.local, config).request(text, voice, mood=mood, room=room)
            else:
                body = self.local.request(text, voice)
        else:
            body = request_body(text, config, part, mood)
        text = body["text"]
        name = clip_id(body)
        with self.guard:
            lock = self.busy.setdefault(name, threading.Lock())
        if trace:
            trace.mark("queued")
        with self.turn(lock, gone):
            require_provider(provider)
            if trace:
                trace.mark("acquired")
            audio = self.clips.read(name)
            saved = audio is not None
            if trace:
                trace.mark("cache", hit=saved)
            if not saved:
                if not local and not self.key:
                    raise SpeechError(503, "No Sarvam key. Put it in helper/.env, then restart the helper.")
                # Voice samples for casting have no viewer waiting, and a limit of their own.
                with self.turn(self.slots[provider], gone) if gone else nullcontext():
                    audio = self.make(name, body, config, trace, gone, local)
        with self.guard:
            self.reused += saved
            self.made += not saved
            self.chars += 0 if saved or local else len(text)
        require_provider(provider, target)
        self.clips.note_use(video, line, name)
        return audio, saved

    def make(self, name, body, config, trace, gone, local):
        chars = len(body["text"])
        if not local:
            self.reserve(chars, config["daily_character_limit"])
        try:
            if trace:
                trace.mark("synthesis_start")
            audio = selected_backend(self.local, config).speak(body, gone) if local else speak(body, self.key, gone)
            if trace:
                trace.mark("synthesis_end", generated_chars=chars)
            self.clips.save(name, body, audio, billable=not local)
            if trace:
                trace.mark("saved")
            return audio
        finally:
            if not local:
                with self.guard:
                    self.pending -= chars

    def status(self):
        config = load_config()
        lang = config.get("local_language", "en")
        try:
            status = selected_backend(self.local, config).status(config["local_voice"])
        except SpeechError as problem:
            status = dict(local_available=False, local_voice="", local_voices=[], local_error=str(problem))
        catalog = {code: [dict(id=k, name=f"{name} ({region})") for k, (name, region, _) in voices.items()]
                   for code, voices in getattr(self.local, "languages", {}).items()}
        midnight = time.mktime(time.localtime()[:3] + (0, 0, 0, 0, 0, -1))
        spoken = self.clips.chars_since(midnight) * config["rupees_per_1000_characters"] / 1000
        return {"app": "mimicast-helper", "version": VERSION, "turn_edits": True, "key": bool(self.key),
                "made": self.made, "reused": self.reused, "chars": self.chars,
                "rupees_today": round(spoken + self.clips.spent_on_reading(midnight), 2),
                "provider": config["provider"], "model": config["model"], "speaker": config["speaker"],
                "local_languages": catalog, "local_language": lang,
                "local_defaults": config.get("local_defaults", {}),
                "language_code": ("en-US" if lang == "en" else lang) if config["provider"] == "local" else config["language_code"],
                "sarvam_language_code": config["language_code"], **status}


class Casts(CastFiles):
    """Sarvam casts and the voices locked for each series."""

    def __init__(self, folder, studio):
        super().__init__(folder)
        self.series_file, self.pitches = folder / "series.json", folder / "voices.json"
        self.studio = studio
        self.jobs = {}  # video -> { state, step, error }

    # -- the job --

    def begin(self, body, trace):
        video, lines, original = body["video"], body["lines"], body["original"]
        config = load_config()
        mark = hashlib.sha256(json.dumps([[l["text"] for l in lines], config["language_code"]]).encode()).hexdigest()[:16]
        with self.lock:
            if self.jobs.get(video, {}).get("state") == "working":
                trace.mark("cancelled", joined=True)
                return self.view(video)
            old = self.saved(video)
            if not old or old["mark"] != mark or body.get("again"):
                old = None
            name = casting.roster_name(config["model"], config["language_code"])
            if old and all(name in c.get("voices", {}) for c in old["characters"]):
                if "parts" in body:
                    self.register(old, body["parts"])
                    self.store(self.path(video), old)
                self.jobs[video] = {"state": "done"}
                trace.mark("ready", hit=True)
                return self.view(video)
            self.jobs[video] = {"state": "working", "step": "Starting"}
        threading.Thread(target=self.run, args=(body, mark, config, old, trace), daemon=True).start()
        return self.view(video)

    @staticmethod
    def register(cast, parts):
        known = {p["name"].casefold(): p["id"] for p in cast["characters"]}
        turns.register(cast, parts, lambda name: known.get(name.casefold()) if name else None)

    def run(self, body, mark, config, cast, trace):
        video, spent = body["video"], []

        def step(text):
            trace.mark({"Reading the script": "roster_start",
                        "Working out who says what": "labels_start",
                        "Choosing the voices": "calibration_start"}.get(text, "cast_step"))
            print(f"  cast: {text}", flush=True)
            with self.lock:
                self.jobs[video] = {"state": "working", "step": text}

        def ask(prompt, max_tokens):
            answer, rupees = chat(prompt, max_tokens, config, self.studio.key)
            spent.append(rupees)
            self.studio.clips.note_reading(config["chat_model"], rupees)
            return answer

        try:
            if not self.studio.key:
                raise SpeechError(503, "No Sarvam key.")
            if not casting.roster_name(config["model"], config["language_code"]):
                raise SpeechError(400, "Casting needs English, or a Bulbul v3 model for other languages.")
            if not cast:
                channel, nameless = body["channel"], {c["name"] for c in casting.extras()}
                known = {name: [c["name"] for c in entry["characters"] if c["name"] not in nameless]
                         for name, entry in self.load(self.series_file, {}).get(channel, {}).items()}
                series, people, labels = casting.read_script(
                    ask, body["lines"], body["original"], body["title"], channel, known, step)
                cast = {"video": video, "mark": mark, "channel": channel, "series": series or body["title"],
                        "characters": people, "lines": {str(i): label for i, label in labels.items()},
                        "fixed": {}, "rupees": round(sum(spent), 3)}
            if "parts" in body:
                self.register(cast, body["parts"])
            step("Choosing the voices")
            self.listen(config)
            require_provider("sarvam")
            trace.mark("assignment_start")
            with self.lock:
                self.fill_voices(cast, config)
                self.jobs[video] = {"state": "done"}
                trace.mark("ready", hit=False, calls=len(spent))
            print(f"  cast: reading the script cost about Rs {sum(spent):.2f}", flush=True)
        except Exception as e:  # the dub goes on in one voice, so say why and stop
            trace.mark("failed")
            print(f"  cast failed: {type(e).__name__}", flush=True)
            with self.lock:
                self.jobs[video] = {"state": "failed", "error": str(e)[:300]}

    # -- voices --

    def voices(self, config):
        name = casting.roster_name(config["model"], config["language_code"])
        return casting.roster(name, self.load(self.pitches, {}).get(name, {}))

    def listen(self, config):
        """Has each voice say one line, once ever, and measures how deep it is."""
        name = casting.roster_name(config["model"], config["language_code"])
        everyone = self.load(self.pitches, {})
        heard = everyone.setdefault(name, {})
        ids = casting.V4_ENGLISH if name == "v4-en" else casting.V3[casting.MAN] + casting.V3[casting.WOMAN]
        # One clip per person is enough: styles of the same name share a voice.
        firsts = {}
        for voice in ids:
            firsts.setdefault(voice.partition("_en_")[0], []).append(voice)
        todo = [group for group in firsts.values() if not any(v in heard for v in group)]

        def one(group):
            try:
                body = {"speaker": group[0]}
                audio, _ = self.studio.clip(casting.SAMPLE, "voices", 0, body, provider="sarvam")
                return group, measure(audio)
            except (SpeechError, wave.Error, EOFError) as e:
                if isinstance(e, SpeechError) and e.status == 409:
                    raise
                print(f"  voice calibration failed: {type(e).__name__}", flush=True)
                return group, None

        with ThreadPoolExecutor(4) as pool:
            for group, hertz in pool.map(one, todo):
                if hertz:
                    heard.update({voice: hertz for voice in group})
        if todo:
            self.store(self.pitches, everyone)

    def fill_voices(self, cast, config):
        """Gives everyone without a voice for this model one, keeping what the series already has. Saves both files."""
        name = casting.roster_name(config["model"], config["language_code"])
        missing = [c for c in cast["characters"] if name not in c.get("voices", {})]
        shelf = self.load(self.series_file, {})
        entry = shelf.setdefault(cast["channel"], {}).setdefault(cast["series"], {"characters": []})
        if missing:
            kept = {c["name"]: c["voices"][name] for c in entry["characters"] if name in c.get("voices", {})}
            kept.update({c["name"]: c["voices"][name] for c in cast["characters"] if name in c.get("voices", {})})
            spoken = {}
            for who, _ in cast["lines"].values():
                spoken[who] = spoken.get(who, 0) + 1
            order = sorted(cast["characters"], key=lambda c: (not c["id"].isdigit(), -spoken.get(c["id"], 0)))
            chosen = casting.assign([c for c in order if spoken.get(c["id"])] + [c for c in order if not spoken.get(c["id"])],
                                    self.voices(config), kept)
            for who in missing:
                if who["id"] in chosen:
                    who.setdefault("voices", {})[name] = chosen[who["id"]]
        known = {c["name"]: c for c in entry["characters"]}
        for who in cast["characters"]:
            known.setdefault(who["name"], {"name": who["name"]}).setdefault("voices", {}).update(who.get("voices", {}))
        entry["characters"] = list(known.values())
        self.store(self.series_file, shelf)
        self.store(self.path(cast["video"]), cast)

    # -- what the extension sees --

    def view(self, video):
        with self.lock:
            job = self.jobs.get(video) or {"state": "none"}
            if job["state"] != "done":
                return job
            cast, config = self.saved(video), load_config()
            name = casting.roster_name(config["model"], config["language_code"])
            lines = {**cast["lines"], **{i: [who, cast["lines"].get(i, [who, "neutral"])[1]] for i, who in cast["fixed"].items()}}
            count = {}
            for who, mood in lines.values():
                if mood != casting.SOUND:
                    count[who] = count.get(who, 0) + 1
            turns.count_parts(cast, count, lines)
            people = [{"id": c["id"], "name": c["name"], "sex": c["sex"], "lines": count.get(c["id"], 0),
                       "voice": c.get("voices", {}).get(name, {}).get("speaker")} for c in cast["characters"]]
            people.sort(key=lambda p: (not p["id"].isdigit(), -p["lines"]))
            voices = [{"id": v["id"], "name": v["id"], "sex": v["sex"]} for v in self.voices(config)]
            return {"state": "done", "series": cast["series"], "characters": people, "lines": lines, "voices": voices,
                    "rupees": cast["rupees"], **turns.view(cast)}

    def edit(self, body):
        """Recast a voice or correct a whole line or one turn."""
        video, who = body.get("video"), body.get("who")
        with self.lock:
            cast = self.saved(video) if isinstance(video, str) else None
            person = next((c for c in cast["characters"] if c["id"] == who), None) if cast else None
            if not person:
                raise SpeechError(400, "I don't know that character.")
            line = turns.edit(cast, body)
            config = load_config()
            if "voice" in body:
                name = casting.roster_name(config["model"], config["language_code"])
                if body["voice"] not in {v["id"] for v in self.voices(config)}:
                    raise SpeechError(400, "I don't know that voice.")
                person.setdefault("voices", {})[name] = {"speaker": body["voice"], "pitch": 0}
            elif line is not None:
                cast["fixed"][line] = who
            self.jobs[video] = {"state": "done"}
            self.fill_voices(cast, config)
            return self.view(video)

    def part(self, video, who):
        """The voice settings for a character in a video, or None for the plain voice."""
        cast, config = self.saved(video), load_config()
        name = casting.roster_name(config["model"], config["language_code"])
        for person in cast["characters"] if cast else ():
            if person["id"] == who:
                return person.get("voices", {}).get(name)
        return None


def read_script_request(body):
    """Checks what the extension sent before any of it reaches a paid call."""
    def cues(name):
        value = body.get(name)
        if not isinstance(value, list) or len(value) > MAX_LINES:
            raise SpeechError(400, "The script wasn't readable.")
        try:
            return [{"index": int(c["index"]), "start": float(c["start"]), "end": float(c["end"]), "text": str(c["text"])[:400]}
                    for c in value]
        except (KeyError, TypeError, ValueError):
            raise SpeechError(400, "The script wasn't readable.") from None
    clean = {"video": str(body.get("video") or "")[:80], "title": str(body.get("title") or "")[:200],
             "channel": str(body.get("channel") or "")[:100], "lines": cues("lines"), "original": cues("original"),
             "again": body.get("again") is True}
    if not clean["video"] or not clean["lines"]:
        raise SpeechError(400, "There's no script to cast.")
    if "parts" in body:
        clean["parts"] = turns.validate(body["parts"], clean["lines"])
    return clean


# ---- the local server --------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "Mimicast"
    protocol_version = "HTTP/1.1"
    timeout = 60

    def log_message(self, *args):
        pass

    def handle(self):
        try:
            super().handle()
        except ConnectionError:
            pass  # called off between two requests

    def answer(self, status, body, kind="application/json", extra=()):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        origin = self.headers.get("Origin", "")
        if origin.startswith("chrome-extension://"):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Headers", "content-type, x-mimicast-token")
            self.send_header("Access-Control-Allow-Methods", "GET, POST")
            self.send_header("Access-Control-Expose-Headers", "x-mimicast-saved, x-mimicast-trace")
        if self.command == "POST" and self.trace and self.trace.fields:
            self.send_header("X-Mimicast-Trace", json.dumps(self.trace.fields, separators=(",", ":")))
        for name, value in extra:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def trusted(self):
        """Only this machine, only an extension or a terminal, and only with the token."""
        port = self.server.server_address[1]
        if self.headers.get("Host") not in (f"127.0.0.1:{port}", f"localhost:{port}"):
            raise SpeechError(403, "Wrong host.")
        origin = self.headers.get("Origin")
        if origin and not origin.startswith("chrome-extension://"):
            raise SpeechError(403, "Web pages can't use the helper.")
        given = self.headers.get("X-Mimicast-Token", "").encode()
        if not hmac.compare_digest(given, self.server.token.encode()):
            raise SpeechError(401, "The token doesn't match. Copy it again from the helper's window.")

    def read_json(self, most=MAX_BODY):
        try:
            size = int(self.headers.get("Content-Length") or 0)
            if not 0 < size <= most:
                raise ValueError
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError
            return body
        except ValueError:
            self.close_connection = True
            raise SpeechError(400, "The request wasn't readable.") from None

    def handle_call(self, work):
        self.trace = None
        try:
            self.trusted()
            work()
        except SpeechError as e:
            if self.trace:
                self.trace.mark("failed", status=e.status)
            if e.status not in (401, 403):
                print(f"  request failed: HTTP {e.status}", flush=True)
            self.close_connection = True
            self.answer(e.status, {"error": str(e)})
        except Cancelled:
            if self.trace:
                self.trace.mark("cancelled")
            self.close_connection = True
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception as e:  # keep serving; one bad line shouldn't end the dub
            if self.trace:
                self.trace.mark("failed", status=500)
            print(f"  unexpected: {type(e).__name__}", flush=True)
            self.close_connection = True
            self.answer(500, {"error": f"The helper hit an unexpected {type(e).__name__}."})

    def hung_up(self):
        """Whether the other side closed the connection. The extension does that to a request it no longer needs."""
        try:
            ready, _, _ = select.select([self.connection], [], [], 0)
            return bool(ready) and not self.connection.recv(1, socket.MSG_PEEK)
        except (OSError, ValueError):
            return True

    def do_OPTIONS(self):
        self.answer(204, b"")

    def casts_for(self, provider):
        require_provider(provider)
        return self.server.local_casts if provider == "local" else self.server.casts

    def do_GET(self):
        def work():
            path, _, query = self.path.partition("?")
            if path == "/status":
                self.answer(200, self.server.studio.status())
            elif path == "/trace":
                session = urllib.parse.parse_qs(query).get("session_id", [None])[0]
                self.answer(200, {"events": self.server.timings.snapshot(session)})
            elif path == "/cast":
                params = urllib.parse.parse_qs(query)
                casts = self.casts_for(params.get("provider", [None])[0])
                self.answer(200, casts.view(params.get("video", [""])[0]))
            else:
                raise SpeechError(404, "No such page.")
        self.handle_call(work)

    def do_POST(self):
        def work():
            body = self.read_json(MAX_SCRIPT if self.path == "/cast" else 150000 if self.path == "/translate" else MAX_BODY)
            if self.path == "/translate":
                config = require_provider("local")
                if body.get("target") != config.get("local_language", "en"):
                    raise SpeechError(409, "The dub language changed. Restart the dub.")
                texts = body.get("texts")
                if not isinstance(texts, list) or not 1 <= len(texts) <= 32:
                    raise SpeechError(400, "Translate up to 32 lines at a time.")
                try:
                    translated = languages.translate(texts, body.get("source"), body["target"])
                except languages.TranslationError as exc:
                    raise SpeechError(422, str(exc)) from None
                require_provider("local", body["target"])
                return self.answer(200, {"texts": translated})
            if self.path in ("/cast", "/clip"):
                self.trace = self.server.timings.begin(body.get("trace"), self.path[1:])
            if self.path == "/cast":
                casts = self.casts_for(body.get("provider"))
                self.answer(200, casts.begin(read_script_request(body), self.trace))
            elif self.path == "/cast/edit":
                self.answer(200, self.casts_for(body.get("provider")).edit(body))
            elif self.path == "/settings":
                with self.server.settings_lock:
                    save_config(body, self.server.studio.local)
                    status = self.server.studio.status()
                self.answer(200, status)
            elif self.path == "/clip":
                self.clip(body)
            else:
                raise SpeechError(404, "No such page.")
        self.handle_call(work)

    def clip(self, body):
        provider = body.get("provider")
        casts = self.casts_for(provider)
        if provider == "local" and body.get("target", "en") != load_config().get("local_language", "en"):
            raise SpeechError(409, "The dub language changed. Restart the dub.")
        text, video, line = body.get("text"), body.get("video", ""), body.get("line", -1)
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
            raise SpeechError(400, "That line is empty or too long to speak.")
        if not isinstance(video, str) or not isinstance(line, int):
            raise SpeechError(400, "The request wasn't readable.")
        began = time.monotonic()
        who, mood = str(body.get("who") or "")[:4], str(body.get("mood") or "neutral")[:20]
        if provider == "local" and mood == "auto":
            hint = body.get("hint", "")
            if not isinstance(hint, str) or len(hint) > 200:
                raise SpeechError(400, "Invalid performance hint.")
            mood = delivery.infer(hint + text)
        room = body.get("room")
        if room is not None and (type(room) not in (int, float) or not 0 < room <= 120):
            raise SpeechError(400, "Invalid speech duration.")
        part = casts.part(video[:80], who) if who else None
        audio, saved = self.server.studio.clip(text.strip(), video[:80], line, part, mood, self.trace,
                                               provider=provider, gone=self.hung_up, room=room,
                                               target=body.get("target", "en"))
        if self.trace.fields:
            self.trace.mark("ready", hit=saved, duration_ms=duration_ms(audio))
        took = "saved" if saved else f"{time.monotonic() - began:.1f}s"
        print(f"  line {line + 1:>4}  {took:>6}", flush=True)
        self.answer(200, audio, "audio/wav", [("X-Mimicast-Saved", "1" if saved else "0")])


def make_server(port, key, token, data=None, local=None):
    data = data or DATA
    data.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    server.token = token
    server.timings = Timings()
    server.settings_lock = threading.Lock()
    mb = load_config().get("local_cache_mb", 512)
    budget = mb * 1024 * 1024 if type(mb) is int and mb >= 0 else 512 * 1024 * 1024
    server.studio = Studio(key, Clips(data, budget), local or local_speech())
    server.local_casts = LocalCasts(data, server.studio.local, load_config)
    server.casts = Casts(data, server.studio)
    return server


def main():
    parser = argparse.ArgumentParser(description="Mimicast helper")
    parser.add_argument("--check", action="store_true", help="test the selected voice (paid in Sarvam mode)")
    parser.add_argument("--token", action="store_true", help="print the token for the extension")
    options = parser.parse_args()
    if options.token:
        return print(load_token())
    try:
        if not CONFIG.exists():
            save_config({})
        config, key = load_config(), load_key()
        if options.check:
            if config["provider"] == "local":
                local = selected_backend(local_speech(), config)
                sample = "नमस्ते।" if local.language == "hi" else "Testing."
                audio = local.speak(local.request(sample, config["local_voice"]))
                return print(f"Working. Local speech produced {len(audio):,} bytes of audio.")
            if not key:
                sys.exit("No key found. Put SARVAM_API_KEY=your-key in helper/.env first.")
            audio = speak(request_body("Testing.", config), key)
            return print(f"Working. {config['model']} with {config['speaker']} sent {len(audio):,} bytes of audio.")
        server = make_server(PORT, key, load_token())
    except SpeechError as e:
        sys.exit(str(e))
    except OSError as e:
        sys.exit(f"Couldn't start: {e}. Is another copy of the helper already running?")
    print(f"Mimicast helper {VERSION}, on this computer only, port {PORT}")
    if config["provider"] == "local":
        local = server.studio.status()
        print(f"  local   {local['local_error'] or local['local_voice']} (no cloud key needed)")
    else:
        print(f"  Sarvam  {config['speaker']} ({config['model']}, {config['language_code']})")
        print(f"  key     {'found' if key else 'MISSING -- put SARVAM_API_KEY=your-key in helper/.env and restart'}")
    print(f"  token   {server.token}")
    print("Paste the token into the Mimicast button in Chrome. Ctrl+C stops the helper.\n", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped. Saved clips stay in helper/data.")


if __name__ == "__main__":
    main()
