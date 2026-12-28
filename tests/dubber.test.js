"use strict";
// Plays whole scenes on a pretend clock, so minutes of video take milliseconds.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Dubber } = require("../extension/lib/dubber.js");

const RATE = 8000;
const settle = () => new Promise((done) => setImmediate(done));

function stage({ lines, seconds = 1, delay = 0, ...settings }) {
  const clock = { now: 0 };
  const handlers = {};
  const sounds = [];
  const video = {
    currentTime: 0, playbackRate: 1, paused: false, seeking: false, ended: false, readyState: 4, level: 0.8,
    get volume() { return this.level; },
    set volume(v) { this.level = v; this.fire("volumechange"); },
    addEventListener: (n, f) => { (handlers[n] ||= new Set()).add(f); },
    removeEventListener: (n, f) => handlers[n]?.delete(f),
    fire: (n) => handlers[n]?.forEach((f) => f()),
  };
  const context = {
    state: "running", outputLatency: 0.02, destination: {},
    get currentTime() { return clock.now; },
    createBuffer: (_, length, rate) => ({ length, rate, copyToChannel() {} }),
    createGain: () => ({ connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } }),
    createBufferSource() {
      const sound = { connect() {}, disconnect() {}, start(at, offset = 0) {
        Object.assign(sound, { from: at, offset, to: at + sound.buffer.length / sound.buffer.rate - offset });
        sounds.push(sound);
      }, stop(at = clock.now) { sound.to = Math.min(sound.to, Math.max(at, sound.from)); } };
      return sound;
    },
  };
  const asks = [], said = [];
  let ad = false;
  const problems = [];
  const dubber = new Dubber({
    video, context, blocked: () => ad, onProblem: (p) => problems.push(p.message),
    lines: lines.map(([start, text, who], index) => ({ index, start, end: start + 1, text: text ?? `line ${index}`, who })),
    getClip: async (line) => {
      asks.push(line.index);
      const words = `${line.who}: ${line.text}`;
      const ready = clock.now + (typeof delay === "function" ? delay(line) : delay);
      for (let i = 0; clock.now < ready && i < 5000; i++) await settle();
      const length = typeof seconds === "function" ? seconds(line) : seconds;
      if (length === null) throw new Error("no clip");
      said.push(words);
      return { samples: Float32Array.from({ length: length * RATE }, (_, i) => 0.3 * Math.sin(i / 4)), rate: RATE };
    },
    ...settings,
  });
  async function run(length, step = 0.05) {
    for (let t = 0; t < length - 1e-9; t += step) {
      clock.now += step;
      if (!video.paused && !video.seeking && !video.stuck) video.currentTime += step * video.playbackRate;
      dubber.tick();
      await settle();
    }
  }
  const jump = (to) => { video.seeking = true; video.fire("seeking"); video.currentTime = to; video.seeking = false; video.fire("seeked"); };
  const assign = (changes, revoiced) => dubber.assign(dubber.lines.map((l) => (l.index in changes ? { ...l, who: changes[l.index] } : l)), revoiced);
  return { clock, video, context, sounds, asks, said, assign, problems, dubber, run, jump, ad: (on) => { ad = on; } };
}

const overlaps = (sounds) => {
  const heard = sounds.filter((s) => s.to - s.from > 0.011).sort((a, b) => a.from - b.from);
  return heard.filter((s, i) => i && s.from < heard[i - 1].to - 0.005).length;
};
const every = (gap, count, from = 2) => Array.from({ length: count }, (_, i) => [from + i * gap]);

test("starts every line on its caption, even with slow timers", async () => {
  for (const step of [0.05, 0.25, 1]) {
    const s = stage({ lines: every(3, 20) });
    s.dubber.start();
    await s.run(65, step);
    const r = s.dubber.report();
    assert.equal(r.spoken, 20, `step ${step}`);
    assert.equal(r.onTime, 20);
    assert.ok(r.worst <= 25, `worst ${r.worst}`);
    assert.equal(s.sounds.length, 20);
    s.sounds.forEach((x, i) => assert.ok(Math.abs(x.from + 0.02 - (2 + i * 3)) < 0.03, `${i}: ${x.from}`));
  }
});

