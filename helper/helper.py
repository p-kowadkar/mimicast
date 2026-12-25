#!/usr/bin/env python3
"""Mimicast helper: turns caption lines into speech with Sarvam and keeps every clip.

Python 3.9+, nothing to install. It holds the API key, so the browser never sees it.

  python3 helper/helper.py            # start it, then leave this window open
  python3 helper/helper.py --check    # one short paid call, to test key, model and voice
  python3 helper/helper.py --token    # print the token the extension asks for

Settings live in helper/config.json, made on first run. Edits apply to the next line spoken.
"""
import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERSION = "0.1.0"
HERE = Path(__file__).resolve().parent
DATA = Path(os.environ.get("MIMICAST_DATA") or HERE / "data")
CONFIG = Path(os.environ.get("MIMICAST_CONFIG") or HERE / "config.json")
EXAMPLE = HERE / "config.example.json"
API = os.environ.get("MIMICAST_API_URL", "https://api.sarvam.ai/text-to-speech")
PORT = 8765  # the extension looks here
MAX_BODY = 16_384
MAX_TEXT = 1_000
# What the extension may change. The key and the token are not on this list.
EDITABLE = ("model", "speaker", "language_code")


class SpeechError(Exception):
    """Something the viewer should read. `status` is the HTTP code sent to the extension."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


# ---- settings and secrets ----------------------------------------------------------------

def load_config():
    config = json.loads(EXAMPLE.read_text(encoding="utf-8"))
    if CONFIG.exists():
        try:
            config.update(json.loads(CONFIG.read_text(encoding="utf-8")))
        except ValueError as e:
            raise SpeechError(500, f"{CONFIG.name} isn't valid JSON: {e}") from None
    return config


def save_config(changes):
    config = load_config()
    for name, value in changes.items():
        if name not in EDITABLE:
            raise SpeechError(400, f"The extension can't change {name}.")
        if not isinstance(value, str) or not re.fullmatch(r"[\w:.\-]{1,80}", value):
            raise SpeechError(400, f"That {name} doesn't look right.")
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

    def __init__(self, folder):
        self.folder = folder / "clips"
        self.folder.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.db = sqlite3.connect(folder / "clips.sqlite", check_same_thread=False)
        self.db.execute("""CREATE TABLE IF NOT EXISTS clips (
            id TEXT PRIMARY KEY, text TEXT, model TEXT, speaker TEXT, language_code TEXT,
            chars INTEGER, bytes INTEGER, made_at REAL)""")
        self.db.execute("""CREATE TABLE IF NOT EXISTS uses (
            video TEXT, line INTEGER, clip TEXT, PRIMARY KEY (video, line, clip))""")
        self.db.commit()

    def read(self, clip):
        path = self.folder / f"{clip}.wav"
        return path.read_bytes() if path.exists() else None

    def save(self, clip, body, audio):
        part = self.folder / f"{clip}.part"
        part.write_bytes(audio)
        part.replace(self.folder / f"{clip}.wav")
        with self.lock, self.db:
            self.db.execute("INSERT OR REPLACE INTO clips VALUES (?,?,?,?,?,?,?,?)", (
                clip, body["text"], body["model"], body["speaker"], body["language_code"],
                len(body["text"]), len(audio), time.time()))

    def note_use(self, video, line, clip):
        with self.lock, self.db:
            self.db.execute("INSERT OR IGNORE INTO uses VALUES (?,?,?)", (video, line, clip))

    def chars_since(self, when):
        with self.lock:
            return self.db.execute("SELECT COALESCE(SUM(chars), 0) FROM clips WHERE made_at >= ?",
                                   (when,)).fetchone()[0]


# ---- Sarvam ------------------------------------------------------------------------------

def request_body(text, config):
    body = {"text": text, "language_code": config["language_code"], "model": config["model"],
            "speaker": config["speaker"], "speech_sample_rate": config["speech_sample_rate"]}
    body.update(config.get("extra") or {})
    return body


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


def speak(body, key):
    request = urllib.request.Request(API, json.dumps(body).encode(), {
        "api-subscription-key": key, "Content-Type": "application/json"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=90) as reply:
                audio = base64.b64decode(json.load(reply)["audios"][0])
        except urllib.error.HTTPError as e:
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
        except (ValueError, KeyError, IndexError, TypeError):
            raise SpeechError(502, "Sarvam's reply had no audio in it.") from None
        if audio[:4] != b"RIFF":
            raise SpeechError(502, "Sarvam's reply wasn't a WAV file.")
        return audio


class Studio:
    """Gets a clip from disk, or from Sarvam once, however many times it's asked for."""

    def __init__(self, key, clips):
        self.key, self.clips = key, clips
        self.guard = threading.Lock()
        self.busy = {}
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

    def clip(self, text, video, line):
        config = load_config()
        body = request_body(text, config)
        name = clip_id(body)
        with self.guard:
            lock = self.busy.setdefault(name, threading.Lock())
        with lock:
            audio = self.clips.read(name)
            saved = audio is not None
            if not saved:
                if not self.key:
                    raise SpeechError(503, "No Sarvam key. Put it in helper/.env, then restart the helper.")
                self.reserve(len(text), config["daily_character_limit"])
                try:
                    audio = speak(body, self.key)
                    self.clips.save(name, body, audio)
                finally:
                    with self.guard:
                        self.pending -= len(text)
        with self.guard:
            self.busy.pop(name, None)
            self.reused += saved
            self.made += not saved
            self.chars += 0 if saved else len(text)
        self.clips.note_use(video, line, name)
        return audio, saved

    def status(self):
        config = load_config()
        return {"app": "mimicast-helper", "version": VERSION, "key": bool(self.key),
                "made": self.made, "reused": self.reused, "chars": self.chars,
                "rupees": round(self.chars * config["rupees_per_1000_characters"] / 1000, 2),
                **{name: config[name] for name in EDITABLE}}


