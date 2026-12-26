# Mimicast

Dubs a captioned YouTube video as you watch it. It reads the captions about a minute ahead, casts a voice for each character, picks a mood for each line, and speaks it all with [Sarvam](https://docs.sarvam.ai) when the captions are due.

I'm building this for the Sarvam Year-End Hackathon, mostly because I want to watch shows that never got an English dub.

**Status: day two (Dec 26, 2026).** The first version, with one voice, ran on real YouTube and the live Sarvam API early on Dec 26. Casting and moods are new.

| Checked | How |
|-|-|
| Captions, playback and the live Sarvam voices | One run on one video, on a Mac, by ear |
| Casting rules, moods, saving, timing, pausing, jumping, volume | Automated tests with a fake Sarvam and a pretend YouTube page |
| **Not yet:** how often the script reader picks the right speaker or mood | Needs a scored run |
| **Not yet:** a live-action show, Windows | Needs a first run |

## Set it up on macOS

Already using Mimicast? To pick up 0.2.1, restart the helper, reload the unpacked extension and refresh open YouTube tabs. Your existing settings and saved clips stay in place.

You need Chrome (keep it up to date), Python 3.9 or newer, and your own Sarvam API key. There is nothing to install.

**1. Get the code and add your key**

```bash
git clone https://github.com/p-kowadkar/mimicast
cd mimicast
cp helper/env.example helper/.env
open -e helper/.env
```

Replace `your-key` with your key and save. Git ignores that file.

**2. Test the key, then start the helper**

```bash
python3 helper/helper.py --check
python3 helper/helper.py
```

The first command makes one very short paid call. The second prints a token and keeps running, so leave its window open.

**3. Load the extension**

1. Open `chrome://extensions` and turn on **Developer mode**, top right.
2. Click **Load unpacked** and choose the `extension` folder inside `mimicast`.
3. Click the puzzle icon in Chrome's toolbar, then **Mimicast**. Paste the token and press **Connect**.

**4. Dub something**

1. Open [Kosys! #3.4](https://www.youtube.com/watch?v=YHvzxVRL3E8). If YouTube was already open, reload the page.
2. Press play, then **Dub this** in the panel at the bottom right.

You should see "211 lines read (English)", then the casting steps. The first time takes a minute or so, because it reads the whole script and listens to each voice once. The original plays until it's done, so you can pause and wait. After that the cast is saved.

The original goes silent under each spoken line and comes back in the longer gaps. The slider in the panel leaves some of it in if you'd rather.

## Check the timing

**Copy report** lists caption positions in video time and start offsets in elapsed milliseconds. At 1.5x, a 150 ms offset on the video clock counts as 100 ms of waiting. The panel uses the same measure for its 200 ms on-time threshold.

**Copy timings** copies a JSON summary and recent events for the current watch. It tracks startup, cache hits, missed lines, cuts and seeks. It leaves out dialogue, audio, names, video IDs and credentials. Starts are estimates from the browser's clocks. Check by ear to confirm what reached the speakers.

For the [local timing checks](benchmarks/README.md#first-watch-helper-timing), you can use a fake provider without a key. The separate [tab benchmark](benchmarks/README.md#speaker-decisions-during-playback) measures how soon a change of speaker can be detected.

## Fix the cast

It guesses who's speaking from the script alone, so some lines will come out in the wrong voice.

- **Wrong speaker:** press Option (Alt on Windows) and the character's number while the line plays. Rewind to before the line to hear the correction.
- **Wrong voice for a character:** open **Cast** in the panel and pick another. A line already playing finishes in its original voice. Upcoming and replayed lines use the new voice.
- **Start over:** press **Cast again**. Voices you picked stay with the series, but corrected lines are guessed again.

The same show keeps its voices from one video to the next. When two captions start less than 150 ms apart, different assigned speakers can talk over each other. Fragments assigned to the same speaker still share one clip.

## Settings

Click the Mimicast toolbar button to change the model, the dub language, or the voice used when there's no cast. The [voice list](https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/voices) has a sample of each one, and a voice has to belong to the model you pick. Then press **Stop** and **Dub this** again.

Everything else is in `helper/config.json`, which the helper creates on its first run:

- `extra`: any other field Sarvam's text-to-speech accepts, such as `{"pace": 1.1, "temperature": 0.8}`
- `daily_character_limit`: stops new calls after 40,000 characters a day, about ₹80 on Bulbul v4 Flash. `0` means no limit
- `moods`: replaces how a mood is spoken, for example `{"angry": {"pace": 1.2, "loudness": 2}}`. The built-in ones are in `helper/casting.py`
- `chat_model`: the Sarvam-hosted model that reads the script, `sarvam-105b` by default

The dub language also picks the caption track. There's no translation yet, so a Hindi dub needs a video with Hindi captions. Casting works in English on Bulbul v4 Flash, and in every language on Bulbul v3.

## If something's off

- **"Can't reach the helper":** its window was closed, or Chrome is out of date. Chrome 142 and 143 could block extensions from reaching programs on your own computer.
- **"YouTube didn't hand over the captions":** reload the page once. If it keeps happening, load an `.srt` or `.vtt` with **Caption file**.
- **"One voice for now":** the script reader failed, and the panel says why. Press **Stop** and **Dub this** to try again.
- **"The voice doesn't belong to the model":** pick a voice from that model's list.
- **Python can't check certificates:** run `Install Certificates.command` from the Python folder in Applications.
- **After pulling new code:** restart the helper, press the reload arrow on the extension's card, then reload YouTube.

## How it works

- `extension/page.js` keeps a copy of the caption reply that YouTube's own player receives. If the player hasn't asked for the track, it switches tracks once to make it ask, then puts your caption setting back. YouTube's transcript panel is the fallback.
- `helper/helper.py` runs on your computer and holds the key. It listens only on `127.0.0.1`, wants the token, and turns web pages away. Every clip is saved in `helper/data`, so watching again costs nothing.
- `helper/casting.py` asks the chat model for a list of characters, then for the speaker and mood of each line, 50 lines at a time. It sees the original captions next to the dubbed ones, because those often show who's talking. Plain code does the rest: a name written in the captions beats the guess, a character's voice always matches their sex, and two leads never share a voice. The depth of each Sarvam voice is measured from a real clip.
- A mood becomes pace, pitch, loudness, temperature and punctuation, which is what Bulbul's settings allow. Screams and laughs with no words are left to the original actor.
- `extension/lib/dubber.js` books each line with the browser's audio clock, a second or so early. A line that's too long is sped up by at most 1.25x without changing its pitch. If that isn't enough, its end is cut so the next line starts on time.

## What it can't do

- Live streams, or videos with no captions
- Remove only the original voices. A video has one volume, so music and effects go quiet under each line too
- Act like a real performer. The moods are a nudge, not a performance
- Other sites. It's YouTube only for now, and it doesn't touch copy-protected video
- Good automatic captions. They arrive in fragments, so expect a choppy dub

## Run the tests

```bash
python3 -m unittest tests/test_helper.py tests/test_casting.py
(cd tests && npm ci && npm test)
node --test benchmarks/*.test.js
(cd benchmarks && python3 -m unittest test_first_watch test_timeline)
```

The page tests need Node 22 or newer and free ports 8765 and 8799.
They start a temporary helper and a fake provider. See the [benchmark setup](benchmarks/README.md) for the optional audio analysis environment.

## The voice test

`audition.py` says one line calm, angry and soft in six Sarvam voices, plays the clips back shuffled, and asks you to name the mood. It decides which voices are worth casting. The full set is 36 clips, about ₹6 before GST at the prices written in the script. It hasn't run against the live API yet.

```bash
export SARVAM_API_KEY=your-key
python3 audition.py             # make the clips
python3 audition.py --listen    # blind test
python3 audition.py --score     # results so far
```

## Next

1. Score the speaker guesses against hand-labelled lines, and try other Sarvam-hosted models on them.
2. Shorten lines that don't fit, instead of cutting them.
3. Copy the mood from the original actor's voice on a second watch.
