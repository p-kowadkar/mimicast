#!/usr/bin/env python3
"""Blind voice audition for Mimicast. Python 3.9+, no installs.

  export SARVAM_API_KEY=...
  python3 audition.py --check      # one short call, to test the key
  python3 audition.py              # make every clip (safe to re-run)
  python3 audition.py --listen     # blind test: hear a clip, name the mood
  python3 audition.py --score      # results so far

To try other voices as well, list them in private_voices.json beside this file. Git ignores it.
"""
import argparse, base64, json, os, platform, random, subprocess, sys, time
import urllib.error, urllib.request
from pathlib import Path

URL = "https://api.sarvam.ai/text-to-speech"
HERE = Path(__file__).resolve().parent
OUT = HERE / "audition_clips"
ANSWERS = OUT / "answers.json"
PRIVATE = HERE / "private_voices.json"

# The same words in every mood, so only the delivery can give it away.
LINE = "You knew about this all along, and you never said a word to me."
MOODS = ("calm", "angry", "soft")

# How each mood is delivered: speed, pitch and loudness.
LEVERS = {
    "calm": {},
    "angry": {"pace": 1.12, "loudness": 1.6, "pitch": 0.05},
    "soft": {"pace": 0.88, "loudness": 0.7, "pitch": -0.03},
}
VOICES = [
    ("bulbul:v3", {"deep": ["varun"], "soft": ["roopa"], "strong": ["simran"]}),
    ("bulbul:v4-flash", {"deep": ["varun_en_suspense"], "soft": ["neha_en_latenight"],
                         "strong": ["simran_en_sales"]}),
]
PRICE = {"bulbul:v3": 3.0, "bulbul:v4-flash": 2.0}  # rupees per 1,000 characters, before GST


def plan(takes):
    sets = [(m, v, None) for m, v in VOICES]
    if PRIVATE.exists():
        p = json.loads(PRIVATE.read_text())
        if p["model"].startswith("PASTE"):
            sys.exit("Put the model ID in private_voices.json, or move that file away.")
        sets.append((p["model"], p["voices"], p.get("tags", {})))
    jobs = []
    for i, (model, voices, prefix) in enumerate(sets):
        for role, names in voices.items():
            for name in names:
                for mood in MOODS:
                    for take in range(1, takes + 1):
                        body = {"text": LINE, "language_code": "en-IN", "model": model,
                                "speaker": name, "speech_sample_rate": 24000}
                        if prefix is None:
                            body.update(LEVERS[mood])
                        else:
                            body["text"] = prefix.get(mood, "") + LINE
                        jobs.append({"id": f"s{i}-{name}-{mood}-{take}", "role": role, "mood": mood,
                                     "voice": name, "set": "extra" if prefix is not None else model,
                                     "body": body})
    return jobs


def speak(body, key):
    req = urllib.request.Request(URL, json.dumps(body).encode(), {
        "api-subscription-key": key, "Content-Type": "application/json"})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return base64.b64decode(json.load(r)["audios"][0])
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:300]
            if e.code in (429, 500, 503) and attempt < 3:
                time.sleep(3 * 2 ** attempt)
                continue
            raise RuntimeError(f"HTTP {e.code}: {detail}") from None
        except (urllib.error.URLError, TimeoutError) as e:
            # No retry: the first call may have gone through and been charged.
            raise RuntimeError(f"network: {e}") from None


def play(path):
    if platform.system() == "Darwin":
        subprocess.run(["afplay", str(path)], check=False)
    elif platform.system() == "Windows":
        import winsound
        winsound.PlaySound(str(path), winsound.SND_FILENAME)
    else:
        subprocess.run(["aplay", "-q", str(path)], check=False)


