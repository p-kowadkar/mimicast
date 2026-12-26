"""A stand-in for Sarvam. Speech is a tone as long as the words would take, low for men and high for women.
The chat model is a script reader that always finds the same two people, taking turns."""
import base64
import io
import json
import math
import struct
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def tone(seconds, rate, hertz=220, quiet=0.15):
    pad = [0] * int(quiet * rate)
    body = [int(9000 * math.sin(2 * math.pi * hertz * i / rate)) for i in range(int(seconds * rate))]
    samples = pad + body + pad
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(struct.pack(f"<{len(samples)}h", *samples))
    return out.getvalue()


PEOPLE = {"series": "The Show", "characters": [
    {"name": "Akane", "aliases": ["アカネ"], "sex": "female", "age": "adult", "depth": 3, "softness": 2, "energy": 2},
    {"name": "Uyagawa", "aliases": ["敬川"], "sex": "male", "age": "adult", "depth": 4, "softness": 1, "energy": 5}]}
MEN = ("ashwin", "deven", "dev_", "girish", "kalpit", "nachiket", "ojas", "rohan", "rustom", "sarang", "shubh", "sunny", "varun")


def read(prompt):
    if "=== LABEL THESE ===" not in prompt:
        return "```json\n" + json.dumps(PEOPLE) + "\n```"
    part = prompt.split("=== LABEL THESE ===")[1].split("=== STOP ===")[0]
    rows = [row.split("|") for row in part.strip().splitlines()]
    return "\n".join(f"{n.strip()}|{1 if int(n) % 2 else 2}|{'sound' if 'Aaargh' in text else 'angry' if int(n) % 3 == 0 else 'neutral'}"
                     for n, text, *_ in rows)


class Fake(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        started = time.monotonic()
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        server = self.server
        chatting = self.path.endswith("/chat/completions")
        with server.lock:
            (server.chats if chatting else server.calls).append(body)
            failures = server.chat_failures if chatting else server.failures
            failure = failures.pop(0) if failures else None
            if server.log:
                with open(server.log, "a", encoding="utf-8") as f:
                    f.write(json.dumps(body) + "\n")
        time.sleep(server.delay)
        if self.headers.get("api-subscription-key") != "test-key":
            failure = (403, "invalid key")
        if failure:
            status, data = failure[0], {"error": {"message": failure[1]}}
        elif chatting:
            answer = None if server.thinking and body["model"] == "sarvam-105b" else read(body["messages"][0]["content"])
            status, data = 200, {"choices": [{"message": {"content": answer}}],
                                 "usage": {"prompt_tokens": 10000, "completion_tokens": 1000}}
        else:
            rate = body["speech_sample_rate"]
            status = 200
            data = {"audios": [base64.b64encode(tone(len(body["text"]) / 15 / body.get("pace", 1), rate, 120 if body["speaker"].startswith(MEN) else 220)).decode()]}
        data = json.dumps(data).encode()
        with server.lock:
            server.timings.append({"kind": "chat" if chatting else "speech", "status": status,
                                   "elapsed_ms": (time.monotonic() - started) * 1000})
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def start(port=0, delay=0.0, log=None):
    server = ThreadingHTTPServer(("127.0.0.1", port), Fake)
    server.daemon_threads = True
    server.calls, server.failures, server.lock, server.delay = [], [], threading.Lock(), delay
    server.timings = []
    server.chats, server.chat_failures, server.log, server.thinking = [], [], log, False
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


if __name__ == "__main__":
    import sys
    fake = start(int(sys.argv[1]), float(sys.argv[2]) if len(sys.argv) > 2 else 0.3, sys.argv[3] if len(sys.argv) > 3 else None)
    print("ready", flush=True)
    threading.Event().wait()
