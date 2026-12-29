"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { Lines, split, shape } = require("../web/lines.js");
const { Feed, HOP, WINDOW, RATE } = require("../web/feed.js");
const Sound = require("../../extension/lib/audio.js"), Captions = require("../../extension/lib/captions.js");

const turn = () => new Promise((r) => setImmediate(r));
const cue = (start, end, text = `line at ${start}`) => ({ start, end, text, raw: text });

function setup(options = {}) {
  const asked = [], clips = [], placed = [], missed = [], failed = [];
  const at = { now: 0 };
  const lines = new Lines({
    now: () => at.now,
    ask: async (rows) => { asked.push(rows); return rows.map((r) => ({ ...r, who: "voice-1" })); },
    clip: (line, signal) => new Promise((done, bad) => {
      const clip = { line, signal, done: () => done("sound"), bad };
      signal.addEventListener("abort", () => bad(Object.assign(new Error("gone"), { name: "AbortError" })));
      clips.push(clip);
    }),
    place: (line) => placed.push(line.text), missed: (line) => missed.push(line.text), failed: (e) => failed.push(e.message), ...options,
  });
  return { lines, asked, clips, placed, missed, failed, at };
}

test("a caption is asked for once its sound has been heard, and only once", async () => {
  const { lines, asked } = setup();
  lines.load([cue(1, 3), cue(5, 7), cue(8, 20)], 0);
  lines.hear(6);
  lines.hear(9);
  lines.hear(12);
  await turn();
  assert.deepEqual(asked.map((rows) => rows.map((r) => r.start)), [[1], [5], [8]]);
});

test("caption times follow the video's own clock", async () => {
  const { lines, asked } = setup();
  lines.load([cue(395, 398), cue(401, 403)], 399);
  lines.hear(6);
  await turn();
  assert.deepEqual(asked[0].map((r) => [r.start, r.end]), [[2, 4]]);
});

test("three voices at a time, the earliest line first", async () => {
  const { lines, clips, placed } = setup();
  lines.load([4, 3, 2, 1].map((s) => cue(s, s + 0.5)), 0);
  lines.hear(6);
  await turn();
  assert.deepEqual(clips.map((c) => c.line.start), [1, 2, 3]);
  clips[0].done();
  await turn();
  assert.equal(clips[3].line.start, 4);
  assert.deepEqual(placed, ["line at 1"]);
});

test("a jump calls off what is on its way, and a late answer is never placed", async () => {
  const { lines, clips, placed, missed, failed } = setup();
  lines.load([cue(1, 2)], 0);
  lines.hear(6);
  await turn();
  const [old] = clips;
  lines.reset();
  assert.ok(old.signal.aborted);
  old.done();
  await turn();
  assert.deepEqual([placed, missed, failed], [[], [], []]);
});

test("an answer about speakers from before a jump is dropped", async () => {
  let answer;
  const { lines, clips } = setup({ ask: () => new Promise((r) => { answer = r; }) });
  lines.load([cue(1, 2)], 0);
  lines.hear(6);
  await turn();
  lines.reset();
  answer([{ id: "old", start: 1 }]);
  await turn();
  assert.equal(clips.length, 0);
  assert.equal(lines.stale, 1);
});

test("a changed voice is made again only for lines still to come", async () => {
  const { lines, clips, at } = setup();
  lines.load([cue(1, 2), cue(4, 5)], 0);
  lines.hear(6);
  await turn();
  clips.forEach((c) => c.done());
  await turn();
  at.now = 2;
  assert.deepEqual(lines.redo((l) => l.who === "voice-1").map((l) => l.start), [4]);
  assert.equal(clips.length, 3);
});

test("a failed voice counts as missed and says why", async () => {
  const { lines, clips, missed, failed } = setup();
  lines.load([cue(1, 2)], 0);
  lines.hear(6);
  await turn();
  clips[0].bad(new Error("Voice failed."));
  await turn();
  assert.deepEqual([missed, failed], [["line at 1"], ["Voice failed."]]);
});

test("directions stick to one speaker without changing the cast or the spoken text", () => {
  const cues = Captions.parse("WEBVTT\n\n00:01.000 --> 00:05.000\n<v Mira>（小声）Go.</v>\n<v Jo>[shouting] Wait.</v>\n<v Mira>Okay.</v>");
  assert.deepEqual(cues[0].parts, [
    { name: "Mira", text: "Go." }, { name: "Jo", text: "Wait." }, { name: "Mira", text: "Okay." },
  ]);
  assert.deepEqual(split(cues).map(l => [l.raw, l.text]), [["（小声）", "Go."], ["[shouting]", "Wait."], ["", "Okay."]]);
});

test("each person in a shared caption gets a line", () => {
  const timed = Captions.parse("WEBVTT\n\n00:01.000 --> 00:05.000\n<v Mira>Where is it?</v>\n<00:03.000><v Jo>Over there.</v>");
  assert.deepEqual(split(timed).map((l) => [l.name, l.start, l.end]), [["Mira", 1, 3], ["Jo", 3, 5]]);
  const untimed = Captions.parse("WEBVTT\n\n00:01.000 --> 00:05.000\n- Where is it?\n- Over there!");
  const rows = split(untimed);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].end === rows[1].start && rows[1].end === 5);
});

