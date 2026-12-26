"""Works out who says each line, how they say it, and which Sarvam voice suits them.

A chat model reads the script and fills in forms. Everything that must be reliable is plain code:
names written in the captions beat the model's guess, a voice's sex is never compromised, and two
main characters never share a voice.
"""
import json
import re
from bisect import bisect_left, bisect_right
from concurrent.futures import ThreadPoolExecutor
from itertools import accumulate

CHUNK = 50        # lines labelled per request
AROUND = 8        # lines of context shown on each side of a chunk
MOST_CHARACTERS = 14
MAN, WOMAN = "M", "F"

# How each mood changes the settings Bulbul accepts. `end` swaps a final full stop, because punctuation
# steers the delivery too. An entry in config.json's "moods" replaces the one here; it may also hold
# `before`, text to put in front of each sentence.
MOODS = {
    "neutral": {},
    "happy": {"pace": 1.06, "pitch": 0.06, "loudness": 1.15, "temperature": 0.8},
    "excited": {"pace": 1.14, "pitch": 0.1, "loudness": 1.4, "temperature": 0.9, "end": "!"},
    "sad": {"pace": 0.87, "pitch": -0.06, "loudness": 0.8, "temperature": 0.7, "end": "..."},
    "angry": {"pace": 1.1, "pitch": 0.03, "loudness": 1.6, "temperature": 0.9, "end": "!"},
    "shouting": {"pace": 1.08, "pitch": 0.12, "loudness": 2.1, "temperature": 0.9, "end": "!"},
    "scared": {"pace": 1.15, "pitch": 0.1, "loudness": 1.0, "temperature": 0.9},
    "whisper": {"pace": 0.92, "pitch": -0.04, "loudness": 0.5, "temperature": 0.6},
    "sarcastic": {"pace": 0.93, "pitch": -0.03, "loudness": 1.0, "temperature": 0.8},
}
SOUND = "sound"   # a grunt, laugh or scream with no words: the original actor does it better

# ---- the voices ----------------------------------------------------------------------------

# Bulbul v3 speaks every language with the same names. Male and female are Sarvam's own lists.
V3 = {
    MAN: "shubh aditya rahul rohan amit dev ratan varun manan sumit kabir aayan ashutosh advait anand "
         "tarun sunny mani gokul vijay mohit rehan soham".split(),
    WOMAN: "ritu priya neha pooja simran kavya ishita shreya roopa tanya shruti suhani kavitha rupali".split(),
}
# Bulbul v4 Flash, English. An ID is name_language_style, and one name can have several styles.
V4_ENGLISH = """
aditi_en_stories amelia_en_conversational aparna_en_companion aparna_en_edtech ashwin_en_sports
chandrika_en_stories dev_en_conversational dev_en_recovery deven_en_conversation girish_en_documentary
ishita_en_customer ishita_en_social ishita_en_stories kalpit_en_edtech nachiket_en_ads neha_en_customer
neha_en_latenight nupur_en_kids ojas_en_social payal_en_edtech ritu_en_edtech ritu_en_latenight ritu_en_reels
rohan_en_recovery roopa_en_conversational rustom_en_suspense sanchita_en_companion sanchita_en_market
sanchita_en_social sarang_en_narration shabana_en_edtech shalini_en_companion shubh_en_ads
shubh_en_audiobook shubh_en_recovery simran_en_conversation simran_en_sales simran_en_therapist
sophia_en_conversational sunny_en_social varun_en_ads varun_en_suspense zarina_en_conversation
""".split()
# Sarvam's v4 guide says these are female or male. The rest are measured before they're used.
KNOWN = {**{n: sex for sex, names in V3.items() for n in names},
         "aparna": WOMAN, "sanchita": WOMAN, "zarina": WOMAN}
# What a style name suggests: softness and energy, 1 to 5. A starting guess, not a measurement.
STYLES = {
    "companion": (5, 2), "therapist": (5, 1), "latenight": (5, 1), "stories": (4, 3), "kids": (4, 5),
    "conversational": (3, 3), "conversation": (3, 3), "customer": (4, 3), "narration": (3, 2),
    "audiobook": (3, 3), "documentary": (2, 2), "edtech": (3, 3), "market": (2, 4), "ads": (2, 4),
    "social": (2, 4), "reels": (2, 5), "sales": (1, 4), "recovery": (1, 3), "sports": (1, 5),
    "suspense": (1, 3),
}
SAMPLE = "I told you I would come back, and here I am. Now, shall we begin?"


def roster_name(model, language):
    """Which list of voices fits this model and language, or None when there isn't one."""
    if model.startswith("bulbul:v3"):
        return "v3"
    return "v4-en" if language.lower().startswith("en") else None


