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
# The recognizer writes most single Korean syllables with a space in front, so its spaces only count where
# the grammar allows a new word. Endings, particles and forms of "to be" belong to the word before.
END = r"(?=[\s.,?!。？]|$)"
ENDINGS = re.compile(rf"[었았였겠]|[어여아](요|서|도|야)?{END}|어요|[를을은는에]{END}|(에서|에게|한테|께)(서|도|는)?{END}"
                     rf"|(요|네요|세요|나요|예요|이에요|에요|이야|이네요?|이죠|입니다|습니다|거든요?|잖아요?|는데요?|인데요?|니까요?)"
                     rf"{END}|(까지|부터|처럼|조차|마저|밖에|만은|만이|만을|만요|으로|이나|이랑|지만|면서|게요|래요|군요|구나){END}")
# Part of the word before only when that word allows it: 지다 after 아 or 어, a guess with 지도, and 하다 after a noun.
FADED, MAYBE = re.compile(r"[졌져]"), re.compile("지도 [모몰]")
DOES = re.compile(r"(해|했|합|하는|하지|하네|하고|하세|할[게까래])")
THINGS = re.compile("[것거게건걸수때적줄데지]")  # "the one that", after any verb
NOT_NOUN = re.compile("([이히게를을은는도만에서로지고면요야가데시리저]|지금|오늘|내일|어제|혼자|계속|잘못|매일|모두|전부|항상|자주|너무|조금|"
                      "그냥|아직|이제|벌써|뭐라|어떻|그렇|이렇|아무|무엇|함께|절대)$")
LEFTOVER = re.compile(rf"[라-맇][가를는은도에와의]?{END}")  # native words don't start with this letter
CALLS = set("아어")  # a word of their own only at the start
# Syllables that are often a whole word. Any other one left alone is the start of the next word.
ALONE = set("둘셋넷이그저나너내네제난넌전날널걔얘쟤누뭐뭘왜응예아어오야자음와참안못더좀잘다또꼭곧늘막딱꽤푹쭉덜훨한두세몇첫새온각매총맨옛별일삼사육칠"
            "팔구십백천만것거게건걸때데줄수적번개명분씨년월시초살층원권장대잔병벌쌍척뿐채듯지중후말쪽곳점간가봐해줘써타서켜꺼돼둬춰쳐놔떼빼깨뛰"
            "갈올본볼할된될쓴쓸산탄탈든들선설큰클긴길먼물불집밥차책눈손발배꿈돈몸맘옷문방밤낮빛달비강돌땅꽃풀소닭쥐뱀곰술빵떡국죽약칼활끈벽뒤앞옆"
            "위밑밖속겉끝곁힘피뼈털코귀입목턱등땀숨형남딸님왕신법죄글곡춤답면공컵금은철봄잠빚값짐짝편팀반역섬절탑껌펜")
# How often the recognizer gives a line each name. It takes nearly a third of Korean for Japanese, never the reverse.
CALLED = {code: {name: .94 if name == code else .02 for name in LANGUAGES} for code in LANGUAGES}
CALLED["ko"] = {"ko": .5, "ja": .3, "zh": .15, "en": .05}
CLEAR = .8  # takes less alike than this may be in another language
# How much of the background to leave in, how much room to give both ends, and how fast to play it. No single
# way of cutting a line suits every voice, and separation damages some sounds that the full mix still has.
TAKES = ((0, .1, 1), (.5, .18, 1), (0, .18, .88), (0, .18, 1.06), (.5, .18, .94))
WIDTH = 8  # readings to consider from each take
FRAME = .06  # seconds between the recognizer's guesses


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
    kept, word = [], ""  # what has been written since the last space
    for i, token in enumerate(tokens):
        if token[:1] == " " and word:
            rest = "".join(tokens[i:])[1:]
            first = not re.search("[가-힣].*[ .,?!]", "".join(kept))
            lonely = re.fullmatch("[가-힣]", word) and (
                word not in ALONE and not THINGS.match(rest) or word in CALLS and not first)
            if (lonely and re.match("[가-힣]", rest)
                    or ENDINGS.match(rest) and not (rest[0] in "어여아" and re.search("[를을은는에]$", word))
                    or FADED.match(rest) and re.search("[아어여]$", word) or MAYBE.match(rest) or LEFTOVER.match(rest)
                    or DOES.match(rest) and re.search("[가-힣]{2}$", word) and not NOT_NOUN.search(word)):
                token = token[1:]
        kept.append(token)
        word = (word + token).rpartition(" ")[2]
    return kept


