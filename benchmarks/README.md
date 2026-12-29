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

## Speaker decisions during playback

Select **Measure speaker changes during playback** before choosing a tab.
This skips separation. Each second the page offers up to 12 seconds of the
original mix to the local analyzer. Only one analysis runs at a time. If it
falls behind, the page skips older windows. It then runs one full pass at the end.

For adjacent segments, compare whether the speaker stayed the same or changed.
Group numbers are local to each pass. A match needs at least 150 ms of overlap
and a lead of at least 10 ms over any other group. Use the last unambiguous
answer received by the deadline, including processing time. The display reports
the first such answer's delay across all segments with a decision. It also shows
how often the answer by each deadline differs from the full pass.
Live segment boundaries come from that final pass. This is a retrospective
timing check and cannot establish accuracy or identify a cast member.

For a control with known labels, run this from `benchmarks/` with the server running.

```sh
.venv/bin/python measure.py --balanced --rolling
```

This streams new synthetic Japanese and Korean speech at playback speed.
Each language has three voices, four changes and four continuations.
The script uses known line times and speaker labels only for scoring. It
reports decisions by 0, 1500 and 3000 ms after each new line starts, including
missing decisions and disagreements. These are hypothetical delays for
observation alone. They exclude translation, speech generation and playback.

## Returning speakers

From `benchmarks/`, run the following checks with the prepared environment.
They use fresh macOS speech and the local character model. No server or
previously saved clips are needed.

```sh
.venv/bin/python -m unittest test_continuity
.venv/bin/python continuity.py
.venv/bin/python continuity.py --observe 1 --offset-ms -250
```

For each of two Japanese and two Korean scenes the script compares the same
noisy mix with a 12-second lookback and with all earlier cues in that scene
(`lookback_s: null`). It knows the cue boundaries. It uses at most the first
1.5 seconds of each cue to decide, then uses the completed cue only for later
matches. The generator's voice labels are withheld until scoring. Short or
overlapping speech and ties between people can go unassigned. Use `--observe`
to vary the available seconds and `--offset-ms` to shift the caption times.

- `correct / adjacent` counts correct same-speaker or change decisions.
- `kept / returns` checks whether a speaker returning after another person
  gets their first voice back and a different voice from the preceding line.
  An unknown on either side counts as a miss.
- `grouped / total` measures anonymous groups after one-to-one matching.
  None of these scores measures character names.
- `feature_p50_ms` measures median audio preprocessing and embedding time per
  sample. It excludes waiting for speech, matching, synthesis and playback.

## Speaker profiles and changes inside a caption

From `benchmarks/`, use the prepared local models and fresh macOS speech.

```sh
.venv/bin/python -m unittest test_profiles
.venv/bin/python profiles.py --mix-only
.venv/bin/python profiles.py
.venv/bin/python profiles.py --observe 1
```

For each of the same four scenes, compare the noisy mix and isolated dialogue.
Both use known turn times. Each decision gets up to the first 1.5 seconds
by default. The script cuts the audio **before** separation and pads with
silence, so the separator cannot use the next word outside the cutoff.
Later matches can use completed turns. The `combined` vector gives equal
weight to the character and speaker models and requires both to be usable.

- `nearest` uses the closest earlier example. `mean` uses each group's
  normalized average. Both start a new group below 0.45 cosine similarity.
- `cautious` uses the mean and leaves a turn unresolved within 0.10 below
  that cutoff or when the top two scores differ by less than 0.05.
  `relaxed` uses the same rules at 0.30. The cutoffs are experimental.
- `joined` counts pairs of different speakers given the same voice.
  `split` counts same-speaker pairs given different voices. `unknown_pairs`
  counts pairs with at least one unresolved turn. Check these alongside
  `grouped`, `assigned` and `kept` before accepting a higher match rate.
- `extract_p50_ms` measures both models together per distinct input,
  including any separation. It excludes waiting for audio and playing a dub.

The separate `offline` row uses the whole scene, including future audio.
It counts a change if adjacent non-overlapping turns of at least 350 ms
have different speakers. Each detected onset can match one true change
within 350 ms. `inside_cues` counts proposed changes when each successive
pair of lines shares a caption, including pairs from the same speaker.
`exact_cues / total_cues` checks all changes within each such caption
with no misses or extras.
`diarization_s` excludes separation. None of these retrospective results
feed the turn matcher or the player.

## Speaker grouping across windows

On a Mac with the models prepared, run `.venv/bin/python compare_scene.py` from this directory.
It makes fresh Japanese and Korean lines and compares the same voices in quiet and noisy scenes.
The expected speakers and exact line boundaries are known. The matcher sees only each audio segment
and its times. A pair of lines from the same speaker is counted as `kept` if both receive the same
nonempty ID. Otherwise it is `missed`. A pair from different speakers given the same ID is `merged`.
`unanswered` counts individual lines without a prediction. These fixtures exercise grouping, not
segmentation or real actors. Some dialogue repeats. No viewer recordings are used.

Studio compares voice features first. Once an anonymous speaker has two or more pitch measurements,
a change outside their usual range can weaken the match. A similar pitch alone cannot identify a
speaker. Check both false merges and missed returns because expressive speech can change register.

