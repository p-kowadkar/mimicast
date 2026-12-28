"""Check recognition from earlier explicit labels and viewer corrections only."""
import argparse
import json
from functools import lru_cache
from pathlib import Path

import engine
from continuity import follow
from engine import RATE
from measure import LINES, REPEAT, generate, mix
from profiles import Models, combine, profile


def recognize(spans, feature, labels, edits, observe=1.5, *, cutoff=.45):
    def match(history, sample, new_id):
        return profile(history, sample, None, cutoff=cutoff)  # never turn a stranger into a new reference

    return follow(spans, feature, labels=labels, edits=edits, observe=observe,
                  matcher=match, confirmed_only=True)


def score(truth, answers, speakers, start):
    known = correct = wrong = unseen = false_matches = 0
    for who, predicted in zip(truth[start:], answers[start:], strict=True):
        if who not in speakers:
            unseen += 1
            false_matches += predicted is not None
        else:
            known += 1
            correct += predicted == who
            wrong += predicted is not None and predicted != who
    return dict(known=known, correct=correct, wrong=wrong, unresolved=known - correct - wrong,
                unseen=unseen, false_matches=false_matches)


def script(lang):
    # The same two prompts for each speaker. No test sentence in the references.
    prompts = {"ja": ("明日は雨になるそうです。", "窓を開けてもいいですか？"),
               "ko": ("내일 비가 온다고 합니다.", "창문을 열어도 될까요?")}
    voices = list(dict.fromkeys(voice for voice, _ in LINES[lang]))
    refs = [(voice, text) for text in prompts[lang] for voice in voices]
    strangers = [item for item in REPEAT[lang] if item[0] not in voices]
    return voices, refs, LINES[lang] + strangers


def run(models, lang):
    voices, refs, probes = script(lang)
    lines = refs + probes
    audio, times = generate(lines)
    clean, noise = mix(audio)
    audio = clean + noise
    spans = list(times.values())
    truth = [voice for voice, _ in lines]

    @lru_cache(maxsize=None)
    def features(a, b):
        data = models.extract(audio[round(a * RATE):round(b * RATE)])
        data["combined"] = combine(data["character"], data["speaker"])
        return data

    labels = dict(enumerate(voices))
    for count in (1, 2):
        edits = dict(enumerate(voices, len(voices))) if count == 2 else {}
        for seconds in (.75, 1.5):
            for model in ("speaker", "character", "combined"):
                answers = recognize(spans, lambda a, b: features(a, b)[model], labels, edits, seconds)
                yield dict(language=lang, references=count, seconds=seconds, model=model,
                           **score(truth, answers, set(voices), len(refs)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", type=Path, default=engine.MODELS)
    engine.MODELS = parser.parse_args().models
    models = Models()
    for language in ("ja", "ko"):
        for row in run(models, language):
            print(json.dumps(row), flush=True)
