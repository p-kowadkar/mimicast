# Mimicast

Dub a video into a language you choose, or turn your own comic panels into a narrated video. **Mimicast 0.8.0** runs locally without an API key or pre-generated clips.

| What you want | Where to start | Tradeoff |
|---|---|---|
| Watch a captioned video in the original player | [Chrome extension](#set-up-the-extension-on-macos) | Quick start. The entire soundtrack gets quieter during speech. |
| Keep background sounds or watch without captions | [Studio player](#start-studio-on-macos) | Plays a selected tab or file with a 14-second buffer by default. Dialogue separation and transcription can make mistakes. |
| Make a video from original or authorized pages | [Manga to video](studio/README.md#manga-to-video) | Review panel order, words and speakers. The camera moves across still art. |

**Local** uses installed system voices. Casting, optional translation and speech stay on your computer. The video site still needs its normal connection. **Sarvam** is an optional online mode that sends captions and dialogue to [Sarvam](https://docs.sarvam.ai) and can incur charges. Mimicast never switches to it automatically.

## Start Studio on macOS

Studio runs independently of the browser extension. Use Chrome or Edge. Set up the [local models](benchmarks/README.md#start-on-macos) once with Python 3.12 and uv. These commands download dependencies and model files. Review the model terms before use.

```sh
git clone https://github.com/p-kowadkar/mimicast
cd mimicast
(cd benchmarks && uv venv --python 3.12 && uv pip install -r requirements.txt && .venv/bin/python prepare.py)
benchmarks/.venv/bin/python studio/studio.py
```

For subsequent runs, use the last command from the project root. Open the private link printed by the server. It listens on `127.0.0.1:8770`. Keep the link to yourself.

- **Watch** -- choose a target language and open a file or explicitly share a tab with audio. Stop any extension dub on that tab first. Without captions, Studio can listen for Japanese, Korean, English or Chinese. For spoken Hindi, supply captions. Hindi output works with an installed voice and the required translation packs.
- **Make a video** -- choose **Manga to video**, import your pages, review the words and assign speakers. Choose camera motion, preview the voices, then save a project or export an MP4. Automatic text recognition needs the Mac developer tools. Export needs ffmpeg and ffprobe.

If speech comes in late, try **20 seconds** under **Play this far behind**. Correct a speaker and rewind to hear the new voice. A jump outside the buffer starts the wait again. At the end of a video, the last frame can stay up for two extra seconds so the final words can finish.

Studio keeps up to 48 seconds each of the original mono mix and separated dialogue for analysis. It also keeps the 400 most recent translations in memory so jumping back can reuse them. A match requires the same words and language pair. Studio still checks who spoke, the timing and the delivery. Stopping clears both audio histories and the translations.

The Python process peaked around 2 GB of resident memory across seven generated scenes on one Mac. Browser buffers and translation processes use additional memory. Audio stays on the device. MP4 export uses temporary files. See the [Studio guide](studio/README.md) for tab synchronization, editing and playback limits.

## How the extension works

YouTube works by default. On other sites, enable the extension for the current host. The extension usually prepares 15 seconds of speech ahead and can prepare up to 60 seconds at higher speeds or when synthesis takes longer.

Local recognizes caption labels, including multiple speakers within a single cue, and keeps your manual corrections. Delivery changes pace and volume. On macOS, supported voices also change pitch with the mood. Studio also uses [speaker matching](benchmarks/README.md#speaker-grouping-across-windows) from audio. Similar voices can still get mixed up. The extension does not capture tab audio or use a microphone.

| Checked | How |
|-|-|
| Local speech and replay | Fresh helper, two installed voices, distinct WAVs and exact cache hits with cloud calls blocked |
| Japanese and Korean to English and Hindi | 20 original sentences translated and synthesized on a Mac in both targets. Some translations changed the meaning. |
| Other HTML5 players | A local test page in an isolated Chrome profile with native subtitles, repeated speech, seeks, pause, reload and removal. Localhost access was pre-granted for this test. |
| Casting rules, moods, saving, timing, pausing, jumping, volume | Automated tests with a fake Sarvam and a simulated YouTube page |
| **Not yet:** how often the script reader picks the right speaker or mood | Needs a scored run |
| YouTube transcript fallback | Local playback in Chrome on anime and a Korean drama. Both transcript layouts have automated tests. |
| **Not yet:** listening through a complete show or testing Windows | Needs a first run |

## Set up the extension on macOS

**Upgrading?** Restart the helper, reload the unpacked extension and refresh open video tabs. If you’re coming from 0.2.1, Mimicast starts in Local even if a key exists. Your Sarvam settings, casts and clips stay in place. Choose Sarvam explicitly to use them again.

You need Chrome, Python 3.9 or newer and at least one system voice in the dub language. Install more voices for different speakers. Same-language playback uses the Python standard library and the system speech tool.

**Offline translation** requires macOS 26 or later, the Mac developer tools with a macOS 26 SDK and installed translation languages for the pair. Install the packs in macOS language settings. The helper compiles a small Swift program on first translation. It checks installed packs and never requests a download. A voice in the menu means the computer can speak that language. Translation availability is checked separately.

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

Look for **Voices: Local, on this computer** and a caption count. The original plays while the helper prepares speech. During playback, Mimicast skips a line if more than half of it has already passed before it can join in. You can pause while it gets ahead. With Sarvam the first cast can take longer because it reads the script and measures the voices.

If the panel says **transcript panel**, Mimicast used YouTube’s transcript. After two empty caption replies, or one empty reply followed by silence, Mimicast checks the transcript while it keeps trying the timed captions. The first usable result wins. Local can translate an identified transcript. Set YouTube’s display language to the desired caption language and reload if the transcript is wrong. Transcript times can be rounded to whole seconds, so speech can start up to a second early. The transcript alone doesn’t supply a second track for speaker labels.

By default the player lowers the entire soundtrack to zero during each dubbed line. Music and effects go quiet too. You may still hear the original dialogue in gaps between lines. The slider in the panel lets you keep some of the original audio throughout.

## Use another video site

Open the page in Chrome, click the Mimicast toolbar icon and choose **Enable on** followed by the site name. Approve that host in Chrome. Access applies to that scheme and hostname across ports and persists until you disable it. Subdomains are separate. The extension registers the player for that site and tries to attach immediately. Reload the page if the panel does not appear. **Disable on** stops active dubs there and removes the registration.

The panel follows the playing video, preferring the largest one when several play. It reads the browser’s subtitle or caption tracks, temporarily switching a disabled track to hidden while loading its cues. It can also read a file you choose with **Caption file**. A site that draws captions itself may expose no readable track. The adapter cannot reach players inside cross-origin frames or closed components. Ads are detected only when the player marks them or changes the media. On a media change, press **Dub this** again.

## Choose a language and delivery

1. In the popup, select **Local**, a dub language and a voice, then **Save**. Restart the dub. On a Mac, a non-English language with fewer than four voices can offer pitch variations of the first supported voice. For example, Hindi with Lekha offers the original, low, high and warm readings. They all use the same underlying voice.
2. Check the source and target in the panel. Local uses matching captions when available. Otherwise it translates short groups as playback approaches. For files and unlabelled transcripts, unreliable detection can fall back to English. Use **Delivery and timing** to pick a source track or specify the language of a file.
3. Switch back to a previous dub language to reuse the original timeline, speaker assignments and language-specific voices for the same captions. Translations stay in a bounded in-memory cache. Speech and cast data are saved locally.
4. Choose **Follow captions**, **Plain**, **Soft** or **Energetic**. Automatic delivery uses punctuation and stage directions. In a shared caption, put a direction such as `[whispering]` inside the turn it belongs to. The voice skips the direction when reading aloud. The maximum compression setting controls how far playback can speed up a long reading. In the popup, **Compare two Local readings** plays the same words with and without direction. Listen to both before pressing **Reveal**.

For English and Hindi, the translator clarifies some informal Japanese requests and short Korean refusals. For longer lines going into Hindi, it can compare the meaning with English on the Mac. The check looks for opposite actions such as arriving and departing. When it detects a conflict, it translates the line through English. Short lines use direct translation. If an optional check fails, a successful direct Hindi translation is kept.

The extra check takes time. In a warm test on one Mac, eight Korean lines took 5.8 seconds with the check and 1.9 seconds without it. Allow extra time for new lines after starting or seeking.

The check corrected a Hindi train announcement from arrival to departure in a test export. Names, short replies and misheard words can still change the meaning. For instance, Studio once heard “Go ahead” as “Go to bed first” in Japanese. When you have accurate captions, use them. If offline translation is unavailable, choose captions matching the target or install the language packs.

## Windows setup (experimental)

Use Windows PowerShell and run `py -3 helper/helper.py`, then follow the extension steps above. Local uses installed Windows desktop voices exposed through System.Speech. Use matching-language captions on Windows. The voice adapter has automated tests with simulated Windows responses and still needs a real Windows listening check.

## Check the timing

**Copy report** lists caption positions in video time and start offsets in elapsed milliseconds. At 1.5x, a 150 ms offset on the video clock counts as 100 ms of waiting. The panel uses the same measure for its 200 ms on-time threshold. The report also counts characters voiced and how many went unplayed. These counts exclude responses that never reached the player.

**Copy timings** copies a JSON summary and recent events for the current watch. It tracks startup, cache hits, missed lines, cuts and seeks. It leaves out dialogue, audio, names, video IDs and credentials. Starts are estimates from the browser's clocks. Check by ear to confirm what reached the speakers.

For the [local timing checks](benchmarks/README.md#first-watch-helper-timing), you can use a fake provider without a key. The separate [tab benchmark](benchmarks/README.md#speaker-decisions-during-playback) measures how soon a change of speaker can be detected.

## Fix the cast

Local looks for a WebVTT voice tag such as `<v Mira>Ready?</v>` or a speaker label such as `[Mina]` or `JO:` in the dub captions or in one matching original caption. Lines marked **No speaker yet** share a voice until you assign them. The selected delivery changes how each voice reads the line.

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

Sarvam needs matching captions and a compatible voice for the language you choose. The offline translator is available in Local mode.

### Local storage

`local_cache_mb` in `helper/config.json` sets the budget for newly generated Local speech. The default is 512 MiB. Restart the helper after changing it. When a new clip would exceed the budget, the oldest unused Local clips are evicted first. Set the budget to 0 to stop saving new Local speech. Older unmanaged clips, paid speech, cast data and corrections are outside this limit. The budget does not erase previously saved files when changed.

## If something's off

- If no local voice is ready, install a voice for your target language in system speech settings and restart the helper. If a saved voice was removed, select an installed replacement.
- **"Can't reach the helper":** its window was closed, or Chrome is out of date. Chrome 142 and 143 could block extensions from reaching programs on your own computer.
- **"YouTube didn't hand over the captions":** reload the page once. If it keeps happening, load an `.srt` or `.vtt` with **Caption file**.
- **"One voice for now":** the script reader failed, and the panel says why. Press **Stop** and **Dub this** to try again.
- **"The voice doesn't belong to the model":** pick a voice from that model's list.
- **Python can't check certificates:** run `Install Certificates.command` from the Python folder in Applications.
- **After pulling new code:** restart the helper, press the reload arrow on the extension's card, then reload YouTube.

## How it works

- `extension/page.js` keeps a copy of the caption reply that YouTube's own player receives. If the player hasn't asked for the track, it tries switching caption tracks to trigger a reply, then puts your caption setting back. YouTube's transcript panel is the fallback.
- `extension/lib/html5.js` finds native players and reads text cues on enabled sites. `extension/lib/sites.js` handles registration and removal. The helper receives an opaque media identifier without the media URL.
- `helper/helper.py` listens on `127.0.0.1`, checks the pairing token and enforces the selected provider. It stores dialogue, audio and casts under `helper/data`. A cache hit reuses speech from the same provider. Local speech doesn't use the Sarvam character allowance.
- `helper/local_cast.py` assigns voices from caption labels and saves corrections for each video and caption version. `helper/speech.py` sends dialogue over standard input to the system speech tool and checks the resulting WAV.
- In Sarvam mode, `helper/casting.py` asks the chat model for characters, then speakers and moods in groups of 50 lines. It uses the original captions and measures the depth of each Sarvam voice. Moods can change pace, pitch, loudness, temperature and punctuation.
- `extension/lib/dubber.js` books each line with the browser's audio clock, a second or so early. A line that's too long is sped up by at most 1.25x by default, with a selectable limit up to 1.5x. If that isn't enough, its end is cut so the next line starts on time.

## Extension limitations

- The extension needs timed captions. Use Studio to listen for speech when there are none.
- The extension controls one video volume, so music and effects go quiet under each line too.
- Some installed voices sound less clear at a higher pitch. Windows uses speed and volume only.
- Protected streams, burned-in captions and unmarked ads can prevent dubbing.
- Automatic captions can arrive in fragments and make the dub choppy.

## Run the tests

```bash
python3 -m unittest discover -s tests
(cd tests && npm ci && npm test)
node --test benchmarks/*.test.js
(cd benchmarks && python3 -m unittest test_first_watch test_timeline)
```

With the Studio environment installed, run the complete audio and Studio suites as well.

```bash
(cd benchmarks && .venv/bin/python -m unittest discover)
(cd studio && ../benchmarks/.venv/bin/python -m unittest discover -s tests && node --test tests/*.test.js)
```

The [local translation checks](benchmarks/README.md#translation-without-speech-recognition) include a standalone Swift test and a comparison with the installed language packs. With Chrome for Testing available, run `node studio/tests/mix.js` to check the audio after a pause and at the end of a video. The [Studio checks](studio/README.md#check-it) cover full playback and video export with generated scenes.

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
