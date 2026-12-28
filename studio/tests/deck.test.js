"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { Deck, quiet } = require("../web/deck.js"), { Sound } = require("./stand_ins.js");

const near = (a, b, by = 0.011) => assert.ok(Math.abs(a - b) <= by, `${a} is not ${b}`);
function setup({ delay = 14, chunks = 10 } = {}) {
  const context = new Sound(), events = [];
  const deck = new Deck({ context, delay, event: (what, line) => events.push([what, line.id]) });
  const add = () => { const at = deck.edge; deck.add({ at, seconds: 3, dialogue: { name: `voice${at}`, seconds: 3 }, background: { name: `rest${at}`, seconds: 3 } }); };
  for (let i = 0; i < chunks; i++) add();
  // Runs the clock in small steps, as the page does.
  const run = (seconds, head = Infinity) => { for (const end = context.currentTime + seconds; context.currentTime < end - 1e-9;) { context.currentTime += 0.01; deck.tick(head); } };
  const line = (id, start, length = 1, end = start + length) => deck.line({ id, start, end, length, buffer: { name: id, seconds: length } });
  const place = (name) => context.heard.find((n) => n.name.startsWith(name));
  const show = (name) => { const n = place(name); return n && Number(n.name.slice(name.length)) + n.into; };
  return { context, deck, add, run, line, place, show, events };
}

test("waits for the whole delay, then sound and picture share one position", () => {
  const { deck, context, run, show } = setup();
  context.currentTime = 13;
  deck.tick(13);
  assert.equal(deck.state, "buffering");
  context.currentTime = 14;
  deck.tick(14);
  assert.equal(deck.state, "playing");
  run(7);
  near(show("voice"), deck.now);
  near(show("rest"), deck.now);
});

test("a dubbed line replaces the original dialogue and leaves the background alone", () => {
  const { deck, context, run, line, place } = setup();
  deck.tick();
  line("a", 5, 1, 6.5);
  run(5.5);
  near(place("a").into, 0.45, 0.02);
  assert.equal(deck.original.gain.at(context.currentTime), 0);
  assert.equal(deck.background.gain.at(context.currentTime), 1);
  run(1.4);
  assert.equal(deck.original.gain.at(context.currentTime), 1);
  assert.deepEqual([deck.stats.started, deck.stats.missed], [1, 0]);
});

test("a line that comes too late is a miss, and the original voice keeps talking", () => {
  const { deck, context, run, line, place, events } = setup();
  deck.tick();
  run(5);
  assert.equal(line("late", 4), false);
  assert.equal(line("just", deck.now - 0.1), true);
  run(0.02);
  assert.ok(place("just") && !place("late"));
  assert.deepEqual(events, [["missed", "late"], ["started", "just"]]);
  run(1.5);
  assert.equal(deck.original.gain.at(context.currentTime), 1);
});

test("a pause stops everything, and the line goes on from the same word", () => {
  const { deck, context, run, line, place, show } = setup();
  deck.tick();
  line("a", 5, 2);
  line("b", 8, 1);
  run(6.05);
  const into = place("a").into, at = deck.now;
  deck.pause();
  assert.equal(context.heard.length, 0);
  run(40);
  assert.equal(deck.now, at);
  deck.resume();
  run(0.06);
  near(place("a").into, into, 0.03);
  near(show("voice"), deck.now);
  assert.equal(deck.original.gain.at(context.currentTime), 0);
  run(2.2);
  assert.ok(place("b"));
  assert.equal(deck.stats.started, 2);
});

test("a jump inside the kept sound moves every part together and leaves nothing behind", () => {
  const { deck, run, line, place, show, context } = setup();
  deck.tick();
  line("a", 5, 1);
  line("z", 20, 1);
  run(8);
  deck.seek(4.5);
  run(0.8);
  assert.ok(place("a"));
  near(show("voice"), deck.now);
  deck.seek(18);
  assert.equal(context.heard.filter((n) => n.name === "a").length, 0);
  run(2.5);
  assert.ok(place("z"));
  near(show("rest"), deck.now);
  assert.equal(deck.seek(500), 29.7);
});

test("slow processing waits and then goes on without skipping", () => {
  const { deck, add, run, show, context } = setup({ chunks: 2 });
  deck.tick();
  run(7);
  assert.equal(deck.state, "buffering");
  assert.equal(deck.stats.waits, 1);
  near(deck.now, 5.95, 0.03);
  add();
  run(0.1);
  assert.equal(deck.state, "playing");
  near(show("voice"), deck.now);
  assert.equal(context.heard.length, 2);
});

test("the end plays out, however short", () => {
  const { deck, run } = setup({ chunks: 1 });
  deck.tick(3);
  assert.equal(deck.state, "buffering");
  deck.finish();
  deck.tick(3);
  assert.equal(deck.state, "playing");
  run(4);
  assert.equal(deck.state, "ended");
});

test("old sound is let go", () => {
  const { deck, add, run, line } = setup({ chunks: 1 });
  deck.tick(20);
  line("a", 1, 1);
  for (let i = 0; i < 25; i++) { add(); run(3); }
  assert.ok(deck.now - deck.oldest < 34);
  assert.equal(deck.clips.size, 0);
  deck.clear(100);
  assert.deepEqual([deck.now, deck.edge, deck.chunks.length, deck.state], [100, 100, 0, "buffering"]);
});

test("a gap in the sound is refused", () => {
  const { deck } = setup();
  assert.throws(() => deck.add({ at: 31, seconds: 3 }));
});

test("neighbouring lines keep the original quiet in between", () => {
  assert.deepEqual(quiet([{ start: 1.04, end: 2, length: 0.5 }, { start: 2.1, end: 3, length: 1.4 }, { start: 9.04, end: 10, length: 1 }]), [[1, 3.5], [9, 10.04]]);
});
