"use strict";
// Checks the timings on a pretend clock, and that taking them changes nothing.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Dubber } = require("../extension/lib/dubber.js");
const { Trace } = require("../extension/lib/trace.js");

const RATE = 8000;
const settle = () => new Promise((done) => setImmediate(done));

function stage({ lines, arrives = () => 0, saved = false, seconds = 0.8, traced = true, limit, ...settings }) {
  const clock = { now: 0 };
  const handlers = {};
  const sounds = [], volumes = [], asks = [], stamps = [];
  let pending = [];
  const video = {
    currentTime: 0, playbackRate: 1, paused: false, seeking: false, ended: false, readyState: 4, volume: 0.8,
    addEventListener: (n, f) => { (handlers[n] ||= new Set()).add(f); },
    removeEventListener: (n, f) => handlers[n]?.delete(f),
    fire: (n) => handlers[n]?.forEach((f) => f({ type: n })),
  };
  const context = {
    state: "running", outputLatency: 0.02, destination: {},
    get currentTime() { return clock.now; },
    createBuffer: (_, length, rate) => ({ length, rate, copyToChannel() {} }),
    createGain: () => ({ connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } }),
    createBufferSource: () => ({ connect() {}, disconnect() {}, stop() {}, start(at, from) { sounds.push([at, from]); } }),
  };
  const trace = traced ? new Trace({ session: "test", now: () => clock.now * 1000, limit }) : null;
  const dubber = new Dubber({
    video, context, trace, lines: lines.map((l, index) => ({ index, end: l.start + 1, text: `secret words ${index}`, ...l })),
    getClip: async (line, stamp) => {
      asks.push(line.index); stamps.push(stamp);
      const due = arrives(line, asks.filter((a) => a === line.index).length - 1);
      if (due === null) throw new Error("secret words in an error");
      if (clock.now < due - 1e-9) await new Promise((done) => pending.push({ due, done })); // may never come
      return { samples: Float32Array.from({ length: seconds * RATE }, (_, i) => 0.3 * Math.sin(i / 4)), rate: RATE, saved };
    },
    ...settings,
  });
  async function run(length, step = 0.05) {
    for (let t = 0; t < length - 1e-9; t += step) {
      clock.now += step;
      pending = pending.filter((p) => clock.now < p.due - 1e-9 || p.done());
      if (!video.paused && !video.stuck) video.currentTime += step * video.playbackRate;
      dubber.tick();
      volumes.push(video.volume);
      for (let i = 0; i < 3; i++) await settle();
    }
  }
  const jump = (to) => { video.seeking = true; video.currentTime = to; video.fire("seeking"); video.seeking = false; video.fire("seeked"); };
  const named = (event) => trace.events.filter((e) => e.event === event).map((e) => e.cue_id);
  return { clock, video, context, sounds, volumes, asks, stamps, trace, dubber, run, jump, named };
}

// The shared four-cue example, from the player's side. The engine's copy is used as well once it's in the tree.
const OURS = [
  { name: "seek", spans: [
    { generation: 0, media_ms: 0, rate: 1, until_ms: 4000, requests: [
      { cue_id: "A", cue_start_ms: 1500, media_ms: 0, delay_ms: 500 },
      { cue_id: "B", cue_start_ms: 3500, media_ms: 2000, delay_ms: 1800 },
      { cue_id: "C", cue_start_ms: 5500, media_ms: 3900, delay_ms: 650 }] },
    { generation: 1, media_ms: 10000, rate: 1, until_ms: 12000, requests: [
      { cue_id: "D", cue_start_ms: 11000, media_ms: 10000, delay_ms: 500 }] }],
  expected: { scheduled: ["A", "D"], missed: ["B"], superseded: ["C"], stale_starts: 0 } },
  { name: "overlap", spans: [
    { generation: 0, media_ms: 0, rate: 1, until_ms: 4000, requests: [
      { cue_id: "E", cue_start_ms: 1500, media_ms: 0, delay_ms: 400, speaker: 1 },
      { cue_id: "F", cue_start_ms: 1500, media_ms: 0, delay_ms: 600, speaker: 2 }] }],
  expected: { scheduled: ["E", "F"], missed: [], superseded: [], stale_starts: 0 } },
  { name: "fast", spans: [
    { generation: 0, media_ms: 0, rate: 1.5, until_ms: 5500, requests: [
      { cue_id: "G", cue_start_ms: 1500, media_ms: 0, delay_ms: 1100 },
      { cue_id: "H", cue_start_ms: 3750, media_ms: 1500, delay_ms: 1750 }] }],
  expected: { scheduled: ["G"], missed: ["H"], superseded: [], stale_starts: 0 } },
];
const shared = process.env.MIMICAST_FIXTURE || path.join(__dirname, "fixtures", "first_watch.json");
const suites = { "player's copy": OURS, ...(fs.existsSync(shared) && { "shared copy": JSON.parse(fs.readFileSync(shared, "utf8")).cases }) };