def generate(jobs, key):
    OUT.mkdir(exist_ok=True)
    (OUT / ".gitignore").write_text("*\n")
    todo = [j for j in jobs if not (OUT / f"{j['id']}.wav").exists()]
    print(f"{len(jobs)} clips in the set, {len(todo)} to make.")
    chars, failed, blocked = 0.0, 0, set()
    for n, j in enumerate(todo, 1):
        if j["set"] in blocked:
            failed += 1
            continue
        try:
            audio = speak(j["body"], key)
        except RuntimeError as e:
            failed += 1
            print(f"  FAILED {j['id']}: {e}")
            if any(f"HTTP {c}" in str(e) for c in (401, 402, 403)):
                sys.exit("Stopping: fix the key or the credits first.")
            if j["set"] == "extra":
                print("  Skipping the rest of the extra voices.")
                blocked.add("extra")
            continue
        part = OUT / f"{j['id']}.part"
        part.write_bytes(audio)
        part.replace(OUT / f"{j['id']}.wav")
        chars += len(j["body"]["text"]) * PRICE.get(j["body"]["model"], 0) / 1000
        print(f"  {n}/{len(todo)} {j['id']}")
        time.sleep(0.4)
    print(f"Done, {failed} failed. The built-in voices cost about Rs {chars:.2f} before GST.")
    print("Extra voices aren't priced here, so compare your credit balance." if PRIVATE.exists() else "")


def load():
    return json.loads(ANSWERS.read_text()) if ANSWERS.exists() else {}


def listen(jobs):
    got = load()
    left = [j for j in jobs if (OUT / f"{j['id']}.wav").exists() and j["id"] not in got]
    random.shuffle(left)
    if not left:
        return print("Nothing left to hear. Run --score, or make the clips first.")
    keys = {"c": "calm", "a": "angry", "s": "soft"}
    print(f"{len(left)} clips. Which mood? c = calm, a = angry, s = soft, r = replay, q = stop.")
    for n, j in enumerate(left, 1):
        play(OUT / f"{j['id']}.wav")
        while (g := input(f"{n}/{len(left)} mood? ").strip().lower()) not in keys:
            if g == "q":
                return score(jobs)
            if g == "r":
                play(OUT / f"{j['id']}.wav")
        while (q := input(f"   good {j['role']} character voice, 1 to 5? ").strip()) not in set("12345"):
            pass
        got[j["id"]] = {"guess": keys[g], "fit": int(q)}
        ANSWERS.write_text(json.dumps(got, indent=1))
    score(jobs)


def score(jobs):
    got = load()
    done = [j for j in jobs if j["id"] in got]
    if not done:
        return print("No answers yet.")
    print()
    for s in dict.fromkeys(j["set"] for j in done):
        rows = [j for j in done if j["set"] == s]
        hit = sum(got[j["id"]]["guess"] == j["mood"] for j in rows)
        verdict = "PASS" if hit / len(rows) >= 0.8 else "below 8 in 10"
        print(f"{s}: {hit} of {len(rows)} moods right ({hit / len(rows):.0%}) -- {verdict}")
        for v in dict.fromkeys((j["role"], j["voice"]) for j in rows):
            mine = [got[j["id"]] | {"m": j["mood"]} for j in rows if j["voice"] == v[1]]
            ok = sum(x["guess"] == x["m"] for x in mine)
            print(f"   {v[0]:<7}{v[1]:<24} mood {ok}/{len(mine)}   fit {sum(x['fit'] for x in mine) / len(mine):.1f}/5")
    print("\nGuessing at random gets about 33%. You also need one voice per role that fits.")


def main():
    a = argparse.ArgumentParser(description="Blind voice audition")
    a.add_argument("--check", action="store_true")
    a.add_argument("--listen", action="store_true")
    a.add_argument("--score", action="store_true")
    a.add_argument("--takes", type=int, default=2)
    o = a.parse_args()
    jobs = plan(max(1, o.takes))
    if o.listen:
        return listen(jobs)
    if o.score:
        return score(jobs)
    key = os.environ.get("SARVAM_API_KEY") or sys.exit("Set SARVAM_API_KEY first.")
    if o.check:
        try:
            n = len(speak({"text": "Testing.", "language_code": "en-IN", "model": "bulbul:v3",
                           "speaker": "varun"}, key))
        except RuntimeError as e:
            sys.exit(f"The key or the call failed. {e}")
        return print(f"Key works, got {n:,} bytes of audio.")
    generate(jobs, key)


if __name__ == "__main__":
    main()
