"""Cold and warm helper timings on loopback. Never load a user key or use live services."""
import json
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch
from urllib.request import Request, urlopen

from timeline import FIXTURE, dispatch, distribution, match_requests, replay, summarize

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "helper")]
import fake_sarvam
import helper


def run():
    fixture = json.loads(FIXTURE.read_text())
    scene = fixture["cases"][0]
    requests = [dispatch(fixture["session_id"], span, req)
                for span in scene["spans"] for req in span["requests"]]
    lines = [{"index": i, "text": f"Synthetic line {i}.", "start": req["cue_start_ms"] / 1000,
              "end": req["cue_start_ms"] / 1000 + 1.2} for i, req in enumerate(requests)]
    with ExitStack() as cleanup:
        data = Path(cleanup.enter_context(tempfile.TemporaryDirectory()))
        provider = cleanup.enter_context(fake_sarvam.start(delay=.01))
        cleanup.callback(provider.shutdown)
        cleanup.enter_context(patch.object(helper, "API", f"http://127.0.0.1:{provider.server_port}"))
        cleanup.enter_context(patch.object(helper, "CONFIG", data / "config.json"))
        helper.CONFIG.write_text(json.dumps({"provider": "sarvam"}))
        server = cleanup.enter_context(helper.make_server(0, "test-key", "local-test", data))
        cleanup.callback(server.studio.clips.db.close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cleanup.callback(server.shutdown)

        def send(path, body=None):
            if body:
                body = {**body, "provider": "sarvam"}
            req = Request(f"http://127.0.0.1:{server.server_port}" + path,
                          json.dumps(body).encode() if body else None,
                          {"X-Mimicast-Token": "local-test", "Content-Type": "application/json"})
            with urlopen(req, timeout=10) as response:
                if path == "/clip":
                    if json.loads(response.headers["X-Mimicast-Trace"]) != body["trace"]:
                        raise ValueError("Unmatched helper response")
                    return response.read()
                return json.load(response)

        report = {"reference": summarize(replay(fixture, scene))}
        for session in ("cold", "warm"):
            calls = len(provider.timings)
            speech_calls = len(provider.calls)
            started = time.monotonic()
            cast = send("/cast", {"video": "fixture", "original": [], "lines": lines,
                                  "trace": {"session_id": session}})
            while cast["state"] == "working" and time.monotonic() - started < 15:
                time.sleep(.01)
                cast = send("/cast?video=fixture&provider=sarvam")
            if cast["state"] != "done":
                raise RuntimeError("Synthetic cast failed or timed out")
            calibration = sum(len(call["text"]) for call in provider.calls[speech_calls:])
            for line, meta in zip(lines, requests):
                who, mood = cast["lines"][str(line["index"])]
                send("/clip", {"video": "fixture", "line": line["index"], "text": line["text"],
                               "who": who, "mood": mood, "trace": {**meta, "session_id": session}})
                if line["index"] == 0:
                    first = (time.monotonic() - started) * 1000
            events = send("/trace?session_id=" + session)["events"]
            matches = match_requests(session, requests, events)
            if any(row["status"] != "ready" for row in matches):
                raise RuntimeError("Incomplete helper trace")
            report[session] = {
                "first_response_ms": round(first, 2), "provider_calls": len(provider.timings) - calls,
                "fake_provider_ms": distribution(t["elapsed_ms"] for t in provider.timings[calls:]),
                "clip_cache_hits": sum(row["hit"] for row in matches),
                "calibration_chars": calibration,
                "generated_chars": sum(e.get("generated_chars", 0) for e in events),
                "cast_elapsed_ms": {e["event"]: e["elapsed_ms"] for e in events if e["kind"] == "cast"},
                "requests": matches,
            }
        return report


if __name__ == "__main__":
    from contextlib import redirect_stdout
    with redirect_stdout(sys.stderr):
        result = run()
    print(json.dumps(result, indent=2))
