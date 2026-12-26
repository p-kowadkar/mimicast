"""Loopback-only tab benchmark. The source, stems and reports stay in memory."""
import argparse
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from time import perf_counter

import numpy as np

from engine import RATE, WINDOW, Listener, Separator, memory

WEB = Path(__file__).resolve().parent
PAGES = {"/": ("index.html", "text/html"), "/live.js": ("live.js", "text/javascript"),
         "/rolling.js": ("rolling.js", "text/javascript"),
         "/capture.js": ("capture.js", "text/javascript")}


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def respond(self, data, mime, elapsed=None):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'; "
                         "media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.send_header("Permissions-Policy", "camera=(), microphone=()")
        if elapsed is not None:
            self.send_header("X-Seconds", str(elapsed))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.headers.get("Host") != self.server.host:
            return self.send_error(403)
        if self.path not in PAGES:
            return self.send_error(404)
        name, mime = PAGES[self.path]
        self.respond((WEB / name).read_bytes(), mime + "; charset=utf-8")

    def do_POST(self):
        if (self.headers.get("Host") != self.server.host or
                self.headers.get("Origin") != f"http://{self.server.host}" or
                self.headers.get("Content-Type") != "application/octet-stream"):
            return self.send_error(403)
        if self.path not in ("/window", "/turns"):
            return self.send_error(404)
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self.send_error(400)
        limit = WINDOW if self.path == "/window" else 120 * RATE
        if not 0 < size <= limit * 4 or size % 4 or (self.path == "/window" and size != WINDOW * 4):
            return self.send_error(400)
        if not self.server.busy.acquire(blocking=False):
            return self.send_error(409)
        try:
            body = self.rfile.read(size)
            if len(body) != size:
                return self.send_error(400)
            wave = np.frombuffer(body, dtype="<f4")
            if not np.isfinite(wave).all() or np.abs(wave).max() > 8:
                return self.send_error(400)
            now = perf_counter()
            if self.path == "/window":
                data = self.server.split(wave).astype("<f4", copy=False).tobytes()
                self.respond(data, "application/octet-stream", perf_counter() - now)
            else:
                report = self.server.listener.analyze(wave)
                report.update(peak_rss_mib=memory(), device=self.server.split.device)
                self.respond(json.dumps(report).encode(), "application/json")
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            print(f"Inference failed: {exc}", flush=True)
            self.send_error(500)
        finally:
            self.server.busy.release()

    def log_message(self, *_):
        pass


def serve(port, split, listener):
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.host = f"127.0.0.1:{server.server_port}"
    server.busy = threading.Lock()
    server.split, server.listener = split, listener
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--device", choices=["auto", "cpu", "mps"], default="auto")
    args = parser.parse_args()
    separator = Separator(args.device)
    with serve(args.port, separator, Listener()) as server:
        print(f"Tab benchmark ({separator.device}) at http://{server.host}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