## Corrections as speaker references

Run `.venv/bin/python references.py` with the same local models. Each of
three voices reads two reference sentences. The first round provides labels.
The second round is treated as either unlabelled or corrected by a viewer.
Only confirmed, completed speech can become an example for later matches.
Each prediction sees up to 0.75 or 1.5 seconds of a new line. The benchmark
scores known voices separately from false matches on unseen voices. Reference
lines do not earn points. The test uses fresh synthetic speech, adds noise
and saves no voice profiles. This comparison runs outside the extension.

### Caption timing and short replies

Run `.venv/bin/python speaker_windows.py` from this directory with Node, the
local models and macOS voices installed. Each Japanese and Korean scene starts
with two confirmed examples per familiar voice. The test changes the length
of replies and introduces voices that have no examples. Only the opening
examples teach the matcher. The remaining labels are used for scoring.

The same generated audio is tested with accurate times, then shifted by
250, 500 and 1000 ms in both directions. The separate `transcript` case rounds
each start down to a whole second and uses the player's row parser to infer
ends. It assumes one row per turn. A real transcript can merge multiple turns.

Compare both cosine cutoffs at the cue start, after up to 0.75 or 1.5 seconds,
and on hypothetical replay with the entire cue already analyzed. Each output
row reports one setting. Compare settings on the same turns. Adding them
together would count the same voices repeatedly.

- Check `correct`, `wrong` and `unresolved` for familiar voices alongside
  `false_matches` for unfamiliar voices. A stricter cutoff can reject both.
- `recovered` counts correct returns after an intervening speaker within
  the test passage. The opening examples do not count as returns.
- `by_caption` and `by_speech` count assignments available at the caption
  start and the actual generated line start, including wrong assignments.
  These are optimistic bounds before inference and synthesis costs.
  Check `no_overlap` for assignments from windows containing none of the
  intended line. An early answer can come entirely from the preceding voice.

The experiment stores no audio or profiles and makes no playback decisions.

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

## First-watch helper timing

From the project root, use Python without an API key or a running helper.

```sh
python3 benchmarks/timeline.py
python3 benchmarks/first_watch.py
```

`timeline.py` computes expected outcomes from the virtual player clock in
`tests/fixtures/first_watch.json`. Delays and lead times are real-time
milliseconds. Cue and playhead positions are media milliseconds. Each seek
opens a new generation. Percentiles use nearest rank and include sample counts.

`first_watch.py` runs a temporary helper and fake provider on loopback. It
casts and requests the four synthetic lines in order, then repeats from cache.
The cold and warm measurements start at the cast request and stop when the
first clip response arrives. The separate reference uses the fixture's clock.
Neither run measures audible playback, cuts or actual billing.

On a Mac with two installed English voices, run `python3 benchmarks/local_watch.py`.
It starts a helper on a free port with empty storage, no key and the Sarvam
client blocked. Two labelled speakers say the same original sentence. The
check requires distinct non-silent WAVs and an exact cache match on replay.
Response times start at the cast request and end at the first WAV. The
temporary files are removed on exit. Nothing is played through the speakers.

For diagnostics, a client can add an optional `trace` object to `/clip` or
`/cast` with opaque `session_id`, `generation`, `cue_id`, `revision` and
`attempt`. Cast defaults to cue `cast`. Include `media_ms`, `cue_start_ms`,
`rate` and, while playing, `budget_ms` (time to the cue excluding late grace).
The helper echoes accepted fields in `X-Mimicast-Trace`. Use the existing helper
token to read `GET /trace?session_id=...`. The last 4096 events across sessions
stay in memory. Join by request IDs. Each `elapsed_ms` starts at helper receipt.
Subtract `queued` from `acquired` to measure waiting for an identical clip.
Never subtract clocks from different processes.

To match locally exported timings, run
`python3 benchmarks/timeline.py --match player.json helper.json` with the
player timing export and the helper trace response. Keep these files out of Git.
Each dispatch gets one row. Missing events yield nulls, including when the
trace has wrapped. A cache hit has no synthesis measurement. The fake run
counts calibration characters separately from generated dialogue.

For local unit tests, install the repository's test dependencies first.

```sh
(cd ../tests && npm ci)
node --test live.test.js
.venv/bin/python -m unittest test_benchmark
```

## Translation without speech recognition

From the project root, use the same Mac developer tools and installed translation packs as the helper.
The first check uses fixed English sentences and needs no language packs. The second uses only
invented Japanese and Korean lines. Pass --source ko or --target hi to narrow the language pairs.

```sh
checks=$(mktemp -d)
swiftc helper/meaning.swift tests/meaning_checks.swift -o "$checks/meaning"
"$checks/meaning"
python3 benchmarks/translation.py --lines
```

Compare who acts, requests versus statements, negation and direction with the intended meaning.
The descriptions are guides for review. This targeted set does not measure overall translation
accuracy. The first eight lines include compilation on the first call in the process. The warm
run translates all sixteen lines per source, with no recognition, voice synthesis or playback time.
