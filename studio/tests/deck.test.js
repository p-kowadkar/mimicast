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

test("a shorter dub still covers the original words after pause, buffering or rewind", () => {
  for (const how of ["pause", "wait", "jump"]) {
    const { deck, context, line, run, place, add } = setup({ chunks: how === "wait" ? 2 : 5 });
    line("short", 4, 0.6, 7);
    deck.tick();
    run(6.2);
    if (how === "jump") deck.seek(5.5);
    if (how === "pause") { deck.pause(); run(1); deck.resume(); }
    if (how === "wait") { assert.equal(deck.state, "buffering"); add(); }
    run(0.2);
    assert.equal(place("short"), undefined, how);
    assert.equal(deck.original.gain.at(context.currentTime), 0, how);
    assert.equal(deck.background.gain.at(context.currentTime), 1);
    run(1.6);
    assert.equal(deck.original.gain.at(context.currentTime), 1);
  }
});

test("late speech stays covered to its actual end and resumes at the right word", () => {
  const { context, deck, run, line, place } = setup();
  deck.tick();
  run(4.2);
  assert.ok(line("late", 4));
  run(0.45);
  const into = place("late").into;
  deck.pause();
  run(0.5);
  deck.resume();
  run(0.06);
  near(place("late").into, into + 0.01);
  run(0.46);
  assert.ok(place("late"));
  assert.equal(deck.original.gain.at(context.currentTime), 0);
  run(0.18);
  assert.equal(deck.original.gain.at(context.currentTime), 1);
  deck.seek(3.8);
  run(0.45);
  near(place("late").into, 0.2);
});

test("a missed line keeps the original until a rewind can replay it", () => {
  const { context, deck, run, line, place } = setup();
  deck.tick();
  run(6);
  assert.equal(line("miss", 5, 0.7, 7), false);
  deck.pause();
  deck.resume();
  run(0.1);
  assert.equal(deck.original.gain.at(context.currentTime), 1);
  deck.seek(4.5);
  run(0.7);
  assert.ok(place("miss"));
  assert.equal(deck.original.gain.at(context.currentTime), 0);
});

test("finish lets the last word play over the last frame, including across a pause", () => {
  const { context, deck, run, line, place } = setup({ chunks: 1 });
  line("last", 2.6, 1, 3);
  deck.finish();
  deck.tick();
  run(3.3);
  assert.equal(deck.state, "playing");
  near(deck.now, 3);
  near(place("last").into, 0.65);
  deck.pause();
  run(1);
  assert.equal(context.heard.length, 0);
  deck.resume();
  run(0.11);
  near(place("last").into, 0.71);
  run(0.32);
  assert.equal(deck.state, "ended");
  near(deck.now, 3);
  assert.equal(context.heard.length, 0);
  assert.equal(deck.stats.started, 1);
  deck.seek(2.5);
  run(0.3);
  near(place("last").into, 0.15);
});

test("finish never cuts the original early or waits on an unrelated future caption", () => {
  const { deck, run, line, place } = setup({ chunks: 1 });
  line("future", 3.2, 1);
  deck.finish();
  deck.tick();
  run(3.03);
  assert.ok(place("voice"));
  run(0.08);
  assert.equal(deck.state, "ended");
  assert.equal(deck.stats.started, 0);
});

test("resuming before the initial buffer is full still waits for the chosen delay", () => {
  const { deck } = setup({ chunks: 1 });
  deck.tick(6);
  deck.pause();
  deck.resume(6);
  assert.equal(deck.state, "buffering");
  deck.tick(14);
  assert.equal(deck.state, "playing");
});

test("a truncated file bounds the final hold and an empty source can finish", () => {
  const { deck, line, run } = setup({ chunks: 1 });
  line("long", 2.8, 60);
  deck.finish();
  deck.tick();
  run(5.1);
  assert.equal(deck.state, "ended");
  deck.clear(0);
  deck.finish();
  deck.tick();
  assert.equal(deck.state, "ended");
});
