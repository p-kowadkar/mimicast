"""Hears dialogue that has no captions: who speaks when, in which language, and what they say.

Sound arrives in overlapping windows. A single moving edge separates what has been turned into lines
from what hasn't, so no word can be used twice, however often its sound is looked at.
"""
import re
import threading

import numpy as np

import shared
from shared import Problem

RATE = 44100
PAUSE = .45  # a turn is over after this much quiet
LONG = 6.0  # seconds, so the dub isn't left waiting for a monologue to end
SHORT = .3
FAINT = 10 ** (-48 / 20)  # what separation leaves behind in a silent scene is below this
LANGUAGES = ("ja", "ko", "en", "zh")
SOUNDS = {"music", "bgm", "applause", "laughter", "cry", "cough", "sneeze", "breath"}
WIDE = r"[぀-ヿ㐀-鿿、。！？]"
STOPS = re.compile(r"[.!?。！？]$")


def tidy(text):
    """The recognizer spaces out Japanese and Chinese, which don't use spaces."""
    text = re.sub(r"\s+", " ", text).strip()
    return re.sub(rf"(?<={WIDE}) (?={WIDE})", "", text)


def written(text, language):
    """The letters are better evidence than the recognizer's own guess, even when it was told a language."""
    hangul, kana = len(re.findall("[가-힣]", text)), len(re.findall("[ぁ-ヿ]", text))
    return "ko" if hangul > kana else "ja" if kana else language


def join(segments, pause=PAUSE):
    """Pieces by one person with only a breath between them are one turn. Nobody talks over anybody."""
    turns = []
    for start, end, who in sorted(segments):
        last = turns[-1] if turns else None
        if last and start < last[1] and who != last[2]:
            start = last[1]  # the first speaker keeps the words both are on
        if end - start < .15:
            continue
        if last and who == last[2] and start - last[1] < pause:
            last[1] = max(last[1], end)
        else:
            turns.append([start, end, who])
    return turns


