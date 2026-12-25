// The small panel on YouTube's watch page, and the glue between captions, helper and player.
(function () {
  "use strict";
  const { parse, fromRows, choose } = globalThis.MimicastCaptions;
  const { Dubber } = globalThis.MimicastDubber;
  const { readWav } = globalThis.MimicastAudio;

  const LANGUAGES = new Intl.DisplayNames(["en"], { type: "language" });
  const languageName = (code) => { try { return LANGUAGES.of(code); } catch { return code; } };
  const videoOnPage = () => (location.pathname === "/watch" && new URLSearchParams(location.search).get("v")) || "";
  const element = () => document.querySelector("#movie_player video");
  const inAd = () => !!document.querySelector("#movie_player.ad-showing");
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));

  let show = fresh("");        // everything about the video on screen
  let context = null;          // one AudioContext for the whole visit

  function fresh(video) {
    return { video, state: "idle", lines: [], source: "", language: "", original: null, dubber: null, problem: "", saved: 0, made: 0, transcript: null };
  }

  // ---- messages ----------------------------------------------------------------------------

  const waiting = new Map();
  let asked = 0;

  function askPage(type, body, wait) {
    const id = ++asked;
    return new Promise((done) => {
      const timer = setTimeout(() => { waiting.delete(id); done(null); }, wait);
      waiting.set(id, (value) => { clearTimeout(timer); waiting.delete(id); done(value); });
      window.postMessage({ from: "mimicast", type, id, ...body }, location.origin);
    });
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== window || message?.from !== "mimicast-page") return;
    if (message.type === "answer") waiting.get(message.id)?.(message.value);
    if (message.type === "transcript" && message.video === show.video) show.transcript = message.text;
  });

  async function askHelper(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch {
      // Chrome drops a call after 30 seconds. The helper still finishes and saves it, so the next try is quick.
      return { ok: false, error: chrome.runtime?.id ? "Sarvam is slow to answer. Trying that line again." : "The extension was updated. Reload this page." };
    }
  }

  // ---- captions ----------------------------------------------------------------------------

  async function readCaptions(mine, language) {
    while (inAd() && show === mine) await pause(300); // the player describes the ad until it ends
    let tracks = null;
    for (let i = 0; i < 20 && !tracks && show === mine; i++) {
      tracks = await askPage("tracks", { video: mine.video }, 1000);
      if (!tracks) await pause(300);
    }
    if (show !== mine) return;
    const track = choose(tracks || [], language);
    if (tracks && !track) {
      const others = [...new Set(tracks.map((t) => languageName(t.languageCode)))].join(", ");
      throw new Error(tracks.length
        ? `No ${languageName(language.split("-")[0])} captions here, only ${others}. Translating comes later.`
        : "This video has no captions, so there's nothing to dub. You can load a caption file instead.");
    }
    if (track) {
      const reply = await askPage("load", { video: mine.video, track }, 60000);
      const lines = parse(reply?.text);
      if (lines.length) {
        mine.lines = lines;
        mine.source = `${languageName(track.languageCode)}${track.kind === "asr" ? ", automatic" : ""}`;
        readOriginal(mine, tracks, track); // not awaited: the dub doesn't need it yet
        return;
      }
    }
    if (show !== mine) return;
    const lines = await readTranscript(mine, language);
    if (lines.length) {
      mine.lines = lines;
      mine.source = "transcript panel";
      return;
    }
    throw new Error("YouTube didn't hand over the captions. Reload the page and try again, or load a caption file.");
  }

  // The original-language track sometimes names who is speaking. Kept for the casting step.
  async function readOriginal(mine, tracks, used) {
    const heard = tracks.find((t) => t.kind === "asr")?.languageCode;
    const others = tracks.filter((t) => t.languageCode.split("-")[0] !== used.languageCode.split("-")[0]);
    const track = heard ? choose(others, heard) : others.length === 1 ? others[0] : null;
    if (!track) return;
    const reply = await askPage("load", { video: mine.video, track }, 60000);
    const lines = parse(reply?.text);
    if (!lines.length) return;
    mine.original = { language: languageName(track.languageCode), lines };
    if (mine.dubber) mine.dubber.original = lines;
  }

  // Fallback: open YouTube's own transcript and copy it, from its data if possible, otherwise off the page.
  async function readTranscript(mine, language) {
    const button = document.querySelector("ytd-video-description-transcript-section-renderer button");
    if (!button) return [];
    button.click();
    for (let i = 0; i < 30 && !mine.transcript; i++) await pause(100);
    let lines = parse(mine.transcript);
    if (!lines.length) {
      const rows = new Map();
      for (let still = 0; still < 4 && show === mine;) {
        const found = [...document.querySelectorAll("ytd-transcript-segment-renderer, transcript-segment-view-model")];
        const before = rows.size;
        for (const row of found) {
          const time = row.textContent.match(/\b(?:\d+:)?\d{1,2}:\d\d\b/)?.[0];
          const text = row.querySelector(".segment-text, .yt-core-attributed-string")?.textContent;
          if (time && text) rows.set(`${time}|${text}`, { time, text });
        }
        found.at(-1)?.scrollIntoView();
        still = rows.size === before ? still + 1 : 0;
        await pause(250);
      }
      lines = fromRows([...rows.values()]);
    }
    // The panel picks its own language. Don't read Japanese out in an English voice.
    const text = lines.map((l) => l.text).join("");
    const latin = (text.match(/\p{Script=Latin}/gu) || []).length / ((text.match(/\p{L}/gu) || []).length || 1);
    return language.startsWith("en") === latin > 0.6 ? lines : [];
  }

  // ---- starting and stopping -----------------------------------------------------------------

  async function begin(file) {
    const mine = show;
    if (!mine.video || mine.state === "reading" || mine.state === "on") return;
    // Made inside the click, because browsers only let sound start from one.
    context ||= new AudioContext({ latencyHint: "interactive" });
    context.resume();
    Object.assign(mine, { state: "reading", problem: "" });
    draw();
    try {
      const helper = await askHelper({ type: "status" });
      if (!helper.ok) throw new Error(helper.error);
      if (!helper.data.key) throw new Error("The helper has no Sarvam key. Put it in helper/.env and restart the helper.");
      if (file) {
        mine.lines = parse(await file.text());
        mine.source = file.name;
        if (!mine.lines.length) throw new Error("That file has no lines I can read. Use .srt, .vtt or YouTube's json3.");
      } else if (!mine.lines.length || (mine.language && mine.language !== helper.data.language_code)) {
        mine.language = helper.data.language_code;
        await readCaptions(mine, helper.data.language_code);
      }
      if (show !== mine) return;
      const video = element();
      if (!video) throw new Error("I can't find the player. Reload the page.");
      mine.dubber = new Dubber({
        video, context, lines: mine.lines, original: mine.original?.lines, blocked: inAd,
        under: Number(slider.value) / 100,
        getClip: (line) => getClip(mine, line),
        onProblem: (problem) => { mine.problem = problem.message; },
      });
      mine.dubber.start();
      mine.state = "on";
    } catch (problem) {
      Object.assign(mine, { state: "idle", problem: problem.message });
    }
    draw();
  }

  async function getClip(mine, line) {
    const reply = await askHelper({ type: "clip", body: { video: mine.video, line: line.index, text: line.text } });
    if (!reply?.ok) throw new Error(reply?.error || "The helper didn't answer.");
    mine[reply.saved ? "saved" : "made"]++;
    mine.problem = "";
    const bytes = Uint8Array.from(atob(reply.audio), (c) => c.charCodeAt(0));
    const sound = readWav(bytes);
    if (sound) return sound;
    const decoded = await context.decodeAudioData(bytes.buffer);
    return { samples: decoded.getChannelData(0), rate: decoded.sampleRate };
  }

  function end() {
    show.dubber?.stop();
    show.dubber = null;
    show.state = "idle";
    draw();
  }

  // ---- the panel -----------------------------------------------------------------------------

  const STYLE = `
    :host { all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2100; font: 13px/1.45 system-ui, sans-serif; }
    .box { width: 268px; box-sizing: border-box; padding: 12px 14px; border-radius: 12px; background: #17181c; color: #f3f1ec; box-shadow: 0 6px 24px #0008; }
    .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    b { font-size: 14px; }
    button, label { font: inherit; border: 0; border-radius: 8px; padding: 6px 12px; cursor: pointer; background: #2b2d34; color: inherit; }
    button.main { background: #f0b429; color: #17181c; font-weight: 600; }
    button:disabled { opacity: .55; cursor: default; }
    button:focus-visible, label:focus-within { outline: 2px solid #f3f1ec; outline-offset: 2px; }
    p { margin: 8px 0 0; color: #c9c6be; overflow-wrap: anywhere; }
    p.problem { color: #ff9f8a; }
    .mix { display: flex; align-items: center; gap: 10px; margin-top: 10px; padding: 0; background: none; font-size: 12px; cursor: default; color: #c9c6be; }
    .mix input { flex: 1; min-width: 0; accent-color: #f0b429; }
    .more { display: flex; gap: 8px; margin-top: 10px; }
    .more > * { font-size: 12px; padding: 4px 9px; }
    input[type=file] { position: absolute; width: 1px; height: 1px; opacity: 0; }
    [hidden] { display: none !important; }`;

  const host = document.createElement("div");
  const shade = host.attachShadow({ mode: "closed" });
  const make = (tag, parent, props = {}) => parent.appendChild(Object.assign(document.createElement(tag), props));
  make("style", shade, { textContent: STYLE });
  const box = make("div", shade, { className: "box" });
  const top = make("div", box, { className: "top" });
  make("b", top, { textContent: "Mimicast" });
  const toggle = make("button", top, { className: "main", type: "button" });
  const captions = make("p", box);
  const progress = make("p", box);
  const timing = make("p", box);
  const problem = make("p", box, { className: "problem" });
  problem.setAttribute("role", "status");
  const mix = make("label", box, { className: "mix", textContent: "Original under the dub" });
  const slider = make("input", mix, { type: "range", min: 0, max: 60, step: 5 });
  slider.value = localStorage.getItem("mimicast-under") || 0;
  const more = make("div", box, { className: "more" });
  const pick = make("label", more, { textContent: "Caption file" });
  const file = make("input", pick, { type: "file", accept: ".srt,.vtt,.json,.json3,.xml,.ttml" });
  const copy = make("button", more, { type: "button", textContent: "Copy report" });

  // YouTube treats keys pressed anywhere on the page as shortcuts.
  for (const name of ["keydown", "keyup", "keypress"]) host.addEventListener(name, (e) => e.stopPropagation());
  toggle.addEventListener("click", () => (show.state === "on" ? end() : begin()));
  file.addEventListener("change", () => {
    const chosen = file.files[0];
    file.value = "";
    if (!chosen) return;
    if (show.state === "on") end();
    begin(chosen);
  });
  slider.addEventListener("input", () => {
    localStorage.setItem("mimicast-under", slider.value);
    if (show.dubber) show.dubber.set.under = Number(slider.value) / 100;
  });
  copy.addEventListener("click", async () => {
    await navigator.clipboard.writeText(reportText()).catch(() => {});
    copy.textContent = "Copied";
    setTimeout(() => { copy.textContent = "Copy report"; }, 1500);
  });

  function write(node, text) {
    if (node.textContent !== text) node.textContent = text;
    node.hidden = !text;
  }

  function draw() {
    host.hidden = !show.video;
    host.style.display = show.video ? "" : "none";
    toggle.textContent = { idle: "Dub this", reading: "Reading...", on: "Stop" }[show.state];
    toggle.disabled = show.state === "reading";
    const count = show.lines.length;
    write(captions, count
      ? `${count} lines read (${show.source})${show.original ? `, plus ${show.original.lines.length} in ${show.original.language}` : ""}`
      : show.state === "reading" ? "Getting the captions. An ad has to finish first." : "");
    const now = show.dubber?.report();
    write(progress, now ? `${now.readyAhead} ready ahead. ${show.made} voiced, ${show.saved} from saved clips` : "");
    write(timing, now?.spoken || now?.missed
      ? `${now.onTime} of ${now.spoken} on time, worst ${now.worst} ms${now.cut ? `, ${now.cut} cut to fit` : ""}${now.missed ? `, ${now.missed} not ready` : ""}` : "");
    write(problem, show.problem);
    copy.hidden = !now;
  }

  function reportText() {
    const now = show.dubber?.report();
    if (!now) return "";
    return [
      `Mimicast report for ${show.video}`,
      `Captions: ${show.lines.length} lines (${show.source})${show.original ? `, ${show.original.lines.length} in ${show.original.language}` : ""}`,
      `Spoken: ${now.spoken}. Within 200 ms: ${now.onTime}. Worst: ${now.worst} ms. Cut to fit: ${now.cut}. Not ready: ${now.missed}.`,
      `Clips: ${show.made} voiced, ${show.saved} saved.`,
      `Browser: ${navigator.userAgent}`,
      "", "line\tcaption at\tlate by\tnote\ttext",
      ...now.detail.map((d) => `${d.line}\t${d.at.toFixed(2)}s\t${d.ms === null ? "-" : `${d.ms} ms`}\t${d.note}\t${d.text}`),
    ].join("\n");
  }

  // ---- the loop ------------------------------------------------------------------------------

  // YouTube changes videos without reloading the page.
  function followPage() {
    const video = videoOnPage();
    if (video === show.video) return;
    show.dubber?.stop();
    show = fresh(video);
    draw();
  }

  document.documentElement.appendChild(host);
  document.addEventListener("yt-navigate-finish", followPage);
  followPage();
  draw();
  setInterval(() => { followPage(); show.dubber?.tick(); }, 50);
  setInterval(draw, 500);
})();
