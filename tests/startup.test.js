"use strict";
// Starting quickly and not voicing what nobody will hear: reading captions, the order of requests, calling them off.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Dubber } = require("../extension/lib/dubber.js");
const { Trace } = require("../extension/lib/trace.js");
const { StandIn } = require("./stand_in.js");
const { youtube, wait, until } = require("./youtube.js");

const RATE = 8000;
const settle = () => new Promise((done) => setImmediate(done));

// A pretend clock. Each request takes `takes` seconds and rejects when it's called off, like the real one.
function stage({ lines, takes = 1, saved = false, at = 0, playing = true, ...settings }) {
  const clock = { now: 0 };
  const handlers = {};
  const video = {
    currentTime: at, playbackRate: 1, paused: !playing, seeking: false, ended: false, readyState: 4, volume: 1,
    addEventListener: (n, f) => { (handlers[n] ||= new Set()).add(f); }, removeEventListener: (n, f) => handlers[n]?.delete(f),
    fire: (n) => handlers[n]?.forEach((f) => f()),
  };
  const context = {
    state: "running", outputLatency: 0, destination: {}, get currentTime() { return clock.now; },
    createBuffer: (_, length, rate) => ({ length, rate, copyToChannel() {} }),
    createGain: () => ({ connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } }),
    createBufferSource: () => ({ connect() {}, disconnect() {}, stop() {}, start() {} }),
  };
  const asks = [], dropped = [], problems = [];
  let pending = [];
  let most = 0;
  const trace = new Trace({ session: "test", now: () => clock.now * 1000 });
  const dubber = new Dubber({
    video, context, trace, onProblem: (p) => problems.push(p.message),
    lines: lines.map((start, index) => ({ index, start, end: start + 1.5, text: `line ${index}` })),
    getClip: (line, stamp, signal) => new Promise((done, fail) => {
      asks.push({ line: line.index, at: clock.now, video: video.currentTime });
      const seconds = typeof takes === "function" ? takes(line, asks.length) : takes;
      const job = { due: clock.now + seconds, done: () => done({ samples: Float32Array.from({ length: RATE }, (_, i) => 0.3 * Math.sin(i / 4)), rate: RATE, saved }) };
      pending.push(job);
      most = Math.max(most, pending.length);
      signal.addEventListener("abort", () => { dropped.push(line.index); pending = pending.filter((p) => p !== job); fail(new Error("called off")); });
    }),
    ...settings,
  });
  // The scheduler measures replies with Date.
  const real = Date.now;
  const start = () => { Date.now = () => clock.now * 1000; try { dubber.start(); } finally { Date.now = real; } };
  async function run(seconds) {
    Date.now = () => clock.now * 1000;
    try {
      for (let t = 0; t < seconds - 1e-9; t += 0.05) {
        clock.now += 0.05;
        if (!video.paused) video.currentTime += 0.05 * video.playbackRate;
        for (const p of pending.filter((p) => p.due <= clock.now + 1e-9)) { pending.splice(pending.indexOf(p), 1); p.done(); }
        for (let i = 0; i < 3; i++) await settle();
        dubber.tick();
        for (let i = 0; i < 3; i++) await settle();
      }
    } finally { Date.now = real; }
  }
  const jump = (to) => { video.fire("seeking"); video.currentTime = to; video.fire("seeked"); };
  return { video, dubber, start, trace, asks, dropped, problems, run, jump, busy: () => pending.length, most: () => most, asked: () => asks.map((a) => a.line) };
}
const every = (gap, count, from = 2) => Array.from({ length: count }, (_, i) => from + i * gap);

test("speech is made shortly before it's needed, and a replay asks for nothing the first watch didn't", async () => {
  const fresh = stage({ lines: every(2, 100), takes: 0.3, saved: false });
  fresh.start();
  await fresh.run(20);
  assert.ok(Math.max(...fresh.asks.map((a) => 2 + a.line * 2 - a.video)) <= 15.1);
  assert.equal(fresh.trace.summary().cues.missed, 0);
  const again = stage({ lines: every(2, 100), takes: 0, saved: true });
  again.start();
  await again.run(20);
  assert.deepEqual(again.asked(), fresh.asked());
});

test("slow speech and fast playback look further ahead, but never past the limit", async () => {
  for (const [takes, rate, reach] of [[3, 1, 24], [1, 1.5, 22.5], [20, 1, 60]]) {
    const s = stage({ lines: every(1, 200), takes });
    s.dubber.recent = [takes];
    s.video.playbackRate = rate;
    assert.equal(s.dubber.reach(), reach);
  }
});