def once(tokens, times):
    """The same sound can come out twice in a row, as two spellings with nothing between them."""
    kept = []
    for token, time in zip(tokens, times):
        text = token.strip()
        if kept and time - kept[-1][1] < 1.5 * FRAME and re.match("[가-힣]", text):
            before = kept[-1][0].strip()
            if before.endswith(text):
                kept[-1] = (kept[-1][0], time)
                continue
            if before and text.startswith(before):
                token = " " * kept.pop()[0].startswith(" ") + text
        kept.append((token, time))
    return [t for t, _ in kept], [at for _, at in kept]


def readings(scores, width=WIDTH, few=6):
    """The likeliest token sequences in one take, given log scores as (frames, tokens). Token 0 is a pause."""
    beams = {(): (0., -np.inf)}  # sequence -> how likely, ending in a pause or in its last token
    ranked = np.argpartition(-scores, few, axis=1)[:, :few]
    for row, best in zip(scores, ranked):
        steps = [(int(k), float(row[k])) for k in {0, *best.tolist()} if k == 0 or row[k] > row[best].max() - 8]
        found = {}
        for said, (paused, voiced) in beams.items():
            either = np.logaddexp(paused, voiced)
            for k, score in steps:
                repeat = said and said[-1] == k
                for longer, at, odds in ((said, 0, either),) if not k else (
                        ((said, 1, voiced), (said + (k,), 1, paused)) if repeat else ((said + (k,), 1, either),)):
                    now = found.setdefault(longer, [-np.inf, -np.inf])
                    now[at] = np.logaddexp(now[at], odds + score)
        beams = dict(sorted(found.items(), key=lambda b: -np.logaddexp(*b[1]))[:width])
    return list(beams)


def lattice(said):
    """The tokens with an optional pause around each, and which pauses can't be skipped."""
    states = np.zeros(2 * len(said) + 1, int)
    states[1::2] = said
    skip = np.zeros(len(states), bool)
    skip[3::2] = states[3::2] != states[1:-2:2]
    return states, skip


def likelihood(scores, said):
    """How likely one take makes a sequence, however its tokens are timed."""
    states, skip = lattice(said)
    odds = np.full(len(states), -np.inf)
    odds[:2] = scores[0, states[:2]]
    for row in scores[1:]:
        ahead = np.logaddexp(odds, np.concatenate([[-np.inf], odds[:-1]]))
        ahead[2:] = np.where(skip[2:], np.logaddexp(ahead[2:], odds[:-2]), ahead[2:])
        odds = ahead + row[states]
    return float(np.logaddexp.reduce(odds[-2:]))


def timed(scores, said):
    """The frame where each token starts."""
    states, skip = lattice(said)
    odds = np.full(len(states), -np.inf)
    odds[:2] = scores[0, states[:2]]
    back = []
    for row in scores[1:]:
        ways = np.stack([odds, np.concatenate([[-np.inf], odds[:-1]]),
                         np.where(skip, np.concatenate([[-np.inf] * 2, odds])[:len(odds)], -np.inf)])
        back.append(ways.argmax(axis=0))
        odds = ways.max(axis=0) + row[states]
    at = len(states) - 1 - (len(states) > 1 and odds[-2] > odds[-1])
    path = [at]
    for step in reversed(back):
        at -= step[at]
        path.append(at)
    first = {}
    for frame, at in enumerate(reversed(path)):
        first.setdefault(at, frame)
    return [first.get(2 * i + 1, 0) for i in range(len(said))]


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