def roster(name, measured):
    """Every usable voice: { id, name, sex, depth, softness, energy }. `measured` maps an ID to its pitch in hertz."""
    ids = V4_ENGLISH if name == "v4-en" else V3[MAN] + V3[WOMAN] if name == "v3" else []
    voices = []
    for voice in ids:
        first, _, style = voice.partition("_en_")
        hertz = measured.get(voice)
        sex = KNOWN.get(first) or (None if not hertz else MAN if hertz < 160 else WOMAN)
        if not sex:
            continue
        softness, energy = STYLES.get(style, (3, 3))
        voices.append({"id": voice, "name": first, "sex": sex, "softness": softness, "energy": energy,
                       "hertz": hertz, "depth": 5 if first == "varun" else 3})
    for sex in (MAN, WOMAN):  # depth from the deepest to the lightest voice of the same sex
        same = sorted((v for v in voices if v["sex"] == sex and v["hertz"]), key=lambda v: v["hertz"])
        for place, voice in enumerate(same):
            voice["depth"] = round(5 - 4 * place / max(1, len(same) - 1), 1)
    return voices


def pitch_of(samples, rate):
    """The usual pitch of a voice in hertz, from 16-bit samples. None if there's nothing to measure."""
    step = max(1, rate // 6000)
    signal = samples[::step]
    rate = rate / step
    size, found = int(rate * 0.05), []
    low, high = int(rate / 400), int(rate / 70)
    loudest = max((abs(s) for s in signal), default=0)
    span = len(signal) - size - high
    for start in range(0, span, max(int(rate * 0.06), span // 30)):  # thirty looks are plenty
        frame = signal[start:start + size]
        if max(abs(s) for s in frame) < loudest * 0.25:
            continue
        energy = sum(s * s for s in frame) or 1
        scores = []
        for lag in range(low, high):
            other = signal[start + lag:start + lag + size]
            power = sum(s * s for s in other) or 1
            scores.append(sum(a * b for a, b in zip(frame, other)) / (energy * power) ** 0.5)
        best = max(scores)
        if best > 0.6:  # the shortest lag that fits nearly as well, or a low octave wins by chance
            lag = next(i for i, s in enumerate(scores)
                       if s > best * 0.92 and s >= scores[max(0, i - 1)] and s >= scores[min(len(scores) - 1, i + 1)])
            found.append(rate / (low + lag))
    return round(sorted(found)[len(found) // 2], 1) if len(found) >= 3 else None


def assign(characters, voices, kept):
    """Gives each character a voice. `kept` maps a character's name to a voice already locked for the series.

    Characters come most talkative first. Main ones never share a name; small parts may have to.
    """
    used, chosen = {}, {}
    by_id = {v["id"]: v for v in voices}
    for who in characters:
        lock = kept.get(who["name"])
        if lock and lock.get("speaker"):
            chosen[who["id"]] = lock
            if lock["speaker"] in by_id:
                first = by_id[lock["speaker"]]["name"]
                used[first] = used.get(first, 0) + 1
    for who in characters:
        if who["id"] in chosen:
            continue
        fits = [v for v in voices if who["sex"] in (v["sex"], None)]
        if not fits:
            continue

        def cost(voice):
            score = 2.5 * abs(voice["depth"] - who["depth"]) + 2 * abs(voice["softness"] - who["softness"])
            score += abs(voice["energy"] - who["energy"])
            if who["age"] == "child":
                score += 3 * voice["depth"] - (6 if "kids" in voice["id"] else 0)
            return (used.get(voice["name"], 0), score, voice["id"])

        best = min(fits, key=cost)
        times = used.get(best["name"], 0)
        used[best["name"]] = times + 1
        # Forced to share: shift the pitch, so the two at least don't sound the same.
        shift = 0 if not times else (0.09 if times % 2 else -0.09) * ((times + 1) // 2)
        chosen[who["id"]] = {"speaker": best["id"], "pitch": round(max(-0.2, min(0.2, shift)), 2)}
    return chosen


# ---- reading the script ----------------------------------------------------------------------

LABEL = re.compile(r"[（(\[【]\s*([^）)\]】]{1,24}?)\s*[）)\]】]")


def align(lines, original):
    """For each dubbed line, the original captions heard under it."""
    # A long caption may still be playing after several shorter ones have ended.
    ends = list(accumulate((cue["end"] for cue in original), max))
    starts = [cue["start"] for cue in original]
    ordered = starts == sorted(starts)
    under = {}
    for line in lines:
        heard = []
        first = bisect_right(ends, line["start"])
        last = bisect_left(starts, line["end"]) if ordered else len(original)
        for index in range(first, last):
            cue = original[index]
            shared = min(line["end"], cue["end"]) - max(line["start"], cue["start"])
            if shared > 0.25 * min(line["end"] - line["start"], cue["end"] - cue["start"]) and shared > 0:
                heard.append(cue["text"])
        under[line["index"]] = heard
    return under


def named_in_captions(under, characters):
    """Lines whose speaker is written in the captions, like （アカネ） or [Akane]. One clear name only."""
    owner = {}
    for who in characters:
        for alias in [who["name"], *who["aliases"]]:
            owner.setdefault(alias.strip().lower(), who["id"])
    found = {}
    for index, heard in under.items():
        ids = [owner.get(label.strip().lower()) for text in heard for label in LABEL.findall(text)]
        ids = {i for i in ids if i}
        # A label covers its own caption only, so the line has to sit on that caption alone.
        if len(ids) == 1 and len(heard) == 1:
            found[index] = ids.pop()
    return found


def read_json(text):
    """The first JSON object in a reply, even with words or code fences around it."""
    decoder = json.JSONDecoder()
    for match in re.finditer(r"\{", text):
        try:
            value, _ = decoder.raw_decode(text[match.start():])
        except ValueError:
            continue
        if isinstance(value, dict):
            return value
    raise ValueError("no JSON in the reply")


def scale(value, default=3):
    try:
        return max(1, min(5, float(value)))
    except (TypeError, ValueError):
        return default


CAST_PROMPT = """You are the casting director for a dub. Below is the script of one video, taken from its captions. \
Each row is: line number | dubbed line | what the original actor says at that moment, if known. \
A name in brackets at the start of the original, like （アカネ）, is the speaker. Brackets can also hold a sound effect; ignore those.

List everyone who speaks, the most talkative first, {most} at most. Work out who is who from names people call each other, \
speaker labels, job titles, and how each person talks. The original language often shows whether someone is male or female, \
through pronouns and sentence endings (in Japanese, 俺 or 僕 and だぜ against あたし and わよ). \
If you know this show, use what you know about its characters.

Reply with JSON only:
{{"series": "name of the show, without the episode", "characters": [{{"name": "short name in English letters", \
"aliases": ["every other way the script names them, in any script"], "sex": "male, female or unknown", \
"age": "child, young, adult or old", "depth": 1-5, "softness": 1-5, "energy": 1-5}}]}}
depth 5 is a very deep voice for their sex, softness 5 is very gentle, energy 5 is very lively. Spread the scores out: \
these numbers pick the voices, so characters who sound different need different numbers.
{known}
Title: {title}
Channel: {channel}

{script}"""

LABEL_PROMPT = """You are directing a dub. For each line between the two marks, say who speaks it and in what mood.

Characters:
{cast}
Use {man} for a man and {woman} for a woman who isn't on this list.

Moods: {moods}, {sound}.
- Use "{sound}" only when the line is just a noise with no real words, like a scream, a laugh, a grunt or an animal.
- Choose the mood from what is happening in the scene, not only from the words. Use neutral when nothing stands out.
- Speakers usually take turns. A question is mostly answered by somebody else, and someone called by name is mostly not the speaker.

Reply with one row per line and nothing else, as: line number|character number|mood

Each row of the script is: line number | dubbed line | what the original actor says, if known.
{before}
=== LABEL THESE ===
{script}
=== STOP ===
{after}"""


def script_rows(lines, under):
    rows = []
    for line in lines:
        heard = " ".join(under.get(line["index"], []))[:160]
        rows.append(f"{line['index'] + 1} | {line['text'][:240]}" + (f" | {heard}" if heard else ""))
    return "\n".join(rows)


def read_characters(reply):
    data = read_json(reply)
    characters, seen = [], set()
    for entry in data.get("characters") or []:
        name = str(entry.get("name") or "").strip()[:40] if isinstance(entry, dict) else ""
        if not name or name.lower() in seen:
            continue
        seen.add(name.lower())
        aliases = entry.get("aliases") if isinstance(entry.get("aliases"), list) else []
        sex = str(entry.get("sex", "")).lower()
        characters.append({
            "id": str(len(characters) + 1), "name": name, "aliases": [str(a)[:40] for a in aliases if str(a).strip()][:10],
            "sex": WOMAN if sex.startswith("f") else MAN if sex.startswith("m") else None,
            "age": entry.get("age") if entry.get("age") in ("child", "young", "adult", "old") else "adult",
            "depth": scale(entry.get("depth")), "softness": scale(entry.get("softness")), "energy": scale(entry.get("energy")),
        })
        if len(characters) == MOST_CHARACTERS:
            break
    if not characters:
        raise ValueError("the model found nobody in the script")
    return str(data.get("series") or "").strip()[:80], characters


def extras():
    """People without a name. Their voices come last, from whatever is left."""
    plain = {"aliases": [], "age": "adult", "depth": 3, "softness": 3, "energy": 3}
    return [{"id": MAN, "name": "Another man", "sex": MAN, **plain}, {"id": WOMAN, "name": "Another woman", "sex": WOMAN, **plain}]


def read_labels(reply, wanted, ids):
    labels = {}
    for number, who, mood in re.findall(r"^\W*(\d+)\s*\|\s*(\w+)\s*\|\s*([A-Za-z]+)", reply, re.M):
        index, who, mood = int(number) - 1, who.upper(), mood.lower()
        if index in wanted and who in ids:
            labels[index] = [who, mood if mood in MOODS or mood == SOUND else "neutral"]
    return labels


def read_script(ask, lines, original, title, channel, known, progress=lambda text: None):
    """Returns (series, characters, labels). `ask(prompt, max_tokens)` is one call to the chat model."""
    under = align(lines, original)
    progress("Reading the script")
    familiar = ""
    if known:
        familiar = ("\nEarlier videos on this channel had these series and characters. If this is one of them, use exactly "
                    "the same series name and the same character names:\n"
                    + "\n".join(f"- {series}: {', '.join(names)}" for series, names in known.items()) + "\n")
    series, characters = read_characters(ask(CAST_PROMPT.format(
        most=MOST_CHARACTERS, known=familiar, title=title, channel=channel, script=script_rows(lines, under)), 4000))

    people = characters + extras()
    ids = {p["id"] for p in people}
    cast = "\n".join(f"{c['id']}. {c['name']}" + (f" ({', '.join(c['aliases'])})" if c["aliases"] else "")
                     + f", {({MAN: 'male', WOMAN: 'female'}).get(c['sex'], 'sex unknown')}, {c['age']}" for c in characters)
    progress("Working out who says what")

    def label(chunk):
        first, last = lines.index(chunk[0]), lines.index(chunk[-1])
        wanted = {line["index"] for line in chunk}
        before, after = lines[max(0, first - AROUND):first], lines[last + 1:last + 1 + AROUND]
        return read_labels(ask(LABEL_PROMPT.format(
            cast=cast, man=MAN, woman=WOMAN, moods=", ".join(MOODS), sound=SOUND,
            before="Earlier, for context:\n" + script_rows(before, under) if before else "",
            script=script_rows(chunk, under),
            after="Later, for context:\n" + script_rows(after, under) if after else ""), 3000), wanted, ids)

    chunks = [lines[i:i + CHUNK] for i in range(0, len(lines), CHUNK)]
    labels = {}
    with ThreadPoolExecutor(4) as pool:
        for part in pool.map(label, chunks):
            labels.update(part)
    missing = [line for line in lines if line["index"] not in labels]
    if len(missing) > len(lines) / 2:
        raise ValueError("the model labelled too few lines")
    for i in range(0, len(missing), CHUNK):  # one more go at any it skipped
        labels.update(label(missing[i:i + CHUNK]))
    named = named_in_captions(under, characters)
    last = characters[0]["id"]
    for line in lines:
        index = line["index"]
        who, mood = labels.get(index, [last, "neutral"])
        labels[index] = [named.get(index, who), mood]
        last = labels[index][0]
    return series, people, labels


# ---- turning a mood into a request -------------------------------------------------------------

def perform(text, mood, moods, extra, shift=0.0):
    """The text and the settings for one line. `extra` holds the settings from config.json."""
    act = {**MOODS, **moods}.get(mood) or {}
    settings = dict(extra)
    settings["pace"] = extra.get("pace", 1.0) * act.get("pace", 1.0)
    settings["pitch"] = extra.get("pitch", 0.0) + act.get("pitch", 0.0) + shift
    settings["loudness"] = extra.get("loudness", 1.0) * act.get("loudness", 1.0)
    if "temperature" in act:
        settings["temperature"] = act["temperature"]
    for name, low, high, usual in (("pace", 0.5, 2, 1), ("pitch", -0.5, 0.5, 0), ("loudness", 0.1, 2.5, 1)):
        settings[name] = round(max(low, min(high, settings[name])), 2)
        if settings[name] == usual and name not in extra:
            del settings[name]
    if act.get("end") and text.endswith(".") and not text.endswith(".."):
        text = text[:-1] + act["end"]
    if act.get("before"):
        text = " ".join(act["before"] + part for part in re.split(r"(?<=[.!?…])\s+", text) if part)
    return text, settings
