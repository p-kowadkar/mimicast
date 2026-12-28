"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parse, fromRows, choose, spoken } = require("../extension/lib/captions.js");
const { readWav, trim, stretch, fit } = require("../extension/lib/audio.js");

const brief = (lines) => lines.map((l) => [l.start, l.end, l.text]);

test("keeps dialogue after a sound direction without saying the direction", () => {
  assert.equal(spoken("Panting: Wait for me."), "Wait for me.");
  assert.equal(spoken(">> GASPING：Where?"), "Where?");
  assert.equal(spoken("– Laughing: Again?"), "Again?");
  assert.equal(spoken("Sobbing:"), "");
  assert.equal(spoken("The sign says Panting: pause here."), "The sign says Panting: pause here.");
  assert.equal(spoken("Panting is normal."), "Panting is normal.");
});

test("reads YouTube's json3", () => {
  const lines = parse(JSON.stringify({ events: [
    { tStartMs: 0, dDurationMs: 9000, id: 1, wpWinPosId: 1 },
    { tStartMs: 1200, dDurationMs: 2000, segs: [{ utf8: "Who took" }, { utf8: "\nmy lunch?" }] },
    { tStartMs: 1500, dDurationMs: 100, aAppend: 1, segs: [{ utf8: "\n" }] },
    { tStartMs: 4000, dDurationMs: 1500, segs: [{ utf8: "[door slams]" }] },
    { tStartMs: 6000, dDurationMs: 1000, segs: [{ utf8: "Not me &amp; not him." }] },
  ] }));
  assert.deepEqual(brief(lines), [[1.2, 3.2, "Who took my lunch?"], [4, 5.5, ""], [6, 7, "Not me & not him."]]);
  assert.equal(lines[1].raw, "[door slams]");
});

test("reads both XML forms", () => {
  assert.deepEqual(brief(parse('<?xml version="1.0"?><timedtext format="3"><body><p t="1000" d="1500">It&#39;s <s>here</s></p></body></timedtext>')), [[1, 2.5, "It's here"]]);
  assert.deepEqual(brief(parse('<transcript><text start="1.5" dur="2">Don&amp;#39;t</text></transcript>')), [[1.5, 3.5, "Don't"]]);
});

test("reads WebVTT and SRT files", () => {
  assert.deepEqual(brief(parse("WEBVTT\n\nNOTE hi\n\n00:01.000 --> 00:02.500 align:start\n<i>Run!</i>\n")), [[1, 2.5, "Run!"]]);
  assert.deepEqual(brief(parse("\ufeff1\r\n00:01:01,000 --> 00:01:02,500\r\nTwo\r\nrows\r\n\r\n2\r\n01:00:00,000 --> 01:00:01,000\r\nLater\r\n")), [[61, 62.5, "Two rows"], [3600, 3601, "Later"]]);
});

test("reads the transcript panel's data and its rows", () => {
  const data = { actions: [{ deep: { items: [
    { transcriptSegmentRenderer: { startMs: "500", endMs: "1500", snippet: { runs: [{ text: "One" }] } } },
    { transcriptSegmentRenderer: { startMs: "2000", endMs: "3000", snippet: { simpleText: "Two" } } }] } }] };
  assert.deepEqual(brief(parse(JSON.stringify(data))), [[0.5, 1.5, "One"], [2, 3, "Two"]]);
  assert.deepEqual(brief(fromRows([{ time: "1:02", text: "A" }, { time: "1:01:00", text: "B" }])), [[62, 3660, "A"], [3660, 3664, "B"]]);
});

test("gives an empty list for anything unreadable", () => {
  for (const bad of ["", null, undefined, "{", "<html>", "hello", "{}", "null"]) assert.deepEqual(parse(bad), []);
});

test("says the words and leaves out everything else", () => {
  assert.equal(spoken("（アカネ）待って"), "待って");
  assert.equal(spoken("AKANE: Wait -- what?"), "Wait -- what?");
  assert.equal(spoken("- Hi. - Hello."), "Hi. Hello.");
  assert.equal(spoken("a well-known no-show"), "a well-known no-show");
  assert.equal(spoken("♪ la la la ♪"), "");
  assert.equal(spoken("..."), "");
  assert.equal(spoken("Listen: it's gone"), "Listen: it's gone");
  assert.equal(spoken("It's 10:30"), "It's 10:30");
});

test("prefers a person's captions over automatic ones", () => {
  const tracks = [{ languageCode: "en", kind: "asr" }, { languageCode: "ja", kind: "" }, { languageCode: "en-GB", kind: "" }];
  assert.equal(choose(tracks, "en-IN").languageCode, "en-GB");
  assert.equal(choose(tracks, "ja-JP").languageCode, "ja");
  assert.equal(choose(tracks, "hi-IN"), null);
});

const RATE = 24000;
const wave = (seconds, hertz, rate = RATE) => Float32Array.from({ length: seconds * rate }, (_, i) => 0.4 * Math.sin((2 * Math.PI * hertz * i) / rate));
const pitch = (samples) => {
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) if (samples[i - 1] < 0 && samples[i] >= 0) crossings++;
  return crossings / (samples.length / RATE);
};

test("cuts silence from both ends", () => {
  const padded = new Float32Array(RATE * 2);
  padded.set(wave(1, 200), RATE / 2);
  const seconds = trim(padded, RATE).length / RATE;
  assert.ok(seconds > 1 && seconds < 1.12, `${seconds}`);
  assert.equal(trim(new Float32Array(RATE), RATE).length, 0);
});

test("changes speed and keeps the pitch", () => {
  for (const speed of [0.75, 1.1, 1.25, 1.5, 2]) {
    const out = stretch(wave(2, 200), RATE, speed);
    assert.ok(Math.abs(out.length / RATE - 2 / speed) < 0.08, `length at ${speed}: ${out.length / RATE}`);
    assert.ok(Math.abs(pitch(out) - 200) < 5, `pitch at ${speed}: ${pitch(out)}`);
    assert.ok(out.every((s) => Math.abs(s) < 0.45), `clipping at ${speed}`);
  }
});

test("fits a long line, and says what's left over", () => {
  assert.deepEqual(fit(1, 2, 1.25), { speed: 1, cut: 0 });
  assert.deepEqual(fit(2.2, 2, 1.25), { speed: 1.1, cut: 0 });
  assert.deepEqual(fit(3, 2, 1.25), { speed: 1.25, cut: 3 / 1.25 - 2 });
});

test("reads a WAV with an unknown length, and refuses other files", () => {
  const bytes = new Uint8Array(48);
  const view = new DataView(bytes.buffer);
  [..."RIFF"].forEach((c, i) => { bytes[i] = c.charCodeAt(0); });
  [..."WAVEfmt "].forEach((c, i) => { bytes[8 + i] = c.charCodeAt(0); });
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true); view.setUint16(34, 16, true);
  [..."data"].forEach((c, i) => { bytes[36 + i] = c.charCodeAt(0); });
  view.setUint32(40, 0xffffffff, true); view.setInt16(44, 16384, true);
  assert.deepEqual(readWav(bytes), { samples: Float32Array.of(0.5, 0), rate: RATE });
  assert.equal(readWav(new Uint8Array(100)), null);
});
