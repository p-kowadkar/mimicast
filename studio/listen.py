"""Hears dialogue that has no captions: who speaks when, in which language, and what they say.

Sound arrives in overlapping windows. A single moving edge separates what has been turned into lines
from what hasn't, so no word can be used twice, however often its sound is looked at.
"""
import math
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
SCRIPT = {"ja": "[ぁ-ヿ㐀-鿿]", "ko": "[가-힣]", "en": "[A-Za-z]", "zh": "[㐀-鿿]"}
# Korean endings that never start a word. The recognizer writes most single syllables with a space in front.
END = r"(?=[\s.,?!。？]|$)"
ENDINGS = re.compile(rf"[었았였겠]|[어여아](요|서|도|야)?{END}|어요|요{END}|[를을은는에]{END}|에서{END}")
# How often the recognizer gives a line each name. It takes nearly a third of Korean for Japanese, never the reverse.
CALLED = {code: {name: .94 if name == code else .02 for name in LANGUAGES} for code in LANGUAGES}
CALLED["ko"] = {"ko": .5, "ja": .3, "zh": .15, "en": .05}
# How much of the background to leave in, and how much room to give both ends. No single way of cutting a
# line suits every voice, and separation damages some sounds that the full mix still has.
CLEAR = .8  # takes less alike than this may be in another language
TAKES = ((0, .08), (0, .15), (0, .3), (.5, .15), (1, .3))


def tidy(text):
    """The recognizer spaces out Japanese and Chinese, which don't use spaces."""
    text = re.sub(r"\s+", " ", text).strip()
    return re.sub(rf"(?<={WIDE}) (?={WIDE})", "", text)


def written(text, language):
    """The letters are better evidence than the recognizer's own guess, even when it was told a language."""
    hangul, kana = len(re.findall("[가-힣]", text)), len(re.findall("[ぁ-ヿ]", text))
    return "ko" if hangul > kana else "ja" if kana else language


def letters(text):
    return re.sub(r"[\W_]", "", text).lower()


def distance(a, b):
    """How many letters to change, add or remove."""
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        last, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            last, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, last + (x != y))
    return row[-1]


def agreed(texts):
    """Which reading is closest to all the others, and how alike they are from 0 to 1."""
    texts = [letters(t) for t in texts]
    apart = [sum(distance(a, b) for b in texts) for a in texts]
    pairs = len(texts) * (len(texts) - 1)
    return apart.index(min(apart)), 1 - sum(apart) / pairs / max(1, *map(len, texts)) if pairs else 1


def spaced(tokens):
    """Korean needs its spaces to be understood, except the ones inside words."""
    return [t[1:] if t[:1] == " " and ENDINGS.match("".join(tokens[i:])[1:]) else t for i, t in enumerate(tokens)]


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
        # All of them, and each used once, because either takes long enough to make a line late.
        self.loaded = {code: self.load(code) for code in ("auto", *LANGUAGES)}
        hum = .05 * np.sin(np.arange(6 * RATE) * .02, dtype=np.float32)
        self.segments(hum)
        for code in ("", *LANGUAGES):
            self.words(hum[:2 * RATE], code)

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
            recognizer = self.loaded[language or "auto"]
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
        # How likely each language is to be the one being spoken now. Chinese is short Korean's usual disguise.
        self.odds = {code: 1 / len(LANGUAGES) if code != "zh" else .04 for code in LANGUAGES}
        self.settled = ""
        self.restart(0)

    def restart(self, at):
        self.edge = at

    def language(self):
        """The language being spoken, or nothing before the first line."""
        return self.told or self.settled

    def read(self, takes, language):
        """Every take, read in one language."""
        return [{**self.ears.words(pcm, language), "began": began} for pcm, began in takes]

    def weigh(self, guesses, said):
        """How well each language fits one line.

        In the wrong language the takes disagree with each other, or come out in letters it doesn't use.
        """
        fit = {}
        for code, results in said.items():
            texts = [letters("".join(r["tokens"])) for r in results]
            own = sum(len(re.findall(SCRIPT[code], t)) / max(1, len(t)) for t in texts) / len(texts)
            fit[code] = (agreed(texts)[1] * own) ** 2
        total = sum(fit.values()) or 1
        named = [g for g in guesses if g in LANGUAGES]
        return {code: (fit[code] / total + .02) * math.prod(CALLED[code][g] for g in named) ** (.5 / len(guesses)) for code in said}

    def follow(self, fits, seconds):
        """One line can mislead, so it's judged together with the ones before. Shows rarely change language."""
        others = len(LANGUAGES) - 1
        odds = {code: (.9 * p + .1 * (1 - p) / others) * fits[code] ** min(1, seconds / 1.5) for code, p in self.odds.items()}
        self.odds = {code: p / sum(odds.values()) for code, p in odds.items()}
        self.settled = max(self.odds, key=self.odds.get)

    def words(self, takes, seconds):
        """One line from several takes, in the language it's most likely in."""
        code = self.language()
        results = self.read(takes, code) if code else []
        if not self.told:
            guess = self.ears.words(takes[0][0])["language"]
            if code and guess == code and agreed(["".join(r["tokens"]) for r in results])[1] >= CLEAR:
                self.follow({c: 1 if c == code else .02 for c in LANGUAGES}, seconds)
            else:
                few, rest = takes[::2], takes[1::2]  # enough to tell languages apart
                said = {c: results[::2] if c == code else self.read(few, c) for c in LANGUAGES}
                self.follow(self.weigh([guess, *(self.ears.words(pcm)["language"] for pcm, _ in few[1:])], said), seconds)
                if self.settled != code:
                    code = self.settled
                    results = said[code] + self.read(rest, code)
        fitting = [r for r in results if r["language"] == code] or results
        result = fitting[agreed(["".join(r["tokens"]) for r in fitting])[0]]
        if result["language"] == "ko":
            result["tokens"] = spaced(result["tokens"])
        return result

    def listen(self, sound, start, over=False, mixed=None):
        """New lines in `sound`, which begins at sample `start`. Returns [{start, end, text, ...}] in samples.

        `mixed` is the same stretch before the background was taken out.
        """
        origin = max(self.edge, start)
        fresh = sound[origin - start:]
        full = None if mixed is None else mixed[origin - start:]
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
            takes = []
            for share, room in TAKES:
                if share and full is None:
                    continue
                x = round(max(last, a - room) * RATE)
                y = round(min(len(fresh) / RATE, b + room, max(b, after[0])) * RATE)
                pcm = fresh[x:y] if not share else (1 - share) * fresh[x:y] + share * full[x:y]
                takes.append((pcm, x / RATE))
            last = b
            if b - a < SHORT or np.sqrt(np.mean(takes[0][0] ** 2)) < FAINT:
                continue
            result = self.words(takes, b - a)
            if result["event"] in SOUNDS or result["language"] not in LANGUAGES:
                continue
            pieces = cut(result["tokens"], [t + result["began"] - a for t in result["times"]], a, b)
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
