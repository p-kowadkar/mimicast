"""Check confirmed-speaker matches under caption offsets and limited listening time."""
import argparse
import json
import subprocess
from functools import lru_cache
from pathlib import Path

import numpy as np

import engine
from engine import RATE
from measure import generate, mix
from profiles import Models
from references import recognize, score, script


def transcript_spans(spans):
    """Simulate whole seconds, then let the actual player infer ends and shared starts."""
    rows = [{"time": f"{int(a) // 60}:{int(a) % 60:02}", "text": "Speech."} for a, _ in spans]
    script = """
        const {fromRows} = require("./extension/lib/captions.js");
        const rows = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        console.log(JSON.stringify(fromRows(rows).map(line => [line.start, line.end])));
    """
    result = subprocess.run(["node", "-e", script], cwd=Path(__file__).resolve().parents[1],
                            input=json.dumps(rows), capture_output=True, text=True, check=True)
    return json.loads(result.stdout)


def evaluate(spans, feature, confirmed, truth, offset_ms, seconds, cutoff, *, transcript=None):
    """Only the confirmed prefix is visible to recognition. None means full-turn replay."""
    start = len(confirmed)
    if len(spans) != start + len(truth) or not truth or any(x is None for x in truth):
        raise ValueError("Provide one independent speaker label per scored turn")
    if transcript is None:
        shift = offset_ms / 1000
        cues = [(a + shift, b + shift) for a, b in spans]
    else:
        if len(transcript) != len(spans) or offset_ms is not None:
            raise ValueError("Expected a transcript row per turn and no additional shift")
        cues = transcript
    replay = seconds is None
    limit = float("inf") if replay else seconds
    answers = recognize(cues, feature, dict(enumerate(confirmed)), {}, limit, cutoff=cutoff)[start:]
    result = score(truth, answers, set(confirmed), 0)

    # A return requires an intervening voice in the test passage, outside the references.
    seen = set()
    returns = recovered = assigned = by_caption = by_speech = outside = 0
    for i, (person, answer) in enumerate(zip(truth, answers, strict=True)):
        if person in seen and person != truth[i - 1] and person in confirmed:
            returns += 1
            recovered += answer == person
        seen.add(person)
        if answer is not None:
            assigned += 1
            a, b = cues[start + i]
            # Earliest possible decision. Excludes inference, synthesis and device latency.
            ready = min(b, a + limit)
            by_caption += replay or ready <= a
            onset, end = spans[start + i]
            by_speech += replay or ready <= onset
            outside += ready <= onset or a >= end
    return dict(timing="transcript" if transcript is not None else "shift",
                offset_ms=offset_ms, observe_s=seconds if not replay else "replay", cutoff=cutoff,
                no_overlap=outside,
                assigned=assigned, by_caption=by_caption, by_speech=by_speech,
                returns=returns, recovered=recovered, **result)


def scenes(lang):
    voices, refs, probes = script(lang)
    yield "regular", refs, probes
    short = {"ja": ["えっ？", "そうです。", "うん。", "待って。", "本当？", "はい！", "誰？", "ここ。"],
             "ko": ["뭐?", "그래요.", "네.", "잠깐.", "정말?", "맞아.", "누구?", "여기."]}
    first, second, third = voices
    outside = list(dict.fromkeys(voice for voice, _ in probes if voice not in voices))
    order = [first, second, first, outside[0], third, second, outside[1], third]
    yield "brief", refs, list(zip(order, short[lang], strict=True))


def run(models, refs, probes):
    audio, times = generate(refs + probes)
    clean, noise = mix(audio)
    # Cover the largest early shift and the player's four-second last row.
    audio = np.pad(clean + noise, (RATE, 4 * RATE))
    spans = [(1 + a, 1 + b) for a, b in times.values()]
    confirmed = [v for v, _ in refs]
    truth = [v for v, _ in probes]

    @lru_cache(maxsize=None)
    def feature(a, b):
        return models.extract(audio[round(a * RATE):round(b * RATE)])["speaker"]

    transcript = transcript_spans(spans)
    for offset in (0, -250, 250, -500, 500, -1000, 1000, None):
        for seconds in (0, .75, 1.5, None):
            for cutoff in (.45, .65):
                yield evaluate(spans, feature, confirmed, truth, offset, seconds, cutoff,
                               transcript=transcript if offset is None else None)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", type=Path, default=engine.MODELS)
    engine.MODELS = parser.parse_args().models
    models = Models()
    for language in ("ja", "ko"):
        for case, references, queries in scenes(language):
            for row in run(models, references, queries):
                print(json.dumps(dict(language=language, case=case, **row)), flush=True)