async function replay({ spans }) {
  const requests = [];
  let wall = 0;
  for (const span of spans) {
    for (const r of span.requests) requests.push({ ...r, at: wall + (r.media_ms - span.media_ms) / span.rate + r.delay_ms });
    wall += (span.until_ms - span.media_ms) / span.rate;
  }
  const s = stage({
    ahead: 1.6, // close to when the example asks for each clip; the replies land exactly when it says
    lines: requests.map((r) => ({ index: r.cue_id, start: r.cue_start_ms / 1000, who: r.speaker })),
    arrives: (line) => requests.find((r) => r.cue_id === line.index).at / 1000,
  });
  for (const [i, span] of spans.entries()) {
    s.video.playbackRate = span.rate;
    if (i) s.jump(span.media_ms / 1000); else s.dubber.start();
    await s.run((span.until_ms - span.media_ms) / 1000 / span.rate);
  }
  return s;
}

for (const [where, cases] of Object.entries(suites)) {
  for (const example of cases) {
    test(`${example.name} example, ${where}`, async () => {
      const s = await replay(example);
      const got = { scheduled: [...new Set(s.named("scheduled"))].sort(), missed: s.named("missed"), superseded: s.named("superseded"), stale_starts: s.trace.summary().cues.stale_starts };
      assert.deepEqual(got, example.expected);
      const { cues } = s.trace.summary();
      assert.equal(cues.due, example.expected.scheduled.length + example.expected.missed.length);
      assert.equal(cues.open, 0);
      if (example.name === "overlap") {
        assert.deepEqual(s.named("started"), ["E", "F"]);
        assert.deepEqual([cues.cut, cues.merged, cues.merged_speakers], [0, 0, 0]);
        assert.equal(s.sounds[0][0], s.sounds[1][0]);
      }
    });
  }
}

test("keeps the time each request had left, and none while paused", async () => {
  const s = await replay(OURS[2]);
  assert.deepEqual(s.stamps[0], { session_id: "test", generation: 0, cue_id: "G", revision: 0, attempt: 0, media_ms: 0, cue_start_ms: 1500, rate: 1.5, budget_ms: 1000 });
  // 100 ms late in real time, plus up to one 50 ms tick and the 20 ms output delay.
  const [late] = s.trace.late;
  assert.ok(late >= 120 && late <= 171, `${late}`);
  assert.equal(s.dubber.report().worst, Math.round(late));
  assert.equal(s.dubber.report().detail[0].ms, Math.round(late));
  assert.equal(s.dubber.report().onTime, 1);
  const still = stage({ lines: [{ start: 5 }] });
  still.video.paused = true;
  still.dubber.start();
  await still.run(1);
  assert.ok(!("budget_ms" in still.stamps[0]));
  assert.equal(still.trace.events.find((e) => e.event === "dispatch").playing, false);
});