test("voices about 15 seconds ahead and no further", async () => {
  const s = stage({ lines: every(3, 100) });
  s.dubber.start();
  await s.run(5);
  assert.ok(s.asks.length >= 6 && s.asks.length <= 7, `${s.asks.length}`);
});

test("silences the original under a line, joins short gaps, and brings it back", async () => {
  const s = stage({ lines: [[2], [3.9], [10]] });
  s.dubber.start();
  await s.run(1.5);
  assert.equal(s.video.volume, 0.8);
  await s.run(1);
  assert.equal(s.video.volume, 0);
  await s.run(0.9); // the gap before the second line
  assert.equal(s.video.volume, 0);
  await s.run(3);
  assert.equal(s.video.volume, 0.8);
  assert.equal(s.dubber.volume, null);
});

test("stays quiet for as long as the original is speaking, even after a short dub", async () => {
  const lines = [[5], [30]];
  const heard = async (extra) => {
    const s = stage({ lines, ...extra });
    s.dubber.start();
    const quiet = [];
    for (let i = 0; i < 160; i++) { await s.run(0.1); if (s.video.volume === 0) quiet.push(s.video.currentTime); }
    return [quiet[0], quiet.at(-1)];
  };
  const [from, to] = await heard({ original: [{ start: 4.7, end: 6 }, { start: 6.1, end: 9 }, { start: 14, end: 15 }] });
  assert.ok(from < 4.8 && to > 8.9 && to < 9.3, `${from} to ${to}`);
  const [, plain] = await heard({ seconds: 0.5 });
  assert.ok(plain > 5.8 && plain < 6.4, `${plain}`);
});

test("leaves some of the original in when asked", async () => {
  const s = stage({ lines: [[2]], under: 0.25 });
  s.dubber.start();
  await s.run(2.5);
  assert.ok(Math.abs(s.video.volume - 0.2) < 0.001);
});

test("keeps a volume the viewer picks during a line", async () => {
  const s = stage({ lines: [[2]], seconds: 2 });
  s.dubber.start();
  await s.run(2.5);
  s.video.volume = 0.5;
  await s.run(0.3);
  assert.equal(s.video.volume, 0);
  await s.run(3);
  assert.equal(s.video.volume, 0.5);
});

test("gives the volume back on stop", async () => {
  const s = stage({ lines: [[2]], seconds: 2 });
  s.dubber.start();
  await s.run(2.5);
  s.dubber.stop();
  assert.equal(s.video.volume, 0.8);
  assert.ok(s.sounds[0].to <= s.clock.now + 1e-9);
});

test("pauses mid-line and picks the line up again", async () => {
  const s = stage({ lines: [[2], [8]], seconds: 3 });
  s.dubber.start();
  await s.run(3);
  s.video.paused = true; s.video.fire("pause");
  await s.run(5);
  assert.equal(s.video.volume, 0.8);
  assert.equal(s.sounds.length, 1);
  s.video.paused = false; s.video.fire("play");
  await s.run(8);
  assert.equal(s.sounds.length, 3);
  assert.ok(Math.abs(s.sounds[1].offset - 1) < 0.1, `${s.sounds[1].offset}`);
  assert.equal(overlaps(s.sounds), 0);
  assert.equal(s.dubber.report().missed, 0);
});

test("ten jumps and a speed change: nothing overlaps or plays at the wrong time", async () => {
  const s = stage({ lines: every(2.5, 200), seconds: 2, delay: 0.6 });
  s.dubber.start();
  await s.run(5);
  for (const to of [100, 101, 30, 400, 399.5, 12, 250, 251, 252, 90]) { s.jump(to); await s.run(7); }
  s.video.playbackRate = 1.5; s.video.fire("ratechange");
  await s.run(20);
  assert.equal(overlaps(s.sounds), 0);
  const r = s.dubber.report();
  assert.equal(r.onTime, r.spoken);
  assert.ok(r.spoken > 25, `${r.spoken}`);
});

