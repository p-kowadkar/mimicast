# Mimicast

Watch a captioned YouTube video with an English dub generated on your Mac. Mimicast usually prepares about 15 seconds of speech ahead and plays each line when its caption is due. At faster playback speeds or when voices take longer to generate, it can prepare up to 60 seconds of video ahead. You can start with no API key and no saved audio.

**Local** uses English voices installed on macOS. Casting and speech stay on your computer. YouTube still needs its normal connection. **Sarvam** is an optional online mode that sends captions and dialogue to [Sarvam](https://docs.sarvam.ai) and can incur charges. Mimicast never switches to it automatically.

I'm building this for the Sarvam Year-End Hackathon, mostly because I want to watch shows that never got an English dub.

**Version 0.5.0** prioritizes the next line and starts reading the transcript sooner when YouTube returns empty captions. Local recognizes single-speaker WebVTT tags as well as speakers in shared captions and keeps your manual corrections. Automatic recognition from sound is still a separate [experiment](benchmarks/README.md#corrections-as-speaker-references).

| Checked | How |
|-|-|
| Local speech and replay | Fresh helper, two installed voices, distinct WAVs and exact cache hits with cloud calls blocked |
| Casting rules, moods, saving, timing, pausing, jumping, volume | Automated tests with a fake Sarvam and a pretend YouTube page |
| **Not yet:** how often the script reader picks the right speaker or mood | Needs a scored run |
| YouTube transcript fallback | Local playback in Chrome on anime and a Korean drama. Both transcript layouts have automated tests. |
| **Not yet:** listening through a complete show or testing Windows | Needs a first run |

## Set it up on macOS

**Upgrading?** Restart the helper, reload the unpacked extension and refresh open YouTube tabs. If you’re coming from 0.2.1, Mimicast starts in Local even if a key exists. Your Sarvam settings, casts and clips stay in place. Choose Sarvam explicitly to use them again.

You need Chrome, Python 3.9 or newer and at least one installed English system voice. Install more voices for different speakers. The helper uses the Python standard library.

**1. Get the code**

```bash
git clone https://github.com/p-kowadkar/mimicast
cd mimicast
```

**2. Start the helper**

```bash
python3 helper/helper.py
```

Leave its window open. The token it prints pairs the extension with this helper in either mode. To test the selected voice separately, run `python3 helper/helper.py --check`. That command makes a short paid call only if you've selected Sarvam.

**3. Load the extension**

1. Open `chrome://extensions` and turn on **Developer mode**, top right.
2. Click **Load unpacked** and choose the `extension` folder inside `mimicast`.
3. Click the puzzle icon in Chrome's toolbar, then **Mimicast**. Paste the token and press **Connect**.

**4. Dub something**

1. Open [Kosys! #3.4](https://www.youtube.com/watch?v=YHvzxVRL3E8). If YouTube was already open, reload the page.
2. Press play, then **Dub this** in the panel at the bottom right.

Look for **Voices: Local, on this computer** and an English caption count. The original plays while the helper prepares speech. During playback, Mimicast skips a line if more than half of it has already passed before it can join in. You can pause while it gets ahead. With Sarvam the first cast can take longer because it reads the script and measures the voices.

If the panel says **transcript panel**, Mimicast used YouTube’s transcript. After two empty caption replies, or one empty reply followed by silence, Mimicast checks the transcript while it keeps trying the timed captions. The first usable result wins. Set YouTube’s display language to match the dub language and reload the page. For Local, choose English. Transcript times can be rounded to whole seconds, so speech can start up to a second early. The transcript alone doesn’t supply a second track for speaker labels.

By default the player lowers the entire soundtrack to zero during each dubbed line. Music and effects go quiet too. You may still hear the original dialogue in gaps between lines. The slider in the panel lets you keep some of the original audio throughout.

## Check the timing

**Copy report** lists caption positions in video time and start offsets in elapsed milliseconds. At 1.5x, a 150 ms offset on the video clock counts as 100 ms of waiting. The panel uses the same measure for its 200 ms on-time threshold. The report also counts characters voiced and how many went unplayed. These counts exclude responses that never reached the player.

**Copy timings** copies a JSON summary and recent events for the current watch. It tracks startup, cache hits, missed lines, cuts and seeks. It leaves out dialogue, audio, names, video IDs and credentials. Starts are estimates from the browser's clocks. Check by ear to confirm what reached the speakers.

For the [local timing checks](benchmarks/README.md#first-watch-helper-timing), you can use a fake provider without a key. The separate [tab benchmark](benchmarks/README.md#speaker-decisions-during-playback) measures how soon a change of speaker can be detected.

## Fix the cast

Local looks for a WebVTT voice tag such as `<v Mira>Ready?</v>` or a speaker label such as `[Mina]` or `JO:` in the dub captions or in one matching original caption. Lines marked **No speaker yet** share a voice until you assign them. Local voices use neutral delivery.

1. Open **Cast** while the dub plays. The heading changes to **Now** during a line.
2. Click a speaker’s name to give them the current line, or press **Option** (**Alt** on Windows) and their number. Choose **Speaker 2 (new)** or another empty slot to add someone.
3. If two lines appear together, click the one you want first. This holds it for up to 20 seconds after it ends. Click it again to release it or pick a speaker to finish the correction.
4. Rewind to hear the change. A line already playing finishes in the original voice. To change a character’s voice across all their lines, use the menu beside their name.

**Cast again** keeps Local corrections for the same video and exact caption tracks. A transcript with different line breaks gets its own cast. Switching back restores your edits. With Sarvam, casting again can reassign corrected lines and use credit.

### Two speakers in one caption

If a caption marks a change of speaker, **Cast** shows a button for each part. Local can assign distinct voices from names on separate rows or WebVTT voice tags. Paired dialogue dashes can mark a change without identifying either person. Pick speakers for those parts yourself.

- Click a part, then choose a speaker to change just that reply. Rewind to hear it.
- Click **Default**, then a speaker to change the unedited parts. Your individual choices stay in place.
- Click **Apply to all**, then a speaker to replace every choice in this caption.

Existing whole-caption corrections stay in effect until you change them. Individual edits belong to the exact ordered parts of a caption. If the text, timestamps or speaker labels change, check the assignments again. With an older helper you can still edit the whole caption. Restart the updated helper and start a new dub to edit parts.

Timed replies use their caption timestamps. Untimed replies play in order, with a short pause between voices. The timing panel counts a sequence with one start as one booking. Each part has its own speech request and cache entry. A long exchange may be cut to fit before the next start. A list or heading can sometimes look like dialogue, and a plain transcript can omit the speaker marks entirely.

When two captions start less than 150 ms apart, different assigned speakers can talk over each other. Fragments assigned to the same speaker still share one clip.

## Settings

Use the toolbar popup to choose a provider and fallback voice, then press **Save**. Stop the current dub and press **Dub this** again. If the helper detects a provider change during a watch, the player stops dubbing and restores the original volume.

### Optional online voices

Put `SARVAM_API_KEY=your-key` in `helper/.env` and restart the helper. Git ignores that file. Choose **Sarvam, online**, select a matching [model and voice](https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/voices), set the caption language and save. The extension never receives the key.

After a seek or a stop, Mimicast cancels speech it no longer needs. Sarvam requests already sent can still cost money. The helper saves completed speech so a replay can reuse it.

The helper creates `helper/config.json` on first run. These settings apply to Sarvam.

- `extra`: any other field Sarvam's text-to-speech accepts, such as `{"pace": 1.1, "temperature": 0.8}`
- `daily_character_limit`: stops new calls after 40,000 characters a day, about ₹80 on Bulbul v4 Flash. `0` means no limit
- `moods`: replaces how a mood is spoken, for example `{"angry": {"pace": 1.2, "loudness": 2}}`. The built-in ones are in `helper/casting.py`
- `chat_model`: the Sarvam-hosted model that reads the script, `sarvam-105b` by default

The dub language picks the caption track. There's no translation yet. Local requires English captions. A Hindi dub with Sarvam needs Hindi captions and a compatible voice.

## If something's off

- If no local voice is ready, install an English voice in macOS speech settings and restart the helper. If a saved voice was removed, select an installed replacement.
- **"Can't reach the helper":** its window was closed, or Chrome is out of date. Chrome 142 and 143 could block extensions from reaching programs on your own computer.
- **"YouTube didn't hand over the captions":** reload the page once. If it keeps happening, load an `.srt` or `.vtt` with **Caption file**.
- **"One voice for now":** the script reader failed, and the panel says why. Press **Stop** and **Dub this** to try again.
- **"The voice doesn't belong to the model":** pick a voice from that model's list.
- **Python can't check certificates:** run `Install Certificates.command` from the Python folder in Applications.
- **After pulling new code:** restart the helper, press the reload arrow on the extension's card, then reload YouTube.

## How it works

- `extension/page.js` keeps a copy of the caption reply that YouTube's own player receives. If the player hasn't asked for the track, it tries switching caption tracks to trigger a reply, then puts your caption setting back. YouTube's transcript panel is the fallback.
- `helper/helper.py` listens on `127.0.0.1`, checks the pairing token and enforces the selected provider. It stores dialogue, audio and casts under `helper/data`. A cache hit reuses speech from the same provider. Local speech doesn't use the Sarvam character allowance.
- `helper/local_cast.py` assigns voices from caption labels and saves corrections for each video and caption version. `helper/speech.py` sends dialogue over standard input to the macOS speech tool and checks the resulting WAV.
- In Sarvam mode, `helper/casting.py` asks the chat model for characters, then speakers and moods in groups of 50 lines. It uses the original captions and measures the depth of each Sarvam voice. Moods can change pace, pitch, loudness, temperature and punctuation.
- `extension/lib/dubber.js` books each line with the browser's audio clock, a second or so early. A line that's too long is sped up by at most 1.25x without changing its pitch. If that isn't enough, its end is cut so the next line starts on time.

## What it can't do

- Live streams, or videos with no captions
- Remove only the original voices. A video has one volume, so music and effects go quiet under each line too
- Act like a real performer. Local voices use neutral delivery. Sarvam can vary the delivery, but it may miss the emotion
- Other sites. It's YouTube only for now, and it doesn't touch copy-protected video
- Good automatic captions. They arrive in fragments, so expect a choppy dub

## Run the tests

```bash
python3 -m unittest discover -s tests
(cd tests && npm ci && npm test)
node --test benchmarks/*.test.js
(cd benchmarks && python3 -m unittest test_first_watch test_timeline)
```

The page tests need Node 22 or newer. They use temporary ports and a fake provider. To check real speech with two installed English voices on a Mac, run `python3 benchmarks/local_watch.py`. See the [benchmark setup](benchmarks/README.md) for optional audio analysis.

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