test("a late reply after a jump stays silent, but the clip is good if the viewer goes back", async () => {
  const s = stage({ lines: [{ start: 5.5 }, { start: 30 }], ahead: 2, arrives: (l) => (l.index ? 0 : 5) });
  s.dubber.start();
  await s.run(4);
  s.jump(20);
  await s.run(3);
  assert.equal(s.sounds.length, 0);
  assert.equal(s.trace.summary().cues.superseded_in_flight, 1);
  s.jump(4);
  await s.run(3);
  assert.equal(s.sounds.length, 1);
  assert.equal(s.asks.filter((a) => a === 0).length, 1);
  assert.deepEqual([s.trace.summary().cues.started, s.trace.summary().cues.stale_starts], [1, 0]);
});

test("a jump just after a line starts counts that start once", async () => {
  const s = stage({ lines: [{ start: 2 }, { start: 200 }] });
  s.dubber.start();
  await s.run(1.95);
  s.clock.now += 0.1; s.video.currentTime += 0.1; // it started, and no tick has seen it yet
  s.jump(20);
  await s.run(1);
  const { cues } = s.trace.summary();
  assert.deepEqual([cues.started, cues.superseded, cues.stale_starts], [1, 0, 0]);
  assert.equal(s.named("started").length, 1);
});

test("a voice changed while its clip is on the way: the old one is thrown out", async () => {
  const s = stage({ lines: [{ start: 5 }], arrives: (_, n) => (n ? 3 : 2) });
  s.dubber.start();
  await s.run(1);
  s.dubber.recast(() => true);
  await s.run(6);
  assert.deepEqual(s.stamps.map((x) => [x.revision, x.attempt]), [[0, 0], [1, 0]]);
  assert.deepEqual(s.named("discarded"), ["0"]);
  assert.deepEqual([s.sounds.length, s.trace.summary().cues.stale_starts], [1, 0]);
});

test("going back after a voice change plays the new voice", async () => {
  const voices = [];
  const s = stage({ lines: [{ start: 2, who: "a" }, { start: 20, who: "b" }],
    arrives: (line) => { voices.push(line.who); return 0; } });
  s.dubber.start();
  await s.run(6);
  s.dubber.assign(s.dubber.lines.map((line) => (line.index ? line : { ...line, who: "b" })));
  await s.run(1);
  assert.deepEqual(s.asks, [0, 1]);
  s.jump(1);
  await s.run(3);
  assert.deepEqual(voices, ["a", "b", "b"]);
  assert.deepEqual(s.stamps.map((stamp) => stamp.revision), [0, 0, 1]);
  assert.deepEqual(s.trace.events.filter((e) => e.event === "started").map((e) => e.revision), [0, 1]);
  assert.equal(s.trace.summary().cues.started, 2);
  assert.equal(s.trace.summary().cues.stale_starts, 0);
});

test("a correction after a missed deadline invalidates an outstanding request", async () => {
  const s = stage({ lines: [{ start: 2 }], arrives: (_, attempt) => attempt ? 0 : 5 });
  s.dubber.start();
  await s.run(4);
  s.dubber.recast(() => true);
  s.jump(1);
  await s.run(4);
  assert.deepEqual(s.named("discarded"), ["0"]);
  assert.equal(s.dubber.clips.get(s.dubber.units[0]).revision, 1);
  assert.deepEqual(s.named("started"), ["0"]);
  assert.equal(s.trace.summary().cues.stale_starts, 0);
});

test("reported offsets keep the wall-clock units of each start when playback speed changes", async () => {
  const s = stage({ lines: [{ start: 1 }, { start: 5 }], arrives: (line) => line.index ? 4.85 : 2.1 });
  s.video.playbackRate = 0.5;
  s.dubber.start();
  await s.run(3);
  s.video.playbackRate = 2;
  s.video.fire("ratechange");
  await s.run(3);
  const report = s.dubber.report();
  assert.equal(report.spoken, 2);
  assert.deepEqual(report.detail.map((d) => Math.abs(d.ms)), s.trace.late.map(Math.round));
  assert.ok(report.detail[0].ms >= 120 && report.detail[0].ms <= 171);
});

