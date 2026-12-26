"use strict";
// The whole chain without a browser: a pretend YouTube page, the real extension files, the real helper
// on port 8765, and a fake Sarvam. It runs in real time, so it takes about 20 seconds.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawn } = require("node:child_process");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(ROOT, "extension", name), "utf8");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const value = check(); if (value) return value; }
  throw new Error(`Timed out: ${what}`);
}

const track = (count, gap, words) => JSON.stringify({ events: Array.from({ length: count }, (_, i) => (
  { tStartMs: 1500 + i * gap, dDurationMs: gap - 200, segs: [{ utf8: `${words} ${i + 1}.` }] })) });
const REPLIES = { en: track(211, 2000, "Someone took it, line").replace("line 4.", "Aaargh."), ja: track(251, 1700, "だれか"), ko: track(90, 2000, "누가") };

let token, log;
const spokenBy = (text) => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((row) => JSON.parse(row)).filter((c) => c.text && [`${text}.`, `${text}!`].includes(c.text)).at(-1);
const running = [];

test.before(async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "mimicast-"));
  const launch = (args, env, ready) => new Promise((done, fail) => {
    const child = spawn("python3", args, { env: { ...process.env, PYTHONUNBUFFERED: "1", ...env } });
    running.push(child);
    let text = "";
    child.stdout.on("data", (d) => { text += d; if (ready.test(text)) done(text); });
    child.stderr.on("data", (d) => { text += d; });
    child.on("exit", () => fail(new Error(text)));
  });
  log = path.join(data, "calls.jsonl");
  await launch([path.join(__dirname, "fake_sarvam.py"), "8799", "0.3", log], {}, /ready/);
  const said = await launch([path.join(ROOT, "helper", "helper.py")], {
    MIMICAST_DATA: data, MIMICAST_CONFIG: path.join(data, "config.json"), SARVAM_API_KEY: "test-key",
    MIMICAST_API_URL: "http://127.0.0.1:8799",
  }, /Ctrl\+C/);
  token = said.match(/token\s+(\S+)/)[1];
});
test.after(() => running.forEach((child) => child.kill()));

// Loads background.js the way Chrome would, with only the chrome.* calls it uses.
function background(stored) {
  let listener;
  const chrome = {
    storage: { local: { get: async () => stored, setAccessLevel() {} } },
    runtime: { id: "me", onMessage: { addListener: (f) => { listener = f; } } },
  };
  const world = vm.createContext({ chrome, fetch, btoa, Uint8Array, String, JSON, console, performance });
  world.importScripts = (name) => vm.runInContext(read(name), world);
  vm.runInContext(read("background.js"), world);
  return (message) => new Promise((done) => {
    assert.equal(listener(message, { id: "me" }, done), true);
  });
}

