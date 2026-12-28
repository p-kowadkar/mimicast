"use strict";
// One caption can hold more than one speaker. It's only split where the caption itself marks the change.
const test = require("node:test");
const assert = require("node:assert/strict");
const { parse, fromRows } = require("../extension/lib/captions.js");

const srt = (text) => `1\n00:00:01,000 --> 00:00:04,000\n${text}\n`;
const json3 = (...segs) => JSON.stringify({ events: [{ tStartMs: 1000, dDurationMs: 3000, segs: segs.map((s) => (typeof s === "string" ? { utf8: s } : s)) }] });
const one = (text) => parse(text)[0];
const parts = (line) => line.parts?.map((p) => (p.name ? `${p.name}| ${p.text}` : p.text));
const split = (text) => parts(one(srt(text)));

test("two names on different rows are two parts, in order, without their labels", () => {
  const line = one(srt("MIRA: Where is the boat?\nTOMAS: It left."));
  assert.deepEqual(parts(line), ["MIRA| Where is the boat?", "TOMAS| It left."]);
  assert.equal(line.text, "Where is the boat? It left.");
  assert.equal(line.raw, "MIRA: Where is the boat? TOMAS: It left.");
  assert.deepEqual([line.index, line.start, line.end], [0, 1, 4]);
  assert.deepEqual(split("Mira: Where is it?\nTomás: Gone."), ["Mira| Where is it?", "Tomás| Gone."]);
  assert.deepEqual(split("アカネ：どこ？\nトマス：あそこ。"), ["アカネ| どこ？", "トマス| あそこ。"]);
  assert.deepEqual(split("मीरा: नाव कहाँ है?\nतोमस: चली गई।"), ["मीरा| नाव कहाँ है?", "तोमस| चली गई।"]);
  assert.deepEqual(split("JEAN-LUC: Stop.\nWOMAN 2: Why?"), ["JEAN-LUC| Stop.", "WOMAN 2| Why?"]);
});

test("wrapped rows stay with whoever is talking, and someone can come back", () => {
  assert.deepEqual(split("MIRA: Where is\nthe boat?\nTOMAS: It left.\nMIRA: Oh."), ["MIRA| Where is the boat?", "TOMAS| It left.", "MIRA| Oh."]);
  assert.deepEqual(split("MIRA:\nWhere is it?\nTOMAS:\nGone."), ["MIRA| Where is it?", "TOMAS| Gone."]);
  assert.deepEqual(split("- Where were you\nlast night?\n- Home."), ["Where were you last night?", "Home."]);
});

test("WebVTT voice tags, wherever they are in the cue", () => {
  const vtt = (text) => one(`WEBVTT\n\n00:01.000 --> 00:04.000\n${text}\n`);
  assert.deepEqual(parts(vtt("<v Mira>Where is it?</v> <v.loud Tom &amp; Co>Gone.</v>")), ["Mira| Where is it?", "Tom & Co| Gone."]);
  assert.deepEqual(parts(vtt("<v Mira>Where\n<i>is</i> it?\n<v Tomas>Gone.")), ["Mira| Where is it?", "Tomas| Gone."]);
  assert.equal(vtt("<v Mira>Where is it?\n<v Tomas>Gone.").text, "Where is it? Gone.");
  for (const same of ["<v Mira>Where is it?</v>", "<v Mira>Where</v>\n<v Mira>is it?</v>", "<v Mira>Where is it?</v>\n<v Tomas>[sighs]</v>"]) {
    assert.equal(vtt(same).parts, undefined);
    assert.equal(vtt(same).text, "Where is it?");
  }
});

test("paired dashes on their own rows", () => {
  assert.deepEqual(split("- Is it late?\n- Very."), ["Is it late?", "Very."]);
  assert.deepEqual(split("–Really?\n–Yes"), ["Really?", "Yes"]);
  assert.equal(one(srt("- Really?\n- Yes")).text, "Really? Yes");
  assert.equal(one(srt("- Yes\n- Really?")).text, "Yes. Really?", "a stop between two people");
  assert.deepEqual(split("- MIRA: Is it late?\n- TOMAS: Very."), ["MIRA| Is it late?", "TOMAS| Very."]);
  assert.deepEqual(split("- 遅い？\n- うん"), ["遅い？", "うん"]);
});

test("chevrons mark a change, even in the middle of a row", () => {
  assert.deepEqual(split(">> Is it late?\n>> Very."), ["Is it late?", "Very."]);
  assert.deepEqual(split("Is it late? &gt;&gt; Very."), ["Is it late?", "Very."]);
  for (const single of [">> Is it late?", "Shift it: 8 >> 2 is 2.", ">>> Good evening."]) assert.equal(split(single), undefined, single);
});