def breaths(pcm, pause=PAUSE):
    """Stretches of quiet long enough to end a turn, as (start, end) in seconds."""
    step = RATE // 50
    level = np.sqrt(np.mean(pcm[:len(pcm) // step * step].reshape(-1, step) ** 2, axis=1))
    quiet = np.concatenate([[0], level < max(FAINT, .06 * level.max(initial=0)), [0]]).astype(int)
    edges = np.flatnonzero(np.diff(quiet)).reshape(-1, 2) / 50
    return [(a, b) for a, b in edges if b - a >= pause]


def part(segments, gaps):
    """Two similar voices can come back as one. A real pause still separates them."""
    for a, b in gaps:
        segments = [piece for start, end, who in segments for piece in
                    ([(start, a, who), (b, end, who)] if start < a and b < end else [(start, end, who)])]
    return segments


def cut(tokens, times, start, end, most=LONG):
    """Split a long turn where a sentence ends, or else at its longest breath. [(text, start, end)]"""
    pieces, first = [], 0
    while first < len(tokens):
        begin = start if not pieces else start + times[first]
        if end - begin <= most:
            break
        room = [i for i in range(first + 1, len(tokens)) if 1 < start + times[i] - begin <= most]
        if not room:
            break
        ends = [i for i in room if STOPS.search(tokens[i - 1].strip())]
        at = ends[-1] if ends else max(room, key=lambda i: (times[i] - times[i - 1], i))
        pieces.append((tidy("".join(tokens[first:at])), begin, start + times[at]))
        first = at
    if first < len(tokens):
        pieces.append((tidy("".join(tokens[first:])), start if not pieces else start + times[first], end))
    return pieces


class Ears:
    """The prepared local models. Shared by every watch, one question at a time."""

    def __init__(self):
        import sherpa_onnx as sh
        from engine import engine_config, mono16
        self.sh, self.mono16 = sh, mono16
        self.lock = threading.Lock()
        self.diarizer = sh.OfflineSpeakerDiarization(engine_config())
        self.any = self.load("auto")
        self.fixed = (None, None)

    def load(self, language):
        # Reuse the prepared recognizer. Verify this is still current at openrouter.ai/models or the provider's docs.
        return self.sh.OfflineRecognizer.from_sense_voice(
            str(shared.MODELS / "sense.onnx"), str(shared.MODELS / "tokens.txt"),
            num_threads=3, use_itn=True, language=language)

    def segments(self, pcm):
        with self.lock:
            found = self.diarizer.process(self.mono16(pcm)).sort_by_start_time()
            return [(s.start, s.end, s.speaker) for s in found]

    def words(self, pcm, language=""):
        with self.lock:
            if language and self.fixed[0] != language:
                self.fixed = (language, self.load(language))
            recognizer = self.fixed[1] if language else self.any
            stream = recognizer.create_stream()
            stream.accept_waveform(16000, self.mono16(pcm))
            recognizer.decode_stream(stream)
            result = stream.result
        name = lambda tag: tag.strip("<|>").lower()
        return {"tokens": list(result.tokens), "times": list(result.timestamps),
                "language": written(result.text, language or name(result.lang)),
                "emotion": name(result.emotion), "event": name(result.event)}


class Listener:
    """One watch. Everything before `edge` has been dealt with."""

    def __init__(self, ears, language=""):
        if language and language not in LANGUAGES:
            raise Problem(400, "Listening works for Japanese, Korean, English and Chinese. Load captions for other languages.")
        self.ears, self.told = ears, language
        self.heard, self.settled = {}, ""
        self.restart(0)

    def restart(self, at):
        self.edge = at

    def language(self):
        """The show's language, once a few seconds agree. It changes only when another is heard more."""
        total = sum(self.heard.values())
        best = max(self.heard, key=self.heard.get, default="")
        if not self.told and total >= 4 and self.heard[best] >= (.5 if self.settled else .7) * total:
            self.settled = best
        return self.told or self.settled

    def words(self, pcm):
        settled = self.language()
        result = self.ears.words(pcm, self.told)
        seconds = len(pcm) / RATE
        if not self.told and result["language"] in LANGUAGES:
            for code in self.heard:  # what was said lately counts most
                self.heard[code] *= .5 ** (seconds / 15)
            self.heard[result["language"]] = self.heard.get(result["language"], 0) + seconds
        # A short or unclear line is easily taken for another language. A long one may really be in it.
        if settled and result["language"] != settled and seconds < 4:
            again = self.ears.words(pcm, settled)
            if again["language"] == settled:
                result = again
        if result["language"] == "ko":
            # It puts a space before most single syllables, wherever they belong.
            result["tokens"] = [t if len(t.strip()) > 1 else t.strip() for t in result["tokens"]]
        return result

    def listen(self, sound, start, over=False):
        """New lines in `sound`, which begins at sample `start`. Returns [{start, end, text, ...}] in samples."""
        origin = max(self.edge, start)
        fresh = sound[origin - start:]
        end = origin + len(fresh)
        if len(fresh) < SHORT * RATE:
            return []
        lines = []
        turns = []
        if np.abs(fresh).max() >= FAINT:
            found = [(a, min(b, len(fresh) / RATE), who) for a, b, who in self.ears.segments(fresh)]
            turns = join(part(found, breaths(fresh)))
        last = 0  # where the turn before this one ended
        edge = max(origin, end - round(PAUSE * RATE))  # somebody may just have started
        for (a, b, _), after in zip(turns, [*turns[1:], (np.inf,)]):
            done = over or b <= len(fresh) / RATE - PAUSE
            if not done and b - a < LONG:
                edge = min(edge, origin + round(max(last, a - .1) * RATE))
                break
            # A little room on both sides keeps the first and last sounds.
            before, last = max(last, a - .08), b
            pcm = fresh[round(before * RATE):round(min(len(fresh) / RATE, b + .08, max(b, after[0])) * RATE)]
            if b - a < SHORT or np.sqrt(np.mean(pcm ** 2)) < FAINT:
                continue
            result = self.words(pcm)
            if result["event"] in SOUNDS or result["language"] not in LANGUAGES:
                continue
            pieces = cut(result["tokens"], [t + before - a for t in result["times"]], a, b)
            if not done:  # its last sentence is still being said
                edge = origin + round((pieces.pop()[1] if len(pieces) > 1 else b) * RATE)
            for text, x, y in pieces:
                if re.search(r"\w", text) and y > x:
                    lines.append({"start": origin + round(x * RATE), "end": origin + round(y * RATE), "text": text,
                                  "language": result["language"], "emotion": result["emotion"], "event": result["event"]})
            if not done:
                break
        self.edge = max(self.edge, end if over else edge)
        return lines
