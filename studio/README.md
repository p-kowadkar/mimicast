# Mimicast Studio

An optional player that runs beside the extension. You share a tab or open a video file, and it plays
here a few seconds later with new voices over the show's own music and effects. The extension can only
turn a video down, so its music goes quiet too. The studio separates the dialogue instead.

Everything runs on this computer. There's no key, no cloud fallback and no recording. Sound and picture
wait in memory and are cleared when you stop, close the page or leave it unattended for 90 seconds.

## Start on macOS

The studio uses the Python environment and models from the [tab benchmark](../benchmarks/README.md).
Set those up once, then from the project root run

```sh
cd studio
../benchmarks/.venv/bin/python studio.py
```

Open the link it prints in Chrome or Edge. The link holds a key for this run, so other pages can't use
the server. It listens on 127.0.0.1:8770 only. Use `--port` to change that.

## Watch

1. Choose the language to dub into. Load a caption file (.vtt or .srt) and say which language it's in.
   Translation happens on the Mac with the [languages you've installed](../README.md).
2. Press **Choose a tab**, pick the tab and turn on **Also share tab audio**. Chrome silences the tab
   itself while it's shared. Or press **Open a video file**.
3. A shared tab doesn't say what time its video is at. Type the time it shows and press **Set** as it
   gets there. The half-second buttons nudge it. Files need none of this.
4. Give any speaker another voice, or fix who said a line. Lines still to come use the change.

Turn the extension's dub off in the tab you share, or the studio will hear it as part of the show.
Pausing here keeps up to two minutes of a shared tab. You can jump back about 30 seconds, and anywhere
in a file. A jump outside what's buffered starts the wait again.

If a voice isn't ready when its line starts, the original dialogue plays. Some sites don't allow their
sound or picture to be shared. The studio doesn't try to get around that.

## How it stays together

The sound's own clock runs everything. Each stretch of sound, each picture and each dubbed line has a
position in the show, and playing is that clock minus one offset. Pausing and jumping only change the
offset. Every jump also starts a new generation, and the server refuses answers from an old one.

## Check it

```sh
../benchmarks/.venv/bin/python -m unittest discover -s tests
node --test tests/*.test.js
```

These use stand-ins. The ones below use the real models, installed voices, ffmpeg and a disposable
Chrome for Testing. All dialogue is invented and made fresh each time.

```sh
export STUDIO_PYTHON=../benchmarks/.venv/bin/python
$STUDIO_PYTHON measure.py                      # dialogue left in the background, and processing time
$STUDIO_PYTHON tests/fixture.py /tmp/scene ja  # a scene with a flash and a beep every five seconds
node tests/live.js /tmp/scene tab ja           # or `file`; add `moves` to pause, step back and jump
node tests/refuse.js /tmp/scene
```

Set `MIMICAST_HELPER` or `MIMICAST_BENCHMARKS` to use those folders from another checkout.