test("squeezes a long line, then cuts it so the next one is on time", async () => {
  const s = stage({ lines: [[2], [4], [6]], seconds: (l) => [2.3, 4, 1][l.index] });
  s.dubber.start();
  await s.run(9);
  const r = s.dubber.report();
  assert.deepEqual([r.spoken, r.onTime, r.cut], [3, 3, 1]);
  assert.equal(overlaps(s.sounds), 0);
});

test("a clip that isn't ready leaves the original alone, and later lines still play", async () => {
  const s = stage({ lines: every(3, 6), delay: (l) => (l.index === 1 ? 20 : 0) });
  s.dubber.start();
  await s.run(5.5);
  assert.equal(s.video.volume, 0.8);
  await s.run(15);
  assert.deepEqual([s.dubber.report().spoken, s.dubber.report().missed], [5, 1]);
});

test("a failing line is tried three times, not for ever", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const s = stage({ lines: [[14]], seconds: null });
  s.dubber.start();
  for (let i = 0; i < 40; i++) { await s.run(0.5); t.mock.timers.tick(1000); }
  assert.equal(s.asks.length, 3);
  assert.equal(s.problems.length, 3);
});

test("stays quiet during an ad", async () => {
  const s = stage({ lines: every(3, 10) });
  s.ad(true);
  s.dubber.start();
  await s.run(10);
  assert.deepEqual([s.sounds.length, s.asks.length], [0, 0]);
  s.ad(false); s.jump(0);
  await s.run(6);
  assert.equal(s.dubber.report().spoken, 2);
});

test("a stalled video doesn't leave the dub running ahead", async () => {
  const s = stage({ lines: every(3, 10) });
  s.dubber.start();
  await s.run(4);
  s.video.stuck = true;
  await s.run(4);
  s.video.stuck = false;
  await s.run(12);
  const r = s.dubber.report();
  assert.equal(r.onTime, r.spoken);
  assert.equal(overlaps(s.sounds), 0);
});

test("lines without words are skipped, and lines that share a start are spoken together", () => {
  const s = stage({ lines: [[1, ""], [2, "One."], [2, "Two."], [5, "Three."]] });
  assert.deepEqual(s.dubber.units.map((u) => u.text), ["One. Two.", "Three."]);
});

test("interleaved speakers keep their own text and fit before the next exchange", async () => {
  const s = stage({ lines: [[2, "One", "a"], [2.02, "Two", "b"], [2.1, "again", "a"], [4, "Three", "c"]],
    seconds: (line) => line.index === 3 ? 1 : 3 });
  assert.deepEqual(s.dubber.units.map((u) => [u.who, u.text]), [["a", "One again"], ["b", "Two"], ["c", "Three"]]);
  s.dubber.start();
  await s.run(6);
  assert.deepEqual(s.asks, [0, 1, 3]);
  assert.equal(s.sounds.length, 3);
  assert.equal(overlaps(s.sounds), 1);
  for (const [i, start] of [2, 2.02].entries()) {
    const sound = s.sounds[i];
    assert.ok(Math.abs(sound.from + s.context.outputLatency - start) < 0.001);
    assert.ok(sound.to - sound.from > 1.8 && sound.to < s.sounds[2].from);
  }
});

test("a late speaker cannot block a ready one at the same time", async () => {
  const s = stage({ lines: [[2, "Wait", "a"], [2, "Go", "b"]], delay: (line) => line.index ? 0 : 4 });
  s.dubber.start();
  await s.run(5);
  const report = s.dubber.report();
  assert.deepEqual([report.spoken, report.missed, report.onTime], [1, 1, 1]);
  assert.deepEqual(report.detail.map((row) => [row.who, row.ms]), [["a", null], ["b", 0]]);
  assert.equal(s.sounds.length, 1);
});