function youtube({ video = "kosys", languages = ["ja", "en"], captionsOn = false, empty = false, stored = { token }, cast = true } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="movie_player"><video></video></div></body>', {
    url: `https://www.youtube.com/watch?v=${video}`, runScripts: "outside-only", pretendToBeVisual: true,
  });
  const { window } = dom;
  // What the page had before any script ran.
  window.fetch = async (address) => ({ clone: () => ({ text: async () => {
    const url = new URL(address, "https://www.youtube.com");
    return empty ? "" : REPLIES[url.searchParams.get("lang")];
  } }) });
  window.eval(read("page.js"));

  const player = window.document.getElementById("movie_player");
  const state = { track: {}, requests: [], shown: video };
  const request = (lang) => {
    state.requests.push(lang);
    window.fetch(`/api/timedtext?v=${state.shown}&lang=${lang}&fmt=json3`);
  };
  Object.assign(player, {
    loadModule() {}, unloadModule() {},
    getOption: (_, name) => (name === "track" ? state.track : undefined),
    // Like a real player: choosing the track that's already showing asks for nothing.
    setOption(_, name, value) {
      if (value.languageCode && value.languageCode !== state.track.languageCode) request(value.languageCode);
      state.track = value;
    },
    getPlayerResponse: () => ({ videoDetails: { videoId: state.shown, title: "Episode 4", author: "OPAP" }, captions: { playerCaptionsTracklistRenderer: {
      captionTracks: languages.map((l) => ({ languageCode: l, name: { simpleText: l } })) } } }),
  });
  if (captionsOn) player.setOption("captions", "track", { languageCode: "en" });

  // A video that plays in real time.
  const element = window.document.querySelector("video");
  let from = null, at = 0, level = 1;
  const clock = {
    currentTime: { get: () => (from === null ? at : at + (performance.now() - from) / 1000), set: (v) => { at = v; if (from !== null) from = performance.now(); } },
    paused: { get: () => from === null }, readyState: { value: 4 }, seeking: { value: false }, ended: { value: false },
    playbackRate: { value: 1 },
    volume: { get: () => level, set: (v) => { level = v; element.dispatchEvent(new window.Event("volumechange")); } },
  };
  Object.defineProperties(element, clock);
  const levels = [];
  const sampler = setInterval(() => levels.push(level), 20);

  const sounds = [];
  window.AudioContext = class {
    constructor() { this.state = "running"; this.outputLatency = 0.01; this.zero = performance.now(); this.destination = {}; }
    get currentTime() { return (performance.now() - this.zero) / 1000; }
    resume() {}
    createBuffer(_, length, rate) { return { length, rate, copyToChannel() {} }; }
    createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } }; }
    createBufferSource() {
      const context = this;
      return { connect() {}, disconnect() {}, stop() {}, start(when) { sounds.push(element.currentTime + when - context.currentTime + 0.01); } };
    }
  };
  // The panel's shadow root is closed, so keep a hand on it.
  let panel;
  const attach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (options) { panel = attach.call(this, options); return panel; };
  const pass = background(stored);
  const sent = [];
  const send = (message) => { sent.push(message); return pass(message); };
  const refuse = async (message) => (message.type === "cast" ? { ok: true, data: { state: "failed", error: "no credits" } } : send(message));
  window.chrome = { runtime: { id: "me", sendMessage: cast ? send : refuse } };
  // jsdom leaves event.source empty; browsers fill it in.
  window.postMessage = (data) => setTimeout(() => window.dispatchEvent(new window.MessageEvent("message", { data: structuredClone(data), source: window })), 0);
  const copied = [];
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async (text) => { copied.push(text); } } });
  // Load what the manifest loads, in its order.
  for (const name of JSON.parse(read("manifest.json")).content_scripts[1].js) window.eval(read(name));

  return {
    window, state, sounds, levels, element, sent,
    async timings() {
      const button = [...panel.querySelectorAll("button")].find((b) => b.textContent === "Copy timings");
      if (button.hidden) return null;
      button.click();
      await wait(0);
      return copied.pop();
    },
    text: () => [...panel.querySelectorAll(".box > p")].filter((p) => !p.hidden).map((p) => p.textContent).join(" | "),
    press: () => panel.querySelector("button.main").click(),
    panel: () => panel,
    play: () => { from = performance.now(); element.dispatchEvent(new window.Event("play")); },
    choose: (name, text) => {
      const input = panel.querySelector("input[type=file]");
      Object.defineProperty(input, "files", { value: [{ name, text: async () => text }], configurable: true });
      input.dispatchEvent(new window.Event("change"));
    },
    go(next) { state.shown = next; state.track = {}; dom.reconfigure({ url: `https://www.youtube.com/watch?v=${next}` }); },
    close() { clearInterval(sampler); window.close(); },
  };
}

