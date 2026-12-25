# Mimicast

Dubs a captioned video while you watch it, with a voice cast to suit each character and a mood that changes line by line.

**Status: day one (Dec 25, 2026).** There is no extension yet. The only code here is `audition.py`, a voice test that decides whether the rest is worth building. It hasn't been run against the live Sarvam API yet, so expect rough edges.

I'm building this for the Sarvam Year-End Hackathon, mostly because I want to watch shows that never got an English dub.

## The voice test

The script says one line calm, angry and soft in six [Sarvam](https://docs.sarvam.ai) voices, using Bulbul v3 and Bulbul v4 Flash. It then plays the clips back shuffled and asks you to name the mood. If you can't tell angry from calm by ear, there's no point building a dub on top.

You need Python 3.9 or newer and your own Sarvam API key. There is nothing to install.

macOS or Linux:

```bash
export SARVAM_API_KEY=your-key
python3 audition.py --check     # one short call, to test the key
python3 audition.py             # make the clips
python3 audition.py --listen    # blind test: hear a clip, name the mood
python3 audition.py --score     # results so far
```

Windows PowerShell: set the key with `$env:SARVAM_API_KEY = "your-key"`, then run the same commands with `python`.

- **Cost:** the full set is 36 clips, about ₹6 before GST at the prices written in the script. Clips already on disk are skipped, so a re-run only makes what's missing.
- **Pass mark:** at least 8 in 10 moods named correctly, plus one voice per role that feels right.
- **Playback:** `afplay` on macOS, the built-in player on Windows, `aplay` on Linux.

## What's planned

None of this exists yet.

1. **Read ahead:** a side-loaded Chromium extension reads the captions about a minute ahead on YouTube, and a small helper on your own machine turns them into speech.
2. **Cast:** each character gets a voice that suits how they speak, and you can correct a wrong speaker with one key.
3. **Direct:** each line gets a mood picked from the script.
4. **Play:** the original sound drops under each dubbed line, and saved clips make a rewatch free.

It isn't tied to anime. The original language, the kind of show and the dub language are meant to be settings, with English as the default for now.

It will need captions, so it won't dub live streams or videos without them.
