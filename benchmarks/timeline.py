"""Independent, deterministic reference for the first-watch player tests."""
import json
import math
from pathlib import Path

FIXTURE = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "first_watch.json"


def distribution(values):
    """Nearest rank. Missing samples are different from measured zero latency."""
    values = sorted(values)
    return {"n": len(values), **{
        f"p{p}": round(values[math.ceil(len(values) * p / 100) - 1], 3) if values else None
        for p in (50, 95)
    }}


def dispatch(session_id, span, request):
    rate = span["rate"]
    if not (0 < rate and span["media_ms"] <= request["media_ms"] < span["until_ms"]):
        raise ValueError("Dispatch requires a playing clock within the current generation")
    budget = (request["cue_start_ms"] - request["media_ms"]) / rate
    return dict(session_id=session_id, generation=span["generation"], cue_id=request["cue_id"],
                revision=request.get("revision", 0), attempt=request.get("attempt", 0),
                media_ms=request["media_ms"], cue_start_ms=request["cue_start_ms"],
                rate=rate, budget_ms=budget)


def replay(fixture, case):
    """Use player time only. Delays are elapsed milliseconds, even at other speeds."""
    rows = []
    for span in case["spans"]:
        groups = {}
        for request in span["requests"]:
            meta = dispatch(fixture["session_id"], span, request)
            groups.setdefault(meta["cue_id"], []).append((meta, request))
        for attempts in groups.values():
            # Only the latest revision is eligible. A failed attempt is not a missed cue.
            revision = max(meta["revision"] for meta, _ in attempts)
            eligible = [(meta, req) for meta, req in attempts if meta["revision"] == revision]
            due = eligible[0][0]["cue_start_ms"]
            leads = [meta["budget_ms"] - req["delay_ms"] for meta, req in eligible if not req.get("failed")]
            lead = max(leads, default=None)
            if due >= span["until_ms"]:
                outcome = "superseded"
            elif lead is None or lead <= -fixture["grace_ms"] or due - lead * span["rate"] >= span["until_ms"]:
                outcome = "missed"
            else:
                outcome = "scheduled"
            late = max(0, -lead) if outcome == "scheduled" else None
            rows.append(dict(generation=span["generation"], cue_id=attempts[0][0]["cue_id"],
                             outcome=outcome, ready_lead_ms=lead if outcome != "superseded" else None,
                             late_ms=late, until_ms=span["until_ms"],
                             start_media_ms=due + late * span["rate"] if late is not None else None))
    return rows


def summarize(rows):
    results = {outcome: [r["cue_id"] for r in rows if r["outcome"] == outcome]
               for outcome in ("scheduled", "missed", "superseded")}
    due = len(results["scheduled"]) + len(results["missed"])
    return {**results, "due": due, "miss_rate": len(results["missed"]) / due if due else None,
            "stale_starts": sum(r["start_media_ms"] is not None and r["start_media_ms"] >= r["until_ms"]
                                for r in rows),
            "late_ms": distribution(r["late_ms"] for r in rows if r["late_ms"] is not None)}


if __name__ == "__main__":
    fixture = json.loads(FIXTURE.read_text())
    for case in fixture["cases"]:
        cues = replay(fixture, case)
        print(json.dumps({"case": case["name"], "reference": summarize(cues), "cues": cues}))
