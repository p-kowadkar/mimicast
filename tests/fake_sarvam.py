"""A stand-in for Sarvam's text-to-speech endpoint. It answers with a tone as long as speech would be."""
import base64
import io
import json
import math
import struct
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def tone(seconds, rate, quiet=0.15):
    pad = [0] * int(quiet * rate)
    body = [int(9000 * math.sin(2 * math.pi * 220 * i / rate)) for i in range(int(seconds * rate))]
    samples = pad + body + pad
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(struct.pack(f"<{len(samples)}h", *samples))
    return out.getvalue()


class Fake(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        server = self.server
        with server.lock:
            server.calls.append(body)
            failure = server.failures.pop(0) if server.failures else None
        time.sleep(server.delay)
        if self.headers.get("api-subscription-key") != "test-key":
            failure = (403, "invalid key")
        if failure:
            status, data = failure[0], {"error": {"message": failure[1]}}
        else:
            rate = body["speech_sample_rate"]
            status = 200
            data = {"audios": [base64.b64encode(tone(len(body["text"]) / 15, rate)).decode()]}
        data = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def start(port=0, delay=0.0):
    server = ThreadingHTTPServer(("127.0.0.1", port), Fake)
    server.daemon_threads = True
    server.calls, server.failures, server.lock, server.delay = [], [], threading.Lock(), delay
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


if __name__ == "__main__":
    import sys
    fake = start(int(sys.argv[1]), float(sys.argv[2]) if len(sys.argv) > 2 else 0.3)
    print("ready", flush=True)
    threading.Event().wait()