test("a line gets the pause after it, but not the next person's turn", () => {
  assert.deepEqual(split([cue(1, 2), cue(2.5, 3), cue(9, 10)]).map((l) => l.room), [1.5, 2, 2.5]);
});

test("a long clip is sped up, then cut to its slot", () => {
  const samples = Float32Array.from({ length: 24000 * 3 }, (_, i) => 0.5 * Math.sin(i / 20));
  const fits = shape(Sound, { samples, rate: 24000 }, 5);
  assert.equal(fits.cut, 0);
  const tight = shape(Sound, { samples, rate: 24000 }, 1);
  assert.ok(tight.cut > 0);
  assert.equal(tight.samples.length, 24000);
});

test("windows overlap, go one at a time and never skip", async () => {
  const sent = [], parts = [];
  let waiting = 0;
  const feed = new Feed({ failed: assert.fail, ready: (p) => parts.push([p.at, p.length, p.heard]),
    send: async (at, mid) => { assert.equal(++waiting, 1); sent.push([at, mid[0], mid[HOP]]); await turn(); waiting--; return {}; } });
  for (let i = 0; i < 4 * HOP; i += 4410) feed.add(new Float32Array(4410).fill(i / RATE + 1), new Float32Array(4410));
  for (let i = 0; i < 10; i++) await turn();
  assert.deepEqual(sent, [[0, 1, 4], [HOP, 4, 7], [2 * HOP, 7, 10]]);
  feed.add(new Float32Array(RATE), new Float32Array(RATE));
  feed.finish();
  for (let i = 0; i < 10; i++) await turn();
  assert.deepEqual(parts.at(-1), [4 * HOP, RATE, 4 * HOP + RATE]);
  assert.ok(feed.finished && feed.blocks.length === 0);
  assert.equal(sent.at(-1)[2], 0);
  assert.equal(WINDOW, 2 * HOP);
});

test("sound that arrives after closing goes nowhere", async () => {
  let done;
  const feed = new Feed({ failed: assert.fail, ready: assert.fail, send: () => new Promise((r) => { done = r; }) });
  feed.add(new Float32Array(WINDOW), new Float32Array(WINDOW));
  feed.close();
  done({});
  await turn();
  feed.add(new Float32Array(WINDOW), new Float32Array(WINDOW));
  assert.equal(feed.blocks.length, 0);
});

test("hearing nothing changes nothing, and what's heard is voiced in order", async () => {
  const placed = [], replies = [[], [{ id: "h0-2", start: 9, end: 10 }, { id: "h0-1", start: 7, end: 8 }]];
  let known = 0;
  const lines = new Lines({ now: () => 0, ask: null, clip: async () => ({}), place: (l) => placed.push(l.id), missed() {}, known: () => known++, failed: assert.fail });
  await lines.request(async () => replies.shift());
  assert.equal(known, 0);
  await lines.request(async () => replies.shift());
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([known, placed], [1, ["h0-1", "h0-2"]]);
});

test("correcting a voice leaves this reading alone and replaces it on rewind", async () => {
  const { Deck } = require("../web/deck.js");
  const context = new (require("./stand_ins.js").Sound)();
  const deck = new Deck({ context, delay: 3 });
  deck.add({ at: 0, seconds: 6, dialogue: { name: "original", seconds: 6 }, background: { name: "rest", seconds: 6 } });
  let voice = "first";
  const requests = [];
  const lines = new Lines({
    ask: async rows => rows.map((r, i) => ({ ...r, who: i ? "Jo" : "Mira" })),
    clip: async line => { requests.push(line.who); return { name: voice, seconds: 1 }; },
    place: (line, buffer) => deck.line({ ...line, buffer, length: buffer.seconds }),
    now: () => deck.now,
  });
  lines.load([cue(1, 2), cue(4, 5)]);
  lines.hear(6);
  await turn();
  deck.tick();
  context.currentTime = 1.4;
  deck.tick();
  voice = "second";
  const match = line => line.who === "Mira";
  lines.recast(deck, match);
  assert.ok(context.heard.some(s => s.name === "first"));
  deck.pause();
  deck.seek(0.9);
  lines.retry(id => deck.clips.has(id));
  await turn();
  deck.resume();
  context.currentTime += 0.5;
  deck.tick();
  assert.ok(context.heard.some(s => s.name === "second"));
  assert.ok(!context.heard.some(s => s.name === "first"));
  assert.deepEqual(requests, ["Mira", "Jo", "Mira"]);
  assert.equal(deck.stats.missed, 0);
});

test("a superseded request still in flight at the edit cannot undo the new voice", async () => {
  const { lines, clips, at, placed } = setup();
  lines.load([cue(1, 2), cue(4, 5)]);
  lines.hear(6);
  await turn();
  at.now = 0.9;
  lines.recast({ clips: new Map(), drop() {} }, l => l.start === 1);
  assert.ok(clips[0].signal.aborted);
  assert.equal(clips[1].signal.aborted, false);
  assert.deepEqual(clips.map(c => c.line.start), [1, 4, 1], "replace the pending clip even with 100 ms left");
  await turn();
  assert.deepEqual(placed, []);
  at.now = 0;
  lines.retry(() => false);
  assert.deepEqual(clips.map(c => c.line.start), [1, 4, 1]);
});
