"use strict";
// A pretend YouTube page that plays in real time, with the real extension files on it.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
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

// The extension always asks port 8765. A real helper may be running there, so tests must never reach it.
function toPort(port) {
  if (!port || port === 8765) throw new Error("Tests need a port of their own.");
  return (address, options) => {
    const url = new URL(address);
    assert.equal(url.host, "127.0.0.1:8765");
    url.port = port;
    return fetch(url, options);
  };
}

// Loads background.js the way Chrome would, with only the chrome.* calls it uses.
function background(stored, port) {
  let listener;
  const chrome = {
    storage: { local: { get: async () => stored, setAccessLevel() {} } },
    runtime: { id: "me", onMessage: { addListener: (f) => { listener = f; } } },
  };
  const world = vm.createContext({ chrome, fetch: toPort(port), btoa, Uint8Array, String, JSON, Map, AbortController, console, performance });
  world.importScripts = (name) => vm.runInContext(read(name), world);
  vm.runInContext(read("background.js"), world);
  return (message) => new Promise((done) => {
    assert.equal(listener(message, { id: "me" }, done), true);
  });
}

// YouTube's transcript panel, in its newer or older layout, with made-up rows: { time: "1:02", text, ms }.
// `data` is whether the panel's reply can be read, `late` how many rows only show up after scrolling,
// `wait` how long after its rows the data comes.
function addTranscript(window, { layout = "new", open = false, data = true, rows, late = 0, wait: dataWait = 0, video = "kosys", language = "", button = true }, ask) {
  const { document } = window;
  const make = (parent, tag, className = "", text = "") => {
    const node = parent.appendChild(document.createElement(tag));
    if (className) node.className = className;
    if (text) node.append(...text.split("<br>").flatMap((t, i) => (i ? [document.createElement("br"), t] : [t])));
    return node;
  };
  const shelf = { clicks: 0, closed: 0, rows, video, data };
  const panel = make(document.body, "ytd-engagement-panel-section-list-renderer");
  const show = (yes) => panel.setAttribute("visibility", `ENGAGEMENT_PANEL_VISIBILITY_${yes ? "EXPANDED" : "HIDDEN"}`);
  show(false);
  const close = make(make(panel, "div"), "button");
  close.parentElement.id = "visibility-button";
  close.addEventListener("click", () => { shelf.closed++; show(false); });
  const list = make(panel, "div");
  const add = ({ time, text }) => {
    if (layout === "new") {
      const row = make(list, "transcript-segment-view-model");
      make(row, "div", "ytwTranscriptSegmentViewModelTimestamp", time);
      make(row, "div", "ytwTranscriptSegmentViewModelTimestampA11yLabel", `${Number(time.split(":").at(-1))} seconds`);
      make(row, "span", "ytAttributedStringHost", text);
    } else {
      const row = make(make(list, "ytd-transcript-segment-renderer"), "div", "segment");
      make(row, "div", "segment-timestamp", `\n  ${time}\n`);
      make(row, "yt-formatted-string", "segment-text", text);
    }
  };
  let below = [];
  Object.defineProperties(list, {
    clientHeight: { value: 400 }, scrollHeight: { get: () => 400 + 20 * below.length + 1 },
    scrollTop: { get: () => shelf.scrolled || 0, set: (to) => { shelf.scrolled = to; if (to > 0) setTimeout(() => below.splice(0, 2).forEach(add), 60); } },
  });
  shelf.fill = () => {
    list.replaceChildren();
    below = shelf.rows.slice(shelf.rows.length - late);
    shelf.rows.slice(0, shelf.rows.length - late).forEach(add);
  };
  shelf.reply = () => JSON.stringify(layout === "new"
    ? { content: shelf.rows.map(({ time, text }) => ({ timelineItemViewModel: { timestamp: time, contentItems: [{ transcriptSegmentViewModel: {
      simpleText: text, timestamp: time, timestampA11yLabel: "some seconds" } }], tap: { videoId: shelf.video } } })) }
    : { body: shelf.rows.map(({ ms, text }) => ({ transcriptSegmentRenderer: { startMs: String(ms), endMs: String(ms + 900), snippet: { runs: [{ text }] } } })),
      footer: language && { transcriptFooterRenderer: { languageMenu: { sortFilterSubMenuRenderer: { subMenuItems: [
        { title: "Something else", selected: false }, { title: language, selected: true }] } } } } });
  shelf.open = () => {
    show(true);
    setTimeout(() => {
      if (shelf.data) setTimeout(() => ask(layout === "new" ? "/youtubei/v1/get_panel" : "/youtubei/v1/get_transcript", shelf.reply()), dataWait);
      shelf.fill();
    }, 80);
  };
  shelf.isOpen = () => panel.getAttribute("visibility").endsWith("EXPANDED");
  if (button) make(make(document.body, "ytd-video-description-transcript-section-renderer"), "button").addEventListener("click", () => { shelf.clicks++; shelf.open(); });
  if (open) { show(true); shelf.fill(); }
  return shelf;
}