test("a line that's due gets the voice to itself, then three run at once", async () => {
  const s = stage({ lines: [1.5, 3.5, 5.5, 7.5, 9.5, 11.5], parallel: 3, alone: 3, playing: false });
  s.start();
  await s.run(0.9);
  assert.deepEqual(s.asked(), [0]);
  await s.run(3);
  assert.equal(s.most(), 3);
  assert.deepEqual(s.asked(), [0, 1, 2, 3, 4, 5]);
  // Two that start nearly together don't wait for each other.
  const pair = stage({ lines: [1.5, 1.9, 6], parallel: 3, alone: 3, playing: false });
  pair.start();
  await pair.run(0.9);
  assert.deepEqual(pair.asked(), [0, 1]);
});

test("nothing is voiced for a line that's half over, unless the video is paused in it", async () => {
  const s = stage({ lines: [9.5, 14], at: 10 });
  s.start();
  await s.run(2);
  assert.deepEqual(s.asked(), [1]);
  const paused = stage({ lines: [9.5, 14], at: 10, playing: false });
  paused.start();
  await paused.run(2);
  assert.deepEqual(paused.asked(), [0, 1]);
});

test("a jump calls off requests for the old place, so the new one doesn't wait for them", async () => {
  const s = stage({ lines: every(2, 100), takes: (line) => (line.index < 50 ? 60 : 0.5), parallel: 3 });
  s.start();
  await s.run(0.2);
  assert.deepEqual(s.asked(), [0, 1, 2]);
  s.jump(101);
  await s.run(0.1);
  assert.deepEqual(s.dropped, [0, 1, 2]);
  assert.deepEqual(s.asked().slice(3), [50, 51, 52]);
  await s.run(5);
  const { cues } = s.trace.summary();
  assert.deepEqual([cues.started >= 2, cues.missed, cues.stale_starts, s.problems.length], [true, 0, 0, 0]);
  assert.equal(s.trace.events.filter((e) => e.event === "cancelled").length, 3);
  s.jump(1);
  await s.run(0.1);
  assert.deepEqual(s.asked().slice(-3), [0, 1, 2], "called off isn't failed: they're asked for again");
  // Going back, the old place is still to come, so only the jump itself can tell.
  const back = stage({ lines: every(2, 100), takes: 60, parallel: 3, at: 101 });
  back.start();
  await back.run(0.2);
  back.jump(1);
  await back.run(0.1);
  assert.deepEqual([back.dropped, back.asked().slice(3)], [[50, 51, 52], [0, 1, 2]]);
});

test("a short jump keeps the requests it still needs", async () => {
  const s = stage({ lines: every(2, 20), takes: 5, parallel: 4 });
  s.start();
  await s.run(0.5);
  s.jump(3.8);
  await s.run(0.1);
  assert.deepEqual(s.dropped, [0]);
});

test("missed, stopped and corrected lines are called off too", async () => {
  const s = stage({ lines: [1, 5, 8], takes: 30, parallel: 3 });
  s.start();
  await s.run(1.5);
  assert.deepEqual([s.dropped, s.trace.summary().cues.missed], [[0], 1]);
  s.dubber.recast((unit) => unit.index === 1);
  await s.run(0.1);
  assert.deepEqual(s.dropped, [0, 1]);
  s.dubber.stop();
  await settle();
  assert.deepEqual([s.dropped.length, s.busy(), s.dubber.loading.size, s.problems.length], [4, 0, 0, 0]);
});

const ROWS = Array.from({ length: 8 }, (_, i) => ({ time: `0:${String(1 + i * 4).padStart(2, "0")}`, ms: 1000 + i * 4000, text: `The transcript has line ${i + 1}.` }));