test("dubs a page: every line in hand first, each on time, the original lowered, captions put back", async (t) => {
  const page = youtube();
  t.after(() => page.close());
  page.press();
  await until(() => page.text().includes("211 lines read"), 5000, "captions");
  assert.equal(page.sounds.length, 0);
  await until(() => page.text().includes("plus 251 in Japanese"), 5000, "the original's captions");
  assert.equal(Object.keys(page.state.track).length, 0);
  await until(() => /Casting|Choosing|Reading|Working/.test(page.text()), 5000, "the cast to start");
  await until(() => /[3-9] ready ahead|\d\d ready ahead/.test(page.text()), 40000, "clips");
  page.play();
  await wait(12000);
  assert.ok(page.sounds.length >= 5, `${page.sounds.length} sounds`);
  const due = [1.5, 3.5, 5.5, 9.5, 11.5]; // the fourth line is a scream, so the original keeps it
  page.sounds.slice(0, 5).forEach((at, i) => assert.ok(Math.abs(at - due[i]) < 0.1, `sound ${i + 1} at ${at}`));
  const [first, second, third] = [1, 2, 3].map((n) => spokenBy(`Someone took it, line ${n}`));
  assert.equal(first.speaker, third.speaker);
  assert.notEqual(first.speaker, second.speaker);
  assert.equal(third.text.at(-1), "!");
  assert.ok(third.loudness > 1);
  assert.match(page.panel().querySelector("summary").textContent, /Now: (Akane|Uyagawa), (angry|neutral)/);
  assert.match(page.text(), /(\d+) of \1 on time/);
  assert.equal(Math.min(...page.levels), 0);
  assert.ok(!/Sarvam|helper|failed/i.test(page.text()), page.text());

  // The timings cover the whole way from the click, and give nothing away.
  const copied = await page.timings();
  const { summary, events, session_id } = JSON.parse(copied);
  const steps = ["click", "helper_ready", "captions_ready", "cast_request", "cast_ready", "dub_start", "first_ready", "first_scheduled", "first_started"];
  steps.reduce((before, step) => { assert.ok(summary.startup_ms[step] >= before, `${step}: ${JSON.stringify(summary.startup_ms)}`); return summary.startup_ms[step]; }, 0);
  assert.ok(summary.startup_ms.original_ready > 0);
  assert.equal(events.find((e) => e.event === "dub_start").count, 0);
  assert.ok(summary.cues.started >= 5 && summary.cues.missed === 0 && summary.cues.stale_starts === 0, JSON.stringify(summary.cues));
  assert.ok(summary.late_ms.p95 <= 100, JSON.stringify(summary.late_ms));
  const way = events.filter((e) => e.cue_id === "0").map((e) => e.event);
  assert.deepEqual(way.filter((name) => !name.startsWith("first_")), ["dispatch", "reply", "decoded", "ready", "scheduled", "started"]);
  const reply = events.find((e) => e.event === "reply");
  assert.ok(reply.helper_ms > 0 && reply.round_trip_ms >= reply.helper_ms - 1, JSON.stringify(reply));
  for (const secret of ["Someone", "Akane", "Uyagawa", "kosys", "Episode", "OPAP", "angry", token]) assert.ok(!copied.includes(secret), secret);
  const sent = page.sent.filter((m) => m.body?.trace);
  assert.equal(sent.find((m) => m.type === "cast").body.trace.session_id, session_id);
  assert.deepEqual(Object.keys(sent.find((m) => m.type === "clip").body.trace), ["session_id", "generation", "cue_id", "revision", "attempt", "media_ms", "cue_start_ms", "rate"]);

  // Swap a voice, and correct the line that's playing.
  const rows = () => [...page.panel().querySelectorAll(".who")];
  assert.deepEqual(rows().slice(0, 2).map((r) => r.children[1].textContent.split(" ")[0]), ["Akane", "Uyagawa"]);
  const select = rows()[1].querySelector("select");
  const changed = sent.find((m) => m.type === "clip" && m.body.who === rows()[1].dataset.who).body;
  assert.equal(page.panel().querySelectorAll("optgroup").length % 2, 0);
  select.value = "rustom_en_suspense";
  select.dispatchEvent(new page.window.Event("change"));
  await until(() => rows()[1].querySelector("select").value === "rustom_en_suspense" && spokenBy("Someone took it, line 1").speaker, 3000, "the new voice");
  await until(() => fs.readFileSync(log, "utf8").includes('"rustom_en_suspense"') && [10, 12, 14, 16].some((n) => spokenBy(`Someone took it, line ${n}`)?.speaker === "rustom_en_suspense"), 5000, "coming lines in the new voice");
  const before = rows().map((r) => r.children[1].textContent).join();
  page.window.dispatchEvent(new page.window.KeyboardEvent("keydown", { code: "Digit3", altKey: true }));
  await until(() => rows().map((r) => r.children[1].textContent).join() !== before, 3000, "the corrected line");

  // Rewind to a line already heard before the voice swap.
  assert.ok(changed.line === 0 || changed.line === 1);
  page.element.dispatchEvent(new page.window.Event("seeking"));
  page.element.currentTime = 0;
  page.element.dispatchEvent(new page.window.Event("seeked"));
  await until(() => page.element.currentTime > 1.9 + 2 * changed.line, 6000, "the replay");
  const replay = JSON.parse(await page.timings());
  const starts = replay.events.filter((e) => e.event === "started" && e.cue_id === String(changed.line));
  assert.deepEqual(starts.map((e) => [e.generation, e.revision]), [[0, 0], [1, 1]]);
  assert.equal(replay.summary.cues.stale_starts, 0);
  assert.equal(spokenBy(`Someone took it, line ${changed.line + 1}`).speaker, "rustom_en_suspense");
});