class Recognizer:
    """The prepared SenseVoice model, with its scores as well as its words. One copy reads every language."""

    def __init__(self):
        import onnxruntime as ort
        ort.disable_telemetry_events()  # nothing about a watch leaves this computer
        options = ort.SessionOptions()
        options.intra_op_num_threads = 4
        # Reuse the prepared recognizer. Verify this is still current at openrouter.ai/models or the provider's docs.
        self.model = ort.InferenceSession(str(shared.MODELS / "sense.onnx"), options, providers=["CPUExecutionProvider"])
        about = self.model.get_modelmeta().custom_metadata_map
        self.codes = {code: int(about[f"lang_{code or 'auto'}"]) for code in ("", *LANGUAGES)}
        self.styled = int(about["with_itn"])  # punctuation and digits
        self.shift, self.scale = (np.array(about[k].split(","), np.float32) for k in ("neg_mean", "inv_stddev"))
        with open(shared.MODELS / "tokens.txt", encoding="utf-8") as file:
            self.tokens = [line.rpartition(" ")[0].replace("▁", " ") for line in file.read().split("\n") if line]
        # Letters another language would use. They're only ruled out once the language is known.
        self.foreign = {code: np.array([i for i, t in enumerate(self.tokens) if re.search(other, t)])
                        for code, other in {"ja": "[가-힣]", "ko": "[ぁ-ヿ㐀-鿿]", "en": "[가-힣ぁ-ヿ㐀-鿿]", "zh": "[가-힣ぁ-ヿ]"}.items()}
        edges = np.linspace(*(1127 * np.log(1 + hz / 700) for hz in (20, 7600)), 82)
        bins = 1127 * np.log(1 + np.arange(256) * 16000 / 512 / 700)
        low, middle, high = edges[:-2, None], edges[1:-1, None], edges[2:, None]
        self.bank = np.clip(np.minimum((bins - low) / (middle - low), (high - bins) / (high - middle)), 0, None)
        self.taper = np.hamming(400)

    def features(self, mono):
        """80 mel bands every 10 ms, stacked seven deep every 60 ms, as the model was trained."""
        count = (len(mono) + 80) // 160
        at = np.arange(count)[:, None] * 160 - 120 + np.arange(400)
        at = np.where(at < 0, -at - 1, at)
        at = np.where(at >= len(mono), 2 * len(mono) - 1 - at, at)
        frames = mono[at].astype(np.float64) * 32768
        frames -= frames.mean(axis=1, keepdims=True)
        frames = np.concatenate([frames[:, :1] * .03, frames[:, 1:] - .97 * frames[:, :-1]], axis=1) * self.taper
        power = np.abs(np.fft.rfft(frames, 512)[:, :256]) ** 2
        mel = np.log(np.maximum(power @ self.bank.T, 1.2e-7)).astype(np.float32)
        mel = np.concatenate([np.repeat(mel[:1], 3, axis=0), mel])
        stacks = np.arange((count + 5) // 6)[:, None] * 6 + np.arange(7)
        return (mel[np.minimum(stacks, len(mel) - 1)].reshape(len(stacks), -1) + self.shift) * self.scale

    def scores(self, sounds, languages):
        """Log scores for each sound: four frames about the whole line, then one for every 60 ms."""
        features = [self.features(s) for s in sounds]
        batch = np.zeros((len(features), max(map(len, features)), len(self.shift)), np.float32)
        for row, f in zip(batch, features):
            row[:len(f)] = f
        whole = lambda values: np.array(values, np.int32)
        [out] = self.model.run(None, {"x": batch, "x_length": whole([len(f) for f in features]),
                                      "language": whole([self.codes[c] for c in languages]),
                                      "text_norm": whole([self.styled] * len(features))})
        out -= out.max(axis=2, keepdims=True)
        out -= np.log(np.exp(out).sum(axis=2, keepdims=True))
        return [row[:4 + len(f)] for row, f in zip(out, features)]


class Ears:
    """The prepared local models. Shared by every watch, one question at a time."""

    def __init__(self):
        import sherpa_onnx as sh
        from engine import engine_config, mono16
        self.mono16 = mono16
        self.lock = threading.Lock()
        self.diarizer = sh.OfflineSpeakerDiarization(engine_config())
        self.recognizer = Recognizer()
        hum = .05 * np.sin(np.arange(6 * RATE) * .02, dtype=np.float32)
        self.segments(hum)
        self.words([(hum[:2 * RATE], 1)] * len(TAKES), "ja")

    def segments(self, pcm):
        with self.lock:
            found = self.diarizer.process(self.mono16(pcm)).sort_by_start_time()
            return [(s.start, s.end, s.speaker) for s in found]

    def words(self, takes, *languages):
        """Every (sound, speed), read in each language. {language: [reading]}"""
        from scipy.signal import resample_poly
        with self.lock:
            sounds = [resample_poly(self.mono16(pcm), 100, round(100 * speed)) if speed != 1 else self.mono16(pcm)
                      for pcm, speed in takes]
            scores = self.recognizer.scores(sounds * len(languages), [c for c in languages for _ in sounds])
        found = {}
        for i, row in enumerate(scores):
            best = row[4:].argmax(axis=1)
            text = "".join(self.recognizer.tokens[k] for k, last in zip(best, [0, *best]) if k and k != last)
            language = languages[i // len(sounds)]
            named = self.recognizer.tokens[row[0].argmax()].strip("<|>").lower()
            found.setdefault(language, []).append({"text": text, "scores": row, "language": written(text, language or named)})
        return found

    def settle(self, results, language):
        """One reading from all the takes: of everything any of them suggests, the closest to what they all support."""
        tokens = self.recognizer.tokens
        name = lambda frame: tokens[sum(np.exp(r["scores"][frame]) for r in results).argmax()].strip("<|>").lower()
        takes = [r["scores"][4:] for r in results]
        for take in takes:
            take[:, self.recognizer.foreign[language]] = -99
        said = list(dict.fromkeys(s for take in takes for s in readings(take)))
        odds = np.mean([[likelihood(take, s) for s in said] for take in takes], axis=0)
        odds -= odds.max()
        texts = [letters("".join(tokens[k] for k in s)) for s in said]
        weights = {}
        for text, p in zip(texts, np.exp(odds / 2)):
            weights[text] = weights.get(text, 0) + p
        likely = [(t, w) for t, w in weights.items() if w > .01 * max(weights.values())]
        apart = {t: sum(w * distance(t, other) for other, w in likely) for t in weights}
        text = min(apart, key=apart.get)
        best = max((i for i, t in enumerate(texts) if t == text), key=lambda i: odds[i])
        times = [frame * FRAME for frame in timed(takes[0], said[best])]
        words, times = once([tokens[k] for k in said[best]], times)
        return {"tokens": spaced(words) if language == "ko" else words, "times": times, "language": language,
                "emotion": name(1), "event": name(2)}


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

    def weigh(self, guesses, said):
        """How well each language fits one line.

        In the wrong language the takes disagree with each other, or come out in letters it doesn't use.
        """
        fit = {}
        for code, results in said.items():
            texts = [letters(r["text"]) for r in results]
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
        said = self.ears.words(takes, code) if code else {}
        if not self.told:
            [first] = self.ears.words(takes[:1], "")[""]
            if code and first["language"] == code and agreed([r["text"] for r in said[code]])[1] >= CLEAR:
                self.follow({c: 1 if c == code else .02 for c in LANGUAGES}, seconds)
            else:
                few, rest = takes[::2], takes[1::2]  # enough to tell languages apart
                tried = {code: said[code][::2]} if code else {}
                tried.update(self.ears.words(few, *(c for c in LANGUAGES if c != code)))
                more = self.ears.words(few[1:], "")[""] if len(few) > 1 else []
                self.follow(self.weigh([r["language"] for r in (first, *more)], tried), seconds)
                if self.settled != code:
                    code = self.settled
                    said[code] = tried[code] + (self.ears.words(rest, code)[code] if rest else [])
        return self.ears.settle(said[code], code)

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
            for share, room, speed in TAKES:
                if share and full is None:
                    continue
                x = round(max(last, a - room) * RATE)
                y = round(min(len(fresh) / RATE, b + room, max(b, after[0])) * RATE)
                pcm = fresh[x:y] if not share else (1 - share) * fresh[x:y] + share * full[x:y]
                takes.append((pcm, speed))
                began = x / RATE if len(takes) == 1 else began  # words are timed in the first
            last = b
            if b - a < SHORT or np.sqrt(np.mean(takes[0][0] ** 2)) < FAINT:
                continue
            result = self.words(takes, b - a)
            if result["event"] in SOUNDS or result["language"] not in LANGUAGES:
                continue
            pieces = cut(result["tokens"], [t + began - a for t in result["times"]], a, b)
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