test("on the page", { concurrency: true }, async (t) => {
  const helper = await new StandIn().start();
  t.after(() => helper.stop());
  const open = (t, options) => {
    const page = youtube({ port: helper.port, token: helper.token, video: `s${Math.random()}`, languages: ["en"], ...options });
    if (page.shelf) page.shelf.video = page.state.shown;
    t.after(() => page.close());
    return page;
  };
  const stages = async (page) => JSON.parse(await page.timings()).summary.startup_ms;
  const tests = [];
  const check = (name, work) => tests.push(t.test(name, work));

  check("nothing but empty replies: the transcript is read at once and speech is ready within three seconds", async (t) => {
    const page = open(t, { empty: true, transcript: { rows: ROWS } });
    page.press();
    await until(() => /\(transcript panel\)/.test(page.text()) && /[1-9]\d* ready ahead/.test(page.text()), 8000, page.text());
    const at = await stages(page);
    assert.ok(at.first_ready < 3000, JSON.stringify(at));
    await wait(1700);
    const asked = page.state.requests.length;
    await wait(1700);
    assert.equal(page.state.requests.length, asked, "the player is left alone once the transcript is in use");
    assert.equal(Object.keys(page.state.track).length, 0, "and has the viewer's caption setting back");
  });

  check("data that comes just after the panel's first rows saves scrolling through them", async (t) => {
    const page = open(t, { empty: true, transcript: { rows: ROWS, layout: "old", wait: 150, late: 4 } });
    page.press();
    await until(() => /8 lines read \(transcript panel\)/.test(page.text()), 5000, page.text());
    const at = await stages(page);
    assert.ok(at.captions_ready - at.captions_blank < 900, JSON.stringify(at));
    assert.equal(page.shelf.scrolled, 0);
  });

  check("one empty reply isn't enough to give up on exact times", async (t) => {
    const page = open(t, { empty: 1, transcript: { rows: ROWS } });
    page.press();
    await until(() => /211 lines read \(English\)/.test(page.text()), 5000, page.text());
    assert.equal(page.shelf.clicks, 0);
  });

  check("exact captions that arrive while the transcript is being read win", async (t) => {
    const page = open(t, { empty: 2, transcript: { rows: [] } });
    page.press();
    await until(() => /211 lines read \(English\)/.test(page.text()), 9000, page.text());
    assert.ok("captions_blank" in await stages(page));
    await until(() => !page.shelf.isOpen(), 6000, "the panel to close again");
    assert.match(page.text(), /211 lines read \(English\)/);
  });

  check("exact captions win over a long transcript that would have worked", async (t) => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ time: `1:${String(i).padStart(2, "0")}`, text: `The transcript has line ${i}.` }));
    const page = open(t, { empty: 2, transcript: { rows, data: false, late: 38 } });
    page.press();
    await until(() => /lines read/.test(page.text()), 12000, page.text());
    assert.match(page.text(), /211 lines read \(English\)/);
    await until(() => !page.shelf.isOpen(), 9000, "the panel to close again");
    assert.match(page.text(), /211 lines read \(English\)/);
  });

  check("a transcript in the wrong language still leaves room for the captions", async (t) => {
    const page = open(t, { empty: 2, transcript: { rows: [{ time: "0:01", ms: 1000, text: "やかんがまた屋根にある。" }] } });
    page.press();
    await until(() => /211 lines read \(English\)/.test(page.text()), 9000, page.text());
  });

  check("a slow reply is waited for instead of asked for again", async (t) => {
    const page = open(t, { slow: 2200 });
    page.press();
    await until(() => /211 lines read \(English\)/.test(page.text()), 5000, page.text());
    assert.equal(page.state.requests.length, 1);
  });

  check("a reply that never comes doesn't hold up the transcript once another was empty", async (t) => {
    const early = open(t, { empty: true, captionsOn: true, stuck: [2], transcript: { rows: ROWS } });
    const first = open(t, { empty: true, stuck: [1], transcript: { rows: ROWS } });
    await wait(200);
    early.press();
    first.press();
    await until(() => /\(transcript panel\)/.test(early.text()), 2600, early.text());
    await until(() => /\(transcript panel\)/.test(first.text()), 3000, first.text());
  });

  check("an empty reply from before the click counts", async (t) => {
    const page = open(t, { empty: true, captionsOn: true, transcript: { rows: ROWS } });
    await wait(200);
    page.press();
    await until(() => /\(transcript panel\)/.test(page.text()), 1500, page.text());
    await until(() => page.state.track.languageCode === "en", 500, "the viewer's captions to come back");
  });

  check("moving on calls off speech for the last video", async (t) => {
    const slow = await new StandIn({ delay: 4000 }).start();
    t.after(() => slow.stop());
    const page = open(t, { port: slow.port, token: slow.token });
    page.press();
    await until(() => slow.to("/clip").length, 5000, "speech to be asked for");
    page.go("after");
    await until(() => page.sent.some((m) => m.type === "clipCancel"), 1000, "it to be called off");
    await until(() => slow.to("/clip").every((a) => a.hungUp), 1000, "the helper to see the connection close");
  });
  await Promise.allSettled(tests);
});