test("the same marks in YouTube's formats and off the page", () => {
  const want = ["MIRA| Where is it?", "TOMAS| Gone."];
  const rows = "MIRA: Where is it?\nTOMAS: Gone.";
  const segment = { simpleText: rows, timestamp: "0:01" };
  assert.deepEqual(parts(one(json3("MIRA: Where", " is it?", "\n", "TOMAS: Gone."))), want);
  assert.deepEqual(parts(one('<timedtext format="3"><body><p t="1000" d="3000">MIRA: Where is it?<br/>TOMAS: Gone.</p></body></timedtext>')), want);
  assert.deepEqual(parts(one('<timedtext format="3"><body><p t="1000" d="3000">MIRA: Where is it?\nTOMAS: Gone.</p></body></timedtext>')), want);
  assert.deepEqual(parts(one(`<transcript><text start="1" dur="3">${rows}</text></transcript>`)), want);
  assert.deepEqual(parts(one(JSON.stringify({ a: [{ transcriptSegmentViewModel: segment }] }))), want);
  assert.deepEqual(parts(one(JSON.stringify({ a: [{ transcriptSegmentRenderer: { startMs: "1000", endMs: "4000", snippet: { runs: [{ text: "MIRA: Where is it?\n" }, { text: "TOMAS: Gone." }] } } }] }))), want);
  assert.deepEqual(parts(fromRows([{ time: "0:01", text: "MIRA: Where is it?TOMAS: Gone.", rows }])[0]), want);
});

test("a part has a time only where the captions give one", () => {
  const starts = (line) => line.parts.map((p) => p.start);
  assert.deepEqual(starts(one(json3({ utf8: "- Late?" }, { utf8: "\n" }, { utf8: "- Very.", tOffsetMs: 1400 }))), [1, 2.4]);
  assert.deepEqual(starts(one(json3({ utf8: "Late?" }, { utf8: " >>", tOffsetMs: 900 }, { utf8: " Very.", tOffsetMs: 1100 }))), [1, 1.9]);
  assert.deepEqual(starts(one('<timedtext format="3"><body><p t="1000" d="3000"><s>- Late?\n</s><s t="1400">- Very.</s></p></body></timedtext>')), [1, 2.4]);
  assert.deepEqual(parts(one(json3({ utf8: "<v Mira>Late? <v" }, { utf8: " Tomas>Very.", tOffsetMs: 1400 }))), ["Mira| Late?", "Tomas| Very."], "and it never shows");
  assert.deepEqual(starts(one(json3("- Late?\n- Very."))), [undefined, undefined]);
  assert.deepEqual(starts(one(json3({ utf8: "- Late?\n- Very", tOffsetMs: 0 }, { utf8: " late.", tOffsetMs: 1400 }))), [1, undefined], "a time in the middle of a part isn't its start");
  assert.deepEqual(starts(one(json3({ utf8: "- Late?\n" }, { utf8: "- Very.", tOffsetMs: 9000 }))), [1, undefined], "nor one outside the caption");
});

test("ordinary captions are never split", () => {
  for (const text of [
    "I told you to leave\nthe lamp on.", "Where is it?\nIt's gone.", "He left.\nShe stayed.\nWe waited.",
    "- Is it late?", "I was going to\n- wait.", "Is it late?\n- Very.", "It was late --\n-- very late.", "—and then\n—he left.",
    "Buy these:\n- Milk.\n- Eggs.", "- Milk\n- Eggs\n- Bread", "- two cups.\n- one spoon.", "1. Mix.\n2. Pour.", "-5 degrees.\n-10 degrees.",
    "10:30: The train.\n11:15: The boat.", "It's 10:30.\nWe left at 9:15.", "Mary-\nJane is here.", "Jean-Luc: Wait\nfor Mary-Jane.",
    "MIRA: Where is it?\nMIRA: Tell me.", "Mira: Where is it?\nMIRA: Tell me.", "MIRA: Where is it?\nIt was here.",
    "He said: go.\nShe said: no.", "Listen: it's gone.\nLook: the boat.", "Breakfast: Eggs.\nLunch: Soup.", "Monday: Closed.\nTuesday: Open.",
    "STEP 1: Mix.\nSTEP 2: Pour.", "TIME: 10:30.\nPLACE: The pier.", "NOTE: Wet paint.\nWARNING: No swimming.", "Flour: two cups\nSugar: one cup",
    "Music: Slow piano.\nLaughter: Far away.", "[MIRA] Wait.\n[door slams]", "[door slams]\nWait.", "(sighs)\nFine.",
    "- [door slams]\n- Wait.", "MIRA: Wait.\nMUSIC: Slow piano.", "MIRA: Wait.\nTOMAS: [sighs]", "♪ la la ♪\n♪ la la la ♪", "- ♪ la la ♪\n- Wait.",
    "https://a.example\nhttp://b.example", "What?! No...\nYes; no: maybe.",
  ]) assert.equal(split(text), undefined, text);
});

test("labels inside a caption aren't read out, and dialogue isn't lost", () => {
  const text = (rows) => one(srt(rows)).text;
  assert.equal(text("MIRA: Where is it?\nMIRA: Tell me."), "Where is it? Tell me.");
  assert.equal(text("MIRA: Wait.\nTOMAS: [sighs]"), "Wait.");
  assert.equal(text("MIRA: [sighs]\nTOMAS: Wait."), "Wait.");
  assert.equal(text("- Listen: it's gone.\n- What?"), "Listen: it's gone. What?");
  assert.equal(text("Breakfast: Eggs.\nLunch: Soup."), "Breakfast: Eggs. Lunch: Soup.");
  assert.equal(text("Is it late?\n- Very."), "Is it late? Very.");
});