test("pausing and seeking into an exchange resume both voices from the right offsets", async () => {
  const s = stage({ lines: [[2, "One", 1], [2.1, "Two", 2]], seconds: 3 });
  s.dubber.start();
  await s.run(3);
  s.video.paused = true; s.video.fire("pause");
  await s.run(1);
  s.video.paused = false; s.video.fire("play");
  await s.run(4);
  s.jump(2.5);
  await s.run(4);
  assert.deepEqual(s.sounds.map((x) => Math.round(x.offset * 100)), [0, 0, 105, 95, 55, 45]);
  assert.deepEqual(s.asks, [0, 1]);
  assert.equal(s.dubber.report().missed, 0);
});

test("a cast edit lets an active voice finish and replaces only affected bookings", async () => {
  const s = stage({ lines: [[2, "One", 1], [3.4, "Two", 1], [3.4, "Three", 2]] });
  s.dubber.start();
  await s.run(2.25);
  const [active, future, other] = s.sounds;
  const end = active.to;
  s.dubber.recast((unit) => unit.who === 1);
  await s.run(3);
  assert.equal(active.to, end);
  assert.equal(future.to, future.from);
  assert.ok(other.to > other.from);
  assert.deepEqual(s.asks, [0, 1, 2, 1]);
  assert.equal(s.sounds.length, 4);
  assert.equal(s.dubber.report().spoken, 3);
});

const units = (s) => s.dubber.units.map((u) => [u.index, u.who, u.text, u.revision]);
const audible = (sounds) => sounds.filter((x) => x.to - x.from > 0.011);

test("correcting a merged line splits it, whichever half it was, and both play on time", async () => {
  for (const [line, first, second] of [[1, "0", "u1"], [0, "u1", "0"]]) {
    const s = stage({ lines: [[2, "One.", "0"], [2, "Two.", "0"], [6, "Three.", "0"]] });
    s.dubber.start();
    await s.run(0.2);
    assert.deepEqual(units(s), [[0, "0", "One. Two.", 0], [2, "0", "Three.", 0]]);
    s.assign({ [line]: "u1" });
    assert.deepEqual(units(s), [[0, first, "One.", 1], [1, second, "Two.", 1], [2, "0", "Three.", 0]]);
    await s.run(7);
    assert.deepEqual(s.said, ["0: One. Two.", "0: Three.", `${first}: One.`, `${second}: Two.`], "the third line isn't asked for again");
    assert.deepEqual(s.sounds.map((x) => Math.round((x.from + 0.02) * 10) / 10), [2, 2, 6]);
    assert.deepEqual([s.dubber.report().spoken, s.dubber.report().missed, s.dubber.report().onTime], [3, 0, 3]);
  }
});

test("a merged line corrected while it plays finishes once, and is split on rewind", async () => {
  const s = stage({ lines: [[2, "One.", "0"], [2, "Two.", "0"], [8, "Three.", "0"]], seconds: 2 });
  s.dubber.start();
  await s.run(2.5);
  const end = s.sounds[0].to;
  s.assign({ 1: "u1" });
  await s.run(3);
  assert.equal(s.sounds.length, 1, "nothing is said twice");
  assert.equal(s.sounds[0].to, end);
  assert.equal(s.video.volume, 0.8);
  s.jump(1);
  await s.run(4);
  assert.equal(s.sounds.length, 3);
  assert.equal(s.dubber.report().spoken, 2);
});

test("a booked merged line is replaced before it starts, and one put back together plays once", async () => {
  const s = stage({ lines: [[2, "One.", "0"], [2, "Two.", "0"]] });
  s.dubber.start();
  await s.run(1);
  assert.equal(s.sounds.length, 1);
  s.assign({ 1: "u1" });
  await s.run(0.2);
  assert.equal(audible(s.sounds).length, 2);
  s.assign({ 1: "0" });
  await s.run(3);
  assert.equal(audible(s.sounds).length, 1);
  assert.deepEqual(units(s), [[0, "0", "One. Two.", 2]]);
  assert.equal(s.said.at(-1), "0: One. Two.");
});