// `stuck` lists the caption requests, counted from 1, that never get a reply.
// `slow` is how long each caption reply takes.
// `empty` is whether caption replies come back with nothing in them, or how many do before a real one.
function youtube({ port, token, video = "kosys", languages = ["ja", "en"], captionsOn = false, empty = false, slow = 0, stuck = [], stored = { token }, cast = true, transcript = null, detect = null, html5 = null } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="movie_player"><video></video></div></body>', {
    url: `https://www.youtube.com/watch?v=${video}`, runScripts: "outside-only", pretendToBeVisual: true,
  });
  const { window } = dom;
  let panel_reply = "";
  let replies = 0;
  // What the page had before any script ran.
  window.fetch = async (address) => ({ clone: () => ({ text: async () => {
    if (address.includes("timedtext") && stuck.includes(++replies)) await new Promise(() => {});
    if (slow && address.includes("timedtext")) await wait(slow);
    const url = new URL(address, "https://www.youtube.com");
    if (url.pathname.startsWith("/youtubei/")) return panel_reply;
    if (typeof empty === "number" ? empty-- > 0 : empty) return "";
    return REPLIES[url.searchParams.get("lang")];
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

  const shelf = transcript && addTranscript(window, transcript, (path, body) => { panel_reply = body; window.fetch(path); });

  // A video that plays in real time.
  const element = window.document.querySelector("video");
  let from = null, at = 0, level = 1;
  const clock = {
    currentTime: { get: () => (from === null ? at : at + (performance.now() - from) / 1000), set: (v) => { at = v; if (from !== null) from = performance.now(); } },
    paused: { get: () => from === null }, readyState: { value: 4 }, seeking: { value: false }, ended: { value: false },
    playbackRate: { value: 1, writable: true },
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
  const pass = background(stored, port);
  const sent = [];
  const messages = new Set();
  const send = async (message) => {
    sent.push(message);
    if (html5 && message.type === "checkSite") return html5.approved !== false;
    return pass(message);
  };
  const refuse = async (message) => (message.type === "cast" ? { ok: true, data: { state: "failed", error: "no credits" } } : send(message));
  window.chrome = { ...(detect && { i18n: { detectLanguage: async (text) => detect(text) } }), runtime: { id: "me", sendMessage: cast ? send : refuse } };
  window.chrome.runtime.onMessage = { addListener: listener => messages.add(listener), removeListener: listener => messages.delete(listener) };
  if (html5) {
    dom.reconfigure({url: "https://videos.example/watch?secret=private"});
    player.removeAttribute("id");
    element.setAttribute("src", "/movie.mp4?signature=private");
    Object.defineProperty(element, "textTracks", {value: html5.tracks});
    window.eval(read("lib/sites.js"));
    window.eval(read("lib/html5.js"));
  }
  // jsdom leaves event.source empty; browsers fill it in.
  window.postMessage = (data) => setTimeout(() => window.dispatchEvent(new window.MessageEvent("message", { data: structuredClone(data), source: window })), 0);
  const copied = [];
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async (text) => { copied.push(text); } } });
  // Load what the manifest loads, in its order.
  for (const name of JSON.parse(read("manifest.json")).content_scripts[1].js) window.eval(read(name));

  return {
    window, state, sounds, levels, element, sent, shelf,
    notify: message => { for (const listener of messages) listener(message); },
    pause: () => { at = element.currentTime; from = null; element.dispatchEvent(new window.Event("pause")); },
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

module.exports = { youtube, toPort, read, wait, until, ROOT };
