"""Check two installed voices through a fresh local helper, then replay without synthesis."""
import json
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "helper"))
import helper
from speech import check_wav


def run():
    with ExitStack() as cleanup:
        data = Path(cleanup.enter_context(tempfile.TemporaryDirectory()))
        cleanup.enter_context(patch.object(helper, "CONFIG", data / "config.json"))
        cloud = cleanup.enter_context(patch.object(helper, "call", side_effect=RuntimeError("Unexpected cloud call")))
        server = cleanup.enter_context(helper.make_server(0, "", "test", data))
        cleanup.callback(server.studio.clips.db.close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cleanup.callback(server.shutdown)

        def send(path, body=None):
            conn = HTTPConnection("127.0.0.1", server.server_port, timeout=35)
            try:
                conn.request("GET" if body is None else "POST", path,
                             None if body is None else json.dumps({**body, "provider": "local"}),
                             {"X-Mimicast-Token": "test"})
                reply = conn.getresponse()
                data = reply.read()
                if reply.status != 200:
                    raise RuntimeError(json.loads(data)["error"])
                if path == "/clip":
                    check_wav(data)
                    return data, reply.getheader("X-Mimicast-Saved")
                return json.loads(data)
            finally:
                conn.close()

        status = send("/status")
        if status["provider"] != "local" or status["key"]:
            raise RuntimeError("Expected a fresh configuration without a key.")
        if len(status["local_voices"]) < 2:
            raise RuntimeError(status["local_error"] or "Install two English voices for this test.")
        text = "The lantern is near the window."
        lines = [{"index": i, "text": f"{name}: {text}", "start": 2 * i, "end": 2 * i + 2}
                 for i, name in enumerate(("LILA", "JO"))]
        report = {"installed_voices": len(status["local_voices"])}
        previous = []
        for phase, saved in (("first", "0"), ("replay", "1")):
            start = time.monotonic()
            cast = send("/cast", {"video": "fixture", "lines": lines, "original": []})
            audio = []
            for i in range(2):
                who = cast["lines"][str(i)][0]
                wav, hit = send("/clip", {"video": "fixture", "text": text, "who": who, "line": i})
                if not i:
                    report[phase + "_response_ms"] = round(1000 * (time.monotonic() - start), 1)
                if hit != saved:
                    raise RuntimeError("Unexpected cache result.")
                audio.append(wav)
            if audio[0] == audio[1] or (previous and audio != previous):
                raise RuntimeError("Voices must differ and replay must match.")
            previous = audio
        status = send("/status")
        if status["rupees_today"] or cloud.called:
            raise RuntimeError("Local playback attempted a cloud call or recorded spend.")
        return {**report, "generated": status["made"], "reused": status["reused"],
                "cloud_calls": cloud.call_count, "duration_ms": [helper.duration_ms(a) for a in previous]}


if __name__ == "__main__":
    try:
        print(json.dumps(run(), indent=2))
    except RuntimeError as error:
        sys.exit(str(error))
