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
            "late_ms": distribution(r["late_ms"] for r in rows if r["late_ms"] is not None),
            "ready_lead_ms": distribution(r["ready_lead_ms"] for r in rows if r["ready_lead_ms"] is not None)}


def match_requests(session, requests, events):
    """Match player dispatches to helper events, retaining retries and missing responses."""
    keys = ("generation", "cue_id", "revision", "attempt")

    def identity(event):
        return tuple(event[k] for k in keys)

    groups = {}
    for event in events:
        if event["kind"] == "clip" and event["session_id"] == session:
            groups.setdefault(identity(event), {})[event["event"]] = event

    result = []
    for request in requests:
        group = groups.get(identity(request), {})

        def duration(start, end):
            if start in group and end in group:
                return round(group[end]["elapsed_ms"] - group[start]["elapsed_ms"], 3)

        terminal = next((group[k] for k in ("ready", "failed", "cancelled") if k in group), {})
        row = {k: request[k] for k in keys}
        row.update(budget_ms=request.get("budget_ms"), status=terminal.get("event"),
                   elapsed_ms=terminal.get("elapsed_ms"), hit=group.get("cache", {}).get("hit"),
                   queue_ms=duration("queued", "acquired"),
                   synthesis_ms=duration("synthesis_start", "synthesis_end"),
                   duration_ms=terminal.get("duration_ms"),
                   generated_chars=group.get("synthesis_end", {}).get("generated_chars"))
        result.append(row)
    return result


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--match", nargs=2, type=Path, metavar=("PLAYER", "HELPER"),
                        help="Match a player timings export to a helper trace response")
    args = parser.parse_args()
    if args.match:
        player, helper = [json.loads(path.read_text()) for path in args.match]
        requests = [e for e in player["events"] if e["event"] == "dispatch"]
        print(json.dumps(match_requests(player["session_id"], requests, helper["events"]), indent=2))
        raise SystemExit
    fixture = json.loads(FIXTURE.read_text())
    for case in fixture["cases"]:
        cues = replay(fixture, case)
        print(json.dumps({"case": case["name"], "reference": summarize(cues), "cues": cues}))