test("carries on in one voice when casting fails", async (t) => {
  const page = youtube({ video: "nocast", languages: ["en"], cast: false });
  t.after(() => page.close());
  assert.equal(await page.timings(), null, "nothing to copy before the first click");
  page.press();
  await until(() => /One voice for now\. Casting failed: no credits/.test(page.text()), 8000, page.text());
  await until(() => /[1-9]\d* ready ahead/.test(page.text()), 8000, "clips");
  assert.ok("cast_failed" in JSON.parse(await page.timings()).summary.startup_ms);
});

test("captions already on at page load, then a second watch from saved clips", async (t) => {
  const page = youtube({ captionsOn: true });
  t.after(() => page.close());
  page.press();
  await until(() => page.text().includes("211 lines read"), 3000, "captions");
  await until(() => page.text().includes("plus 251 in Japanese"), 5000, "the original's captions");
  assert.equal(page.state.track.languageCode, "en");
  assert.equal(page.state.requests.filter((r) => r === "en").length, 2, "once by the page, once when put back");
  await until(() => /, [1-9]\d from saved/.test(page.text()), 15000, "saved clips");
});

test("a Korean show loads the same way", async (t) => {
  const page = youtube({ video: "drama", languages: ["ko", "en"] });
  t.after(() => page.close());
  page.press();
  await until(() => page.text().includes("plus 90 in Korean"), 6000, "both tracks");
});

test("waits for an ad to finish before looking for captions", async (t) => {
  const page = youtube();
  t.after(() => page.close());
  const player = page.window.document.getElementById("movie_player");
  player.classList.add("ad-showing");
  page.state.shown = "advert";
  page.press();
  await wait(1500);
  assert.match(page.text(), /An ad has to finish first/);
  assert.equal(page.state.requests.length, 0);
  page.state.shown = "kosys";
  player.classList.remove("ad-showing");
  await until(() => page.text().includes("211 lines read"), 5000, "captions after the ad");
});

test("moving to another video starts clean", async (t) => {
  const page = youtube();
  t.after(() => page.close());
  page.press();
  await until(() => page.text().includes("211 lines read"), 5000, "captions");
  page.go("other");
  await until(() => page.text() === "", 1000, "an empty panel");
  page.press();
  await until(() => page.text().includes("211 lines read"), 5000, "the new video's captions");
});

test("says what's wrong in words", async (t) => {
  const noToken = youtube({ stored: {} });
  const wrong = youtube({ stored: { token: "nope" } });
  const foreign = youtube({ languages: ["ja"] });
  const none = youtube({ languages: [] });
  t.after(() => [noToken, wrong, foreign, none].forEach((p) => p.close()));
  for (const p of [noToken, wrong, foreign, none]) p.press();
  await until(() => /No token yet/.test(noToken.text()), 3000, noToken.text());
  await until(() => /doesn't match/.test(wrong.text()), 3000, wrong.text());
  await until(() => /No English captions here, only Japanese/.test(foreign.text()), 3000, foreign.text());
  await until(() => /no captions/.test(none.text()), 3000, none.text());
});

test("empty replies from YouTube end in a clear message, and a caption file still works", { timeout: 40000 }, async (t) => {
  const page = youtube({ empty: true });
  t.after(() => page.close());
  page.press();
  await until(() => /didn't hand over/.test(page.text()), 25000, page.text());
  page.choose("kosys.srt", "1\n00:00:01,000 --> 00:00:02,000\nHello from a file.\n");
  await until(() => page.text().includes("1 lines read (kosys.srt)"), 3000, page.text());
});
