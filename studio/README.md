# Mimicast Studio

An optional page that runs beside the extension. It plays shows with a cleaner dub, and turns manga
panels into a video.

To watch, you share a tab or open a video file, and it plays here a few seconds later with new voices
over the show's own music and effects. The extension can only turn a video down, so its music goes quiet
too. The studio separates the dialogue instead.

Processing runs on this computer. Studio uses no cloud API key or remote inference. Sound and picture
wait in memory and are cleared when you stop, close the page or leave it unattended for 90 seconds.

## Start on macOS

Follow the [Studio setup](../README.md#start-studio-on-macos) once. For later visits, from the project root run

```sh
cd studio
../benchmarks/.venv/bin/python studio.py
```

Open the link it prints in Chrome or Edge. The link holds a key for this run, so other pages can't use
the server. It listens on 127.0.0.1:8770 only. Use `--port` to change that.

## Watch

1. Choose the language to dub into. Load a caption file (.vtt or .srt) if you have one. Without
   captions the studio listens for the dialogue itself. Translation happens on the Mac with the [languages you've installed](../README.md).
2. Press **Choose a tab**, pick the tab and turn on **Also share tab audio**. Chrome silences the tab
   itself while it's shared. Or press **Open a video file**.
3. A shared tab doesn't say what time its video is at. Type the time it shows and press **Set** as it
   gets there. The half-second buttons nudge it. Files need none of this, and neither does listening.
4. Give any speaker another voice, or fix who said a line. A line already playing can finish.
   Rewind to before its start to hear the correction while the line is still buffered.

With timed captions, a direction such as `[whispering]` or `（小声）` guides the reading without
being spoken. In a shared caption, put each direction inside its speaker's turn. On a Mac a mood can change pitch, speed and volume. Some older system
voices only support raising the pitch reliably. Try another voice if a line is hard to follow.

Studio uses the original pitch to help pick an unused voice when it has measurements for the available
voices. Otherwise it assigns voices in order. A speaker keeps their voice until you change it. With
fewer than four voices in a non-English language on a Mac, you may also see pitch variations of the
first voice. For Hindi, a single Lekha voice can provide four different pitches.

If you correct a speaker and jump back, Studio looks for the same line even if its start and end
times moved slightly. A nearby or overlapping line can still be hard to identify.

Turn the extension's dub off in the tab you share, or the studio will hear it as part of the show.
Pausing here keeps up to two minutes of a shared tab. You can jump back about 30 seconds, and anywhere
in a file. A jump outside what's buffered starts the wait again.

A dub can join up to 200 ms late. After that the original dialogue plays for the missed line.
If the last word runs past the video, the last frame holds for up to two seconds while the dub finishes.
Some sites don't allow their
sound or picture to be shared. The studio doesn't try to get around that.

## Without captions

The studio works out who is speaking, which language it is and what was said, from the separated dialogue.
It understands Japanese, Korean, English and Chinese, and can dub them into any language you've set up,
Hindi included. It can't understand spoken Hindi or other languages yet, so load captions for those.

- It works out the language from each line and the ones before it, and follows a change. Pick the language
  yourself if you know it. The first lines of a noisy scene can still be mistaken for another one.
- It reads each line five times, cut a little differently, a little slower or faster, and with some of the
  background left in. Every likely reading is scored against all five, and the best supported one is kept.
- Korean needs its spaces to be understood, and the recognizer puts many inside words. General rules about
  endings, particles and lone syllables take those out. A few still get through.
- Lines already in your language keep the actor's own voice.
- Each stretch of sound is turned into lines once, however often the overlapping windows contain it. A
  turn waits until its speaker pauses. After six seconds it's split at a sentence or a breath instead.
- Mishearing is the main weakness. Captions give better words whenever you can get them. Korean came out
  worst on the test scenes, with about a fifth of its letters wrong. Japanese had about a seventh wrong. Songs, crowds or two people
  talking at once can make recognition harder. Language changes and very short lines are also less reliable.
- In a local test, the Python process peaked at just under 2 GB of resident memory over seven scenes. The
  browser and translation processes use additional memory.

## Manga to video

Open **Manga to video** at the top. Use pages you made or have permission to use.

1. Say which language the pages are in and which way they read, then add them as PNG, JPEG or WebP.
   The studio cuts pages along straight gutters and reads the words with macOS's own text recognition.
   Upright Japanese needs macOS 26.
2. Check everything. Reorder or remove panels, and press **Page** to draw one it missed. Slanted or
   overlapping panels usually need that. Fix the words, and say who speaks each line.
3. Each speaker keeps one voice through the whole story. Change it under **Speakers**.
4. Choose the language to speak in. Translations fill in when you preview, and you can edit them. Each
   language keeps its own words and voices, so you can switch back and forth.
5. Panels stay up until their lines are finished. Set a longer time or another movement if you like, and
   click a picture to choose what the camera moves toward.
6. **Save video** makes an H.264 MP4 of up to ten minutes. It needs ffmpeg (`brew install ffmpeg`).
   **Save project** keeps your work, pictures included, in one file.

It moves a camera over the drawings. It doesn't animate the characters, remove the lettering in the
bubbles or add music. The studio can't tell who is speaking from a drawing, so you choose. Some Mac voices also offer alternate pitches for additional speakers.

The preview and export use the same drawing code. Each shot lasts a whole number of frames for consistent timing. Pictures and voices stay in memory. The video passes through
a temporary folder while ffmpeg joins it, and that folder is deleted straight after.

## How watching stays together

The sound's own clock runs everything. Each stretch of sound, each picture and each dubbed line has a
position in the show, and playing is that clock minus one offset. Pausing and jumping only change the
offset. Jumping outside the buffer starts a new generation. The server discards late answers from
the previous one. It can reuse the last 400 translations during this watch, even after a jump.
Stopping clears them.

## Check it

```sh
../benchmarks/.venv/bin/python -m unittest discover -s tests
node --test tests/*.test.js
```

These use stand-ins. The ones below use the real models, installed voices, ffmpeg and a disposable
Chrome for Testing. All dialogue is invented and made fresh each time.

```sh
node tests/mix.js                             # render and check the mix in Chrome without capturing a tab
export STUDIO_PYTHON=../benchmarks/.venv/bin/python
$STUDIO_PYTHON measure.py                      # dialogue left in the background, and processing time
$STUDIO_PYTHON measure_listening.py            # words, speakers, repeats and spare time without captions
$STUDIO_PYTHON measure_listening.py ko-last-0 --noise 2.5   # a scene from tests/controls.py under louder music
$STUDIO_PYTHON tests/fixture.py /tmp/scene ja  # a scene with a flash and a beep every five seconds
node tests/live.js /tmp/scene tab ja           # or `file`; add `moves` to pause and jump, `none` to skip captions
node tests/refuse.js /tmp/scene
node tests/comic_live.js /tmp/comic ja en,hi   # draws pages, makes videos and measures the decoded files
```

In the listening report, `heard_exactly` counts lines with matching letters, ignoring spaces, punctuation
and case. Of those matches, `word_breaks_wrong` counts lines where the groups of letters differ. For
example, an extra space in a Korean noun can change its translation without changing any letters.

Set `MIMICAST_HELPER` or `MIMICAST_BENCHMARKS` to use those folders from another checkout.
