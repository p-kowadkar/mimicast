# Mimicast

Dubs a captioned YouTube video as you watch it. It reads the captions about a minute ahead, turns them into speech with [Sarvam](https://docs.sarvam.ai), and plays each line when its caption is due.

I'm building this for the Sarvam Year-End Hackathon, mostly because I want to watch shows that never got an English dub.

**Status: day one (Dec 25, 2026).** The first version speaks every line in one plain voice. A voice and a mood per character come next.

| Checked | How |
|-|-|
| Helper: saving, retries, limits, refusing strangers | Automated tests against a fake Sarvam |
| Captions, timing, pausing, jumping, volume | Automated tests on a pretend YouTube page |
| **Not yet:** real YouTube playback in Chrome with this code | Needs a first run |
| **Not yet:** the live Sarvam API | Needs a first run |

## Set it up on macOS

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

You should see "211 lines read (English)", then a count of lines ready ahead. The original goes silent under each spoken line and comes back in the longer gaps. The slider in the panel leaves some of it in if you'd rather. The panel shows how many lines started within 200 ms of their caption, and **Copy report** gives the figure for every line.

## Change the voice

Click the Mimicast toolbar button, edit the model, voice or dub language, and press **Save voice**. Then press **Stop** and **Dub this** again. The [voice list](https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/voices) has a sample of each one, and a voice has to belong to the model you pick.

Everything else is in `helper/config.json`, which the helper creates on its first run:

- `extra`: any other field Sarvam's text-to-speech accepts, such as `{"pace": 1.1, "temperature": 0.8}`
- `daily_character_limit`: stops new calls after 40,000 characters a day, about ₹80 on Bulbul v4 Flash. `0` means no limit
- `chat_model`: for the casting and mood steps. Nothing uses it yet

The dub language also picks the caption track. There's no translation yet, so a Hindi dub needs a video with Hindi captions.

## If something's off

- **"Can't reach the helper":** its window was closed, or Chrome is out of date. Chrome 142 and 143 could block extensions from reaching programs on your own computer.
- **"YouTube didn't hand over the captions":** reload the page once. If it keeps happening, load an `.srt` or `.vtt` with **Caption file**.
- **"The voice doesn't belong to the model":** pick a voice from that model's list.
- **Python can't check certificates:** run `Install Certificates.command` from the Python folder in Applications.
- **After changing or pulling code:** press the reload arrow on the extension's card, then reload YouTube.

## How it works

- `extension/page.js` keeps a copy of the caption reply that YouTube's own player receives. If the player hasn't asked for the track, it switches tracks once to make it ask, then puts your caption setting back. YouTube's transcript panel is the fallback.
- `helper/helper.py` runs on your computer and holds the key. It listens only on `127.0.0.1`, wants the token, and turns web pages away. Every clip is saved in `helper/data`, so watching again costs nothing.
- `extension/lib/dubber.js` books each line with the browser's audio clock, a second or so early. A line that's too long is sped up by at most 1.25x without changing its pitch. If that isn't enough, its end is cut so the next line starts on time.

## What it can't do

- Live streams, or videos with no captions
- Lower only the original voices. A video has one volume, so music and effects drop too
- Other sites. It's YouTube only for now, and it doesn't touch copy-protected video
- Good automatic captions. They arrive in fragments, so expect a choppy dub

## Run the tests

```bash
python3 -m unittest tests/test_helper.py
cd tests && npm install && npm test
```

The second line needs Node 22 or newer, and port 8765 free, so stop the helper first.

## The voice test

`audition.py` says one line calm, angry and soft in six Sarvam voices, plays the clips back shuffled, and asks you to name the mood. It decides which voices are worth casting. The full set is 36 clips, about ₹6 before GST at the prices written in the script. It hasn't run against the live API yet.

```bash
export SARVAM_API_KEY=your-key
python3 audition.py             # make the clips
python3 audition.py --listen    # blind test
python3 audition.py --score     # results so far
```

## Next

1. Give each character a voice that suits how they speak, with one key to correct a wrong speaker.
2. Pick a mood for each line from the script.
3. Shorten lines that don't fit, instead of cutting them.
