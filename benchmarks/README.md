# Listen to a playing tab

This is a standalone audio experiment. It runs without Mimicast's extension, helper,
saved clips, captions, cast or API key. It separates dialogue from the background and
compares two ways of grouping speakers. It doesn't translate, generate a dub or change
the player's sound.

## Start on macOS

Tested with Python 3.12 on Apple Silicon. From the project root, run

```sh
cd benchmarks
uv venv --python 3.12
uv pip install -r requirements.txt
.venv/bin/python prepare.py
.venv/bin/python live.py
```

Preparation downloads checksum-pinned model files under `.local/models` and checks
Japanese, Korean and English speech recognition on the bundled examples. Review each
model's terms before using it outside this experiment. For subsequent runs just start
`live.py`. It uses Metal if available. Pass `--device cpu` to test the CPU.

1. Play a video you can capture with dubbing turned off. Start a few seconds before
   the exchange you want to hear.
2. Open [the local benchmark](http://127.0.0.1:8766/), click **Choose a tab**,
   select the video tab and enable **Share tab audio**. A browser supporting tab
   audio is required. Some players restrict capture.
3. Finish early or let it stop at the selected limit. Listen for missing words
   in **Dialogue** and voices or lost effects in **Background**. Switch between
   the original and isolated analyses to check a returning voice or a short reply.

The [browser picker](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia)
requires video permission for tab sharing. The page disables the video track and
processes only mono audio. It never asks for a microphone. Samples go to the loopback
server as 44.1 kHz float PCM. Live audio and analysis stay in memory. Clear releases the
playback URLs. Close the page and stop the server with Ctrl+C when done.

## Read the measurements

- [DBS-TIGER-DnR](https://huggingface.co/JusperLee/DBS-TIGER-DnR) runs in six-second
  windows with three seconds of overlap. The first result includes time spent collecting
  the first window. A steady processing time under three seconds per window keeps
  separation caught up. Playback controls become available after capture ends.
- Both full-recording passes run after capture. Each uses pyannote segmentation
  and WeSpeaker via [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). On the same
  segments, [character embeddings](https://huggingface.co/aloxaf/anime-speaker-embedding-char-onnx)
  use average-linkage clustering with an experimental 0.45 cosine similarity cutoff.
  They skip detected overlaps and turns under 350 ms. Numbers are independent in each
  column and pass. They cannot identify a character by name.
- SenseVoice estimates language, event and emotion per segment. Longer turns split
  every 12 seconds. The dBFS column shows mean-square level. A louder line alone
  doesn't establish its emotion. Peak memory is the server process high-water mark
  across runs and excludes browser memory and separately allocated GPU buffers.

## Repeatable checks

In another terminal, from `benchmarks/`, with the server running and Node installed,
run either of these commands.

```sh
.venv/bin/python measure.py
.venv/bin/python measure.py --repeat --pace
```

These synthesize new Japanese and Korean conversations with macOS voices, add
deterministic noise and impacts, and feed the browser's actual window queue. The
second test includes consecutive lines by a single speaker and feeds samples at
playback speed. Add `--listen` to save just these synthetic comparisons in `.local/`.

The test assigns each line the voice with the most time overlap. `grouped` uses the
best one-to-one mapping of anonymous groups to test voices after inference. Ties and
unknowns count as misses. `change_f1` checks speaker changes between lines.
`nearest_voice_known_spans` is a separate diagnostic given exact boundaries. SDR
compares each result with its clean reference in dB. Listen for leakage even if SDR
improves. These synthetic tests cannot predict acting quality on real shows.

`python3 scene.py` optionally checks an existing Kosys! #3.4 **text cast** against
[OPAP-JP's storyboard](https://kosys.gitlab.io/kosys-ep03/docs/storyboard/S11/)
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). It has no role in capture
or inference.

For local unit tests, install the repository's test dependencies first.

```sh
(cd ../tests && npm ci)
node --test live.test.js
.venv/bin/python -m unittest test_benchmark
```
