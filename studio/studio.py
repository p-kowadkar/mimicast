"""Mimicast Studio. A page and a server on this computer only. Sound stays in memory.

    ../benchmarks/.venv/bin/python studio.py
"""
import argparse
import json
import re
import secrets
import select
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import shared
from shared import HERE, MODELS, ROOT, Problem

import numpy as np

from comic import FPS, LONGEST, Comic
from listen import LANGUAGES, Ears
from speech import Cancelled
from voices import Speech
from watch import HOP, RATE, WINDOW, Watch

WEB, LIB = HERE / "web", ROOT / "extension" / "lib"
JS, CSS, HTML = "text/javascript", "text/css", "text/html"
PAGES = {"/": (WEB / "index.html", HTML), "/comic": (WEB / "comic.html", HTML), "/studio.css": (WEB / "studio.css", CSS),
         "/lib/audio.js": (LIB / "audio.js", JS), "/lib/captions.js": (LIB / "captions.js", JS),
         **{f"/{name}.js": (WEB / f"{name}.js", JS) for name in ("deck", "feed", "picture", "lines", "capture", "api", "watch", "panels", "motion", "film", "comic")}}
POLICY = ("default-src 'self'; media-src 'self' blob:; img-src 'self' blob: data:; "
          "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
IDLE = 90


class Models:
    """Loads the prepared models once. Tests hand in stand-ins instead."""

    def __init__(self):
        self.error = ""
        self.ready = threading.Event()

    def load(self):
        try:
            from engine import Separator
            self.split = Separator()
            self.split(np.zeros(WINDOW, np.float32))
            self.ears = Ears()
        except Exception:
            # Missing packages, files and devices all end the same way for the viewer.
            self.error = "The local audio models aren't ready. Follow the setup steps in studio/README.md."
        self.ready.set()

    def people(self):
        from scene_voices import SceneVoices
        return SceneVoices(MODELS)


class Studio:
    def __init__(self, models, speech=None, token=None, make=Watch, clock=time.monotonic):
        self.models, self.speech, self.make, self.clock = models, speech or Speech(), make, clock
        self.comic = Comic(self.speech)
        self.token = token or secrets.token_urlsafe(24)
        self.lock = threading.Lock()
        self.watch = self.session = None
        self.seen = 0

    def open(self, body):
        if not self.models.ready.is_set():
            raise Problem(503, "The audio models are still loading. Try again in a few seconds.")
        if self.models.error:
            raise Problem(503, self.models.error)
        watch = self.make(self.models.split, self.models.people(), self.speech,
                          text(body, "source", 12, empty=True), text(body, "target", 12), self.models.ears)
        watch.cast.pitch = watch.people.pitch
        with self.lock:
            if self.watch and self.clock() - self.seen < IDLE and not body.get("replace"):
                raise Problem(409, "The studio is already playing in another tab.")
            old, self.watch, self.session = self.watch, watch, secrets.token_urlsafe(12)
            self.seen = self.clock()
        if old:
            old.close()
        return {"session": self.session, "rate": RATE, "hop": HOP, "window": WINDOW, **watch.view()}

    def find(self, session):
        with self.lock:
            if not self.watch or not isinstance(session, str) or not secrets.compare_digest(session.encode(), self.session.encode()):
                raise Problem(410, "This session has ended. Start again.")
            self.seen = self.clock()
            return self.watch

    def stop(self, session):
        watch = self.find(session)
        with self.lock:
            if self.watch is watch:
                self.watch = self.session = None
        watch.close()
        return {}

    def sweep(self):
        """A page that vanished can't ask for its sound to be cleared."""
        with self.lock:
            if not self.watch or self.clock() - self.seen < IDLE:
                return
            old, self.watch, self.session = self.watch, None, None
        old.close()

    def status(self):
        return {"ready": self.models.ready.is_set() and not self.models.error, "error": self.models.error,
                "languages": self.speech.languages(), "listens": list(LANGUAGES)}


def text(body, key, limit, empty=False):
    value = body.get(key, "" if empty else None)
    if not isinstance(value, str) or len(value) > limit or not (value.strip() or empty):
        raise Problem(400, f"Missing or oversized {key}.")
    return value


def number(value, low=0, high=10 ** 7):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
        raise Problem(400, "Expected a time in range.")
    return value


def whole(value, high=2 ** 40):
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= high:
        raise Problem(400, "Expected a whole number in range.")
    return value


def language(code):
    if not re.fullmatch(r"([a-z]{2,3})?", code):
        raise Problem(400, "Choose a supported language.")
    return code


def cues(body):
    rows = body.get("cues")
    if not isinstance(rows, list) or not 0 < len(rows) <= 40 or not all(isinstance(r, dict) for r in rows):
        raise Problem(400, "Expected up to 40 captions.")
    result = []
    for row in rows:
        start, end = number(row.get("start")), number(row.get("end"))
        if end <= start:
            raise Problem(400, "A caption ends before it starts.")
        result.append({"id": text(row, "id", 40), "start": start, "end": end, "room": number(row.get("room"), .05, 600),
                       "text": text(row, "text", 1000), "raw": text(row, "raw", 4000, empty=True),
                       "name": text(row, "name", 100, empty=True)})
    if len({r["id"] for r in result}) != len(result):
        raise Problem(400, "Caption IDs must be different.")
    return result


class Handler(BaseHTTPRequestHandler):
    timeout = 30
    protocol_version = "HTTP/1.1"
    LIMIT = 512 * 1024

    def answer(self, status, data, mime):
        self.send_response(status)
        for name, value in (("Content-Type", mime), ("Content-Length", str(len(data))), ("Cache-Control", "no-store"),
                            ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer"),
                            ("Content-Security-Policy", POLICY), ("Cross-Origin-Resource-Policy", "same-origin"),
                            ("Permissions-Policy", "camera=(), microphone=()")):
            self.send_header(name, value)
        if status >= 400:
            self.close_connection = True  # the request's body may be unread
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def reply(self, value, status=200):
        if isinstance(value, bytes):
            return self.answer(status, value, "application/octet-stream")
        self.answer(status, json.dumps(value, ensure_ascii=False).encode(), "application/json")

    def gone(self):
        try:
            if select.select([self.connection], [], [], 0)[0]:
                return not self.connection.recv(1, socket.MSG_PEEK)
        except OSError:
            return True
        return False

    def guard(self):
        """Only this server's own page, opened with the link it printed."""
        host = self.server.host
        given = self.headers.get("X-Studio-Token", "")
        if self.headers.get("Host") != host or self.headers.get("Origin", f"http://{host}") != f"http://{host}":
            raise Problem(403, "This page can't use the studio.")
        if not secrets.compare_digest(given.encode(), self.server.studio.token.encode()):
            raise Problem(403, "Open the studio with the link in its window.")

    def body(self, limit):
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise Problem(411, "Missing length.") from None
        if not 0 <= size <= limit:
            raise Problem(413, "That's too large.")
        data = self.rfile.read(size)
        if len(data) != size:
            raise ConnectionError
        return data

    def run(self, work):
        try:
            self.reply(work())
        except Problem as problem:
            self.fail(problem.status, str(problem))
        except (Cancelled, ConnectionError, TimeoutError):
            self.close_connection = True
        except Exception as error:
            # The kind of failure is enough. Its message could contain dialogue.
            print(f"Studio request failed: {type(error).__name__}", flush=True)
            self.fail(500, "The studio couldn't finish that. Check its window.")

    def fail(self, status, message):
        try:
            self.reply({"error": message}, status)
        except OSError:
            self.close_connection = True

    def do_GET(self):
        path = urlsplit(self.path).path
        if path in PAGES and self.headers.get("Host") == self.server.host:
            file, mime = PAGES[path]
            return self.answer(200, file.read_bytes(), mime + "; charset=utf-8")
        self.run(lambda: self.get(path))

    def get(self, path):
        self.guard()
        if path == "/api/comic":
            return self.server.studio.comic.about()
        if path != "/api/status":
            raise Problem(404, "Not found.")
        return self.server.studio.status()

    def do_POST(self):
        self.run(self.post)

    def post(self):
        self.guard()
        url = urlsplit(self.path)
        if url.path == "/api/window":
            return self.window({k: v[0] for k, v in parse_qs(url.query).items()})
        if url.path in ("/api/comic/film", "/api/comic/read"):
            return self.comic_data(url.path, {k: v[0] for k, v in parse_qs(url.query).items()})
        try:
            body = json.loads(self.body(self.LIMIT))
        except ValueError:
            raise Problem(400, "Expected JSON.") from None
        if not isinstance(body, dict):
            raise Problem(400, "Expected JSON.")
        studio = self.server.studio
        if url.path == "/api/open":
            return studio.open(body)
        if url.path == "/api/stop":
            return studio.stop(body.get("session"))
        if url.path.startswith("/api/comic/"):
            return self.comic(url.path, body)
        action = {"/api/ping": self.ping, "/api/jump": self.jump, "/api/captions": self.captions, "/api/listen": self.listen,
                  "/api/clip": self.clip, "/api/cast": self.cast}.get(url.path)
        if not action:
            raise Problem(404, "Not found.")
        return action(studio.find(body.get("session")), body)

    def comic(self, path, body):
        comic = self.server.studio.comic
        if path == "/api/comic/cast":
            people, chosen = body.get("people"), body.get("chosen", {})
            if (not isinstance(people, list) or len(people) > 60 or not all(isinstance(w, str) and 0 < len(w) <= 60 for w in people)
                    or not isinstance(chosen, dict) or not all(isinstance(v, str) for v in chosen.values())):
                raise Problem(400, "Expected up to 60 people.")
            return comic.cast(language(text(body, "language", 3)), people, chosen)
        if path == "/api/comic/words":
            texts = body.get("texts")
            if not isinstance(texts, list) or not 0 < len(texts) <= 100 or not all(isinstance(t, str) and len(t) <= 500 for t in texts):
                raise Problem(400, "Expected up to 100 lines.")
            return comic.translate(texts, text(body, "source", 3), text(body, "target", 3))
        if path == "/api/comic/voice":
            return comic.speech.say(language(text(body, "language", 3)), text(body, "text", 1000), text(body, "voice", 100),
                                    text(body, "mood", 20), gone=self.gone)
        raise Problem(404, "Not found.")

    def comic_data(self, path, query):
        comic = self.server.studio.comic
        if path == "/api/comic/read":
            code = language(query.get("language", ""))
            return {"words": comic.read(self.body(30 * 1024 * 1024), code or "en")}
        try:
            size, frames = int(self.headers.get("Content-Length", "")), int(query["frames"])
        except (KeyError, ValueError):
            raise Problem(400, "Missing length.") from None
        if not 0 < frames <= LONGEST * FPS or size > 1024 ** 3:
            raise Problem(413, "That video is too long. Keep it under ten minutes.")
        return comic.film(self.rfile, frames, size)

    def window(self, query):
        data = self.body(WINDOW * 4)
        watch = self.server.studio.find(query.get("session"))
        try:
            generation, start = int(query["generation"]), int(query["start"])
        except (KeyError, ValueError):
            raise Problem(400, "Missing position.") from None
        if len(data) != WINDOW * 4:
            raise Problem(400, "Expected six seconds of sound.")
        pcm = np.frombuffer(data, "<f4")
        if not np.isfinite(pcm).all() or np.abs(pcm).max() > 8:
            raise Problem(400, "That sound isn't usable.")
        return watch.window(generation, start, pcm).astype("<f4", copy=False).tobytes()

    @staticmethod
    def ping(watch, body):
        return {}

    @staticmethod
    def jump(watch, body):
        watch.begin(whole(body.get("generation")), whole(body.get("start")))
        return {}

    @staticmethod
    def captions(watch, body):
        lines = watch.captions(whole(body.get("generation")), cues(body), language(text(body, "source", 12, empty=True)))
        return {"lines": lines, "people": watch.view()["people"]}

    @staticmethod
    def listen(watch, body):
        lines = watch.listen(whole(body.get("generation")), body.get("over") is True)
        return {"lines": lines, "people": watch.view()["people"], "language": watch.listener.language()}

    def clip(self, watch, body):
        return watch.clip(whole(body.get("generation")), text(body, "id", 40), self.gone)

    @staticmethod
    def cast(watch, body):
        who = text(body, "who", 100)
        if "id" in body:
            watch.correct(whole(body.get("generation")), text(body, "id", 40), who)
        else:
            watch.choose(who, text(body, "voice", 100))
        return watch.view()

    def log_message(self, *_):
        pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64  # a page asks for all its files at once

    def __init__(self, port, studio):
        super().__init__(("127.0.0.1", port), Handler)
        self.host = f"127.0.0.1:{self.server_port}"
        self.studio = studio
        self.link = f"http://{self.host}/#{studio.token}"

    def service_actions(self):
        self.studio.sweep()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int, default=8770)
    args = parser.parse_args()
    models = Models()
    with Server(args.port, Studio(models)) as server:
        threading.Thread(target=models.load, daemon=True).start()
        print(f"Open {server.link}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
