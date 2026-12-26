"""Optional, bounded helper timings. Only numeric measurements and opaque IDs cross this boundary."""
import math
import re
import threading
import time
from collections import deque


def _counter(value):
    return type(value) is int and 0 <= value < 2 ** 53


def _identifier(value):
    return _counter(value) or (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,80}", value))


def metadata(value, kind):
    """Ignore malformed instrumentation rather than failing a valid dub request."""
    if not isinstance(value, dict) or not _identifier(value.get("session_id")):
        return {}
    cue = value.get("cue_id", "cast" if kind == "cast" else None)
    if not _identifier(cue):
        return {}
    fields = {"session_id": value["session_id"], "cue_id": cue}
    for name in ("generation", "revision", "attempt"):
        number = value.get(name, 0)
        if not _counter(number):
            return {}
        fields[name] = number
    for name in ("media_ms", "cue_start_ms", "rate", "budget_ms"):
        number = value.get(name)
        if type(number) in (int, float) and abs(number) < 2 ** 53 and math.isfinite(number):
            fields[name] = number
    return fields


class Timings:
    def __init__(self, capacity=4096, clock=time.monotonic):
        self.history = deque(maxlen=capacity)
        self.lock = threading.Lock()
        self.clock = clock

    def begin(self, value, kind):
        return Request(self, metadata(value, kind), kind)

    def snapshot(self, session=None):
        with self.lock:
            return [row for row in self.history if session is None or str(row["session_id"]) == session]


class Request:
    def __init__(self, log, fields, kind):
        self.log, self.fields, self.kind = log, fields, kind
        self.start = log.clock()
        self.done = False
        self.mark("received")

    def mark(self, event, **metrics):
        if not self.fields or self.done:
            return
        elapsed = round((self.log.clock() - self.start) * 1000, 3)
        row = {**self.fields, "kind": self.kind, "event": event, "elapsed_ms": elapsed, **metrics}
        with self.log.lock:
            if self.done:
                return
            self.log.history.append(row)
            self.done = event in ("ready", "failed", "cancelled")