# ---- the local server --------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "Mimicast"
    protocol_version = "HTTP/1.1"
    timeout = 60

    def log_message(self, *args):
        pass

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
            self.send_header("Access-Control-Expose-Headers", "x-mimicast-saved")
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

    def read_json(self):
        try:
            size = int(self.headers.get("Content-Length") or 0)
            if not 0 < size <= MAX_BODY:
                raise ValueError
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError
            return body
        except ValueError:
            self.close_connection = True
            raise SpeechError(400, "The request wasn't readable.") from None

    def handle_call(self, work):
        try:
            self.trusted()
            work()
        except SpeechError as e:
            if e.status not in (401, 403):
                print(f"  problem: {e}", flush=True)
            self.close_connection = True
            self.answer(e.status, {"error": str(e)})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # keep serving; one bad line shouldn't end the dub
            print(f"  unexpected: {type(e).__name__}: {e}", flush=True)
            self.close_connection = True
            self.answer(500, {"error": f"The helper hit an unexpected {type(e).__name__}."})

    def do_OPTIONS(self):
        self.answer(204, b"")

    def do_GET(self):
        def work():
            if self.path != "/status":
                raise SpeechError(404, "No such page.")
            self.answer(200, self.server.studio.status())
        self.handle_call(work)

    def do_POST(self):
        def work():
            body = self.read_json()
            if self.path == "/settings":
                save_config(body)
                self.answer(200, self.server.studio.status())
            elif self.path == "/clip":
                self.clip(body)
            else:
                raise SpeechError(404, "No such page.")
        self.handle_call(work)

    def clip(self, body):
        text, video, line = body.get("text"), body.get("video", ""), body.get("line", -1)
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
            raise SpeechError(400, "That line is empty or too long to speak.")
        if not isinstance(video, str) or not isinstance(line, int):
            raise SpeechError(400, "The request wasn't readable.")
        began = time.monotonic()
        audio, saved = self.server.studio.clip(text.strip(), video[:80], line)
        took = "saved" if saved else f"{time.monotonic() - began:.1f}s"
        print(f"  line {line + 1:>4}  {took:>6}  {text[:70]}", flush=True)
        self.answer(200, audio, "audio/wav", [("X-Mimicast-Saved", "1" if saved else "0")])


def make_server(port, key, token, data=None):
    data = data or DATA
    data.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    server.token = token
    server.studio = Studio(key, Clips(data))
    return server


def main():
    parser = argparse.ArgumentParser(description="Mimicast helper")
    parser.add_argument("--check", action="store_true", help="one short paid call, to test key, model and voice")
    parser.add_argument("--token", action="store_true", help="print the token for the extension")
    options = parser.parse_args()
    if options.token:
        return print(load_token())
    try:
        if not CONFIG.exists():
            save_config({})
        config, key = load_config(), load_key()
        if options.check:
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
    print(f"  voice   {config['speaker']} ({config['model']}, {config['language_code']})")
    print(f"  key     {'found' if key else 'MISSING -- put SARVAM_API_KEY=your-key in helper/.env and restart'}")
    print(f"  token   {server.token}")
    print("Paste the token into the Mimicast button in Chrome. Ctrl+C stops the helper.\n", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped. Saved clips stay in helper/data.")


if __name__ == "__main__":
    main()