test("putting two playing voices back together lets both finish", async () => {
  const s = stage({ lines: [[2, "One.", "a"], [2, "Two.", "b"]], seconds: 2 });
  s.dubber.start();
  await s.run(2.5);
  const ends = s.sounds.map((x) => x.to);
  s.assign({ 1: "a" });
  await s.run(0.3);
  assert.equal(s.video.volume, 0);
  await s.run(3);
  assert.deepEqual(s.sounds.map((x) => x.to), ends);
  assert.equal(s.sounds.length, 2);
  assert.equal(s.video.volume, 0.8);
  s.dubber.stop();
});

test("a line between two merged fragments isn't lost or repeated by a split", async () => {
  const s = stage({ lines: [[2, "One", "a"], [2.05, "Mid", "b"], [2.1, "again", "a"]] });
  s.dubber.start();
  await s.run(2.02);
  s.assign({ 2: "c" });
  await s.run(3);
  assert.equal(audible(s.sounds).length, 2);
  assert.deepEqual([...s.dubber.started.keys()], [0, 1]);
});

test("a fragment split off just as its line is booked is said once, even if the line between isn't booked yet", async () => {
  const s = stage({ lines: [[2, "One", "a"], [2.05, "Mid", "b"], [2.1, "again", "a"]] });
  s.dubber.start();
  await s.run(0.52, 0.01);
  assert.deepEqual([s.sounds.length, s.dubber.next], [1, 1]);
  s.assign({ 2: "c" });
  await s.run(4, 0.01);
  assert.equal(audible(s.sounds).length, 3);
  assert.equal(s.dubber.report().spoken, 3);
});

test("late replies for an earlier choice never play", async () => {
  let n = 0;
  const s = stage({ lines: [[4, "One.", "0"], [4, "Two.", "0"]], delay: () => [3, 2.5, 2, 0.2, 0.2][n++] ?? 0.1 });
  s.dubber.start();
  await s.run(0.3);
  s.assign({ 1: "u1" });
  await s.run(0.3);
  s.assign({ 1: "u2" });
  await s.run(6);
  assert.deepEqual(units(s), [[0, "0", "One.", 1], [1, "u2", "Two.", 2]]);
  assert.equal(s.sounds.length, 2);
  assert.equal(s.dubber.clips.get(s.dubber.units[1]).revision, 2);
});

test("someone who comes back later keeps their clips when another line changes", async () => {
  const s = stage({ lines: [[2, "A one", "a"], [5, "B one", "b"], [11, "A two", "a"], [14, "B two", "b"]] });
  s.dubber.start();
  await s.run(1);
  s.assign({ 3: "a" });
  s.assign({}, (unit) => unit.who === "b");
  await s.run(25);
  assert.deepEqual(s.asks, [0, 1, 2, 3, 1, 3]);
  assert.equal(s.dubber.report().onTime, 4);
});

test("tells which lines are on now, each by itself", async () => {
  const s = stage({ lines: [[2, "One.", "0"], [2, "Two.", "0"], [2, ""], [6, "Three.", "0"]] });
  const at = (time) => { s.video.currentTime = time; return s.dubber.speaking().map((l) => l.index); };
  assert.deepEqual([at(0), at(2.5), at(4.5), at(6)], [[], [0, 1], [], [3]]);
  assert.equal(s.dubber.current().index, 3);
});

test("corrections keep up with jumps and speed changes", async () => {
  const s = stage({ lines: Array.from({ length: 60 }, (_, i) => [2 + Math.floor(i / 2) * 3, `Line ${i}.`, "0"]), seconds: 1, delay: 0.3 });
  s.dubber.start();
  for (const [i, to] of [0, 30, 12, 60, 3].entries()) {
    s.jump(to);
    await s.run(3.4);
    s.assign({ [i * 7 + 1]: i % 2 ? "u1" : "u2" });
    s.video.playbackRate = i % 2 ? 1.5 : 1; s.video.fire("ratechange");
    await s.run(4);
  }
  const r = s.dubber.report();
  assert.equal(r.onTime, r.spoken);
  assert.equal(new Set(s.dubber.units.flatMap((u) => [u.index, ...u.merged.map((m) => m.index)])).size, 60);
});