test("a retry is a new attempt at the same line", async () => {
  const s = stage({ lines: [{ start: 8 }], arrives: (_, n) => (n ? 0 : null) });
  s.dubber.start();
  await s.run(1);
  s.dubber.clips.get(s.dubber.units[0]).after = 0;
  await s.run(9);
  assert.deepEqual(s.stamps.map((x) => x.attempt), [0, 1]);
  const { cues } = s.trace.summary();
  assert.deepEqual([cues.requests, cues.due, cues.started], [2, 1, 1]);
});

test("every line gets one outcome through jumps, a pause, a speed change and a dead audio clock", async () => {
  const s = stage({ lines: Array.from({ length: 60 }, (_, i) => ({ start: 2 + i * 2 })), arrives: (l) => (l.index % 7 === 3 ? 1e9 : 0), parallel: 50 });
  s.dubber.start();
  await s.run(5);
  s.jump(20.5);                                  // inside a line whose clip never comes
  await s.run(4);
  s.video.paused = true; s.video.fire("pause");
  await s.run(2);
  s.video.paused = false; s.video.fire("play");
  await s.run(3);
  s.video.playbackRate = 1.5; s.video.fire("ratechange");
  await s.run(4);
  s.context.state = "suspended";
  await s.run(5);                                // the video goes on without us
  s.context.state = "running";
  await s.run(4);
  s.dubber.stop();
  const media = s.video.currentTime;
  const due = (from, to) => Array.from({ length: 60 }, (_, i) => 2 + i * 2).filter((at) => at + 0.8 > from && at <= to).length;
  const { cues } = s.trace.summary();
  assert.equal(cues.due, due(0, 5) + due(20.5, media), JSON.stringify(cues));
  assert.equal(cues.open, 0);
  assert.ok(cues.skipped >= 4 && cues.missed >= 1, JSON.stringify(cues));
  assert.equal(cues.stale_starts, 0);
});

test("playback is the same with and without it", async () => {
  const scene = async (traced) => {
    const s = stage({ traced, lines: Array.from({ length: 80 }, (_, i) => ({ start: 1 + i * 1.7 })), seconds: 1.9, arrives: (l) => l.index * 0.3 });
    s.dubber.start();
    for (const to of [40, 41, 12, 90]) { await s.run(4); s.jump(to); }
    s.video.playbackRate = 1.5; s.video.fire("ratechange");
    await s.run(5);
    s.dubber.recast((unit) => unit.index % 2);
    s.video.paused = true; s.video.fire("pause"); await s.run(1);
    s.video.paused = false; s.video.fire("play"); await s.run(5);
    const report = s.dubber.report();
    s.dubber.stop();
    return { sounds: s.sounds, volumes: s.volumes, asks: s.asks, report };
  };
  const [on, off] = [await scene(true), await scene(false)];
  assert.ok(on.sounds.length > 10);
  assert.deepEqual(on, off);
});

test("holds no dialogue, names or error text, and stays within its size", async () => {
  const s = stage({ limit: 50, lines: Array.from({ length: 40 }, (_, i) => ({ start: 1 + i, who: "secret name", mood: "secret mood" })), arrives: (l) => (l.index % 5 ? 0 : null) });
  s.dubber.start();
  await s.run(42);
  s.trace.mark("ready", { text: "secret", reason: "secret words here", cue_id: "secret words", count: "secret", media_ms: NaN });
  s.trace.mark("secret words");
  const copy = JSON.parse(JSON.stringify(s.trace));
  assert.ok(!JSON.stringify(copy).includes("secret"));
  assert.equal(copy.events.length, 50);
  assert.ok(copy.events_dropped > 0);
  assert.equal(copy.summary.cues.due, 40, "the counts outlive the events");
});

test("adds up what was voiced and never played", async () => {
  const s = stage({ lines: [{ start: 1, text: "12345" }, { start: 50, text: "1234567" }] });
  s.dubber.start();
  await s.run(3);
  s.dubber.stop();
  assert.deepEqual(s.trace.summary().letters, { voiced: 12, never_played: 7 });
  assert.deepEqual([s.trace.summary().cues.started, s.trace.summary().cues.stopped], [1, 1]);
});
