// Watch panel shared by the YouTube adapter and explicitly enabled HTML5 sites.
(async function () {
  "use strict";
  const site = globalThis.MimicastSite;
  const scope = site && MimicastSites.scope(location.href);
  if (site) {
    if (!scope || site.attached) return;
    site.attached = true;
    const ok = await chrome.runtime.sendMessage({ type: "checkSite", pattern: scope.pattern }).catch(() => false);
    if (!ok) { site.attached = false; return; }
  }
  const lifetime = new AbortController();
  const scan = site && site.monitor(document, location);
  let media;
  const { parse, fromRows, transcriptLanguage, choose } = globalThis.MimicastCaptions;
  const { Dubber } = globalThis.MimicastDubber;
  const { readWav } = globalThis.MimicastAudio;
  const { Trace } = globalThis.MimicastTrace;

  const Lang = globalThis.MimicastLanguages;
  const LANGUAGES = new Intl.DisplayNames(["en"], { type: "language" });
  const languageName = (code) => { try { return LANGUAGES.of(code); } catch { return code; } };
  const videoOnPage = () => (location.pathname === "/watch" && new URLSearchParams(location.search).get("v")) || "";
  const element = () => site ? media?.video : document.querySelector("#movie_player video");
  const inAd = () => site ? site.advertising(element()) : !!document.querySelector("#movie_player.ad-showing");
  const PROVIDERS = { local: "Local, on this computer", sarvam: "Sarvam, online" };
  const SWITCHED = "The voice source changed, so the dub stopped. Press Dub this to start again with the new one.";
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));

  let show = fresh("");        // everything about the video on screen
  let context = null;          // one AudioContext for the whole visit

  function fresh(video) {
    return { video, state: "idle", lines: [], source: "", language: "", original: null, hearing: null, title: "", channel: "",
      provider: "", choice: "", cast: null, edits: new Map(), saving: null, picked: null, step: "", castProblem: "", dubber: null, problem: "", saved: 0, made: 0, transcript: null, leftover: "", trace: null, from: null };
  }

  // ---- messages ----------------------------------------------------------------------------

  const waiting = new Map();
  const blanks = new Map(); // caption request -> what to do once YouTube has twice sent nothing for it
  let asked = 0;

  function askPage(type, body, wait, id = ++asked) {
    return new Promise((done) => {
      const timer = setTimeout(() => { waiting.delete(id); done(null); }, wait);
      waiting.set(id, (value) => { clearTimeout(timer); waiting.delete(id); done(value); });
      window.postMessage({ from: "mimicast", type, id, ...body }, location.origin);
    });
  }

  if (!site) window.addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== window || message?.from !== "mimicast-page") return;
    if (message.type === "answer") waiting.get(message.id)?.(message.value);
    if (message.type === "blank") blanks.get(message.id)?.();
    if (message.type === "transcript" && message.video === show.video) show.transcript = message.text;
  });

  async function askHelper(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch {
      // Chrome drops a call after 30 seconds. The helper still finishes and saves it, so the next try is quick.
      return { ok: false, error: chrome.runtime?.id ? "The helper is slow to answer. Trying again." : "The extension was updated. Reload this page." };
    }
  }

  // ---- captions ----------------------------------------------------------------------------

  async function readCaptions(mine, language) {
    if (site) {
      const result = await site.captions(element(), language, mine.localTranslation, () => show === mine, mine.preferred);
      Object.assign(mine, result);
      return;
    }
    if (inAd()) {
      mine.trace.stage("ad_wait");
      while (inAd() && show === mine) await pause(300); // the player describes the ad until it ends
      mine.trace.stage("ad_over");
      mine.from = position(mine);
    }
    let found = null;
    for (let i = 0; i < 20 && !found && show === mine; i++) {
      found = await askPage("tracks", { video: mine.video }, 1000);
      if (!found) await pause(300);
    }
    if (show !== mine) return;
    const tracks = found?.tracks;
    mine.title = found?.title || document.title.replace(/ - YouTube$/, "");
    mine.channel = found?.channel || "";
    const track = Lang.track(tracks || [], mine.preferred || language, mine.localTranslation && !mine.preferred, choose);
    if (tracks && !track) {
      const others = [...new Set(tracks.map((t) => languageName(t.languageCode)))].join(", ");
      throw new Error(tracks.length
        ? `No ${languageName(mine.preferred || language.split("-")[0])} captions here, only ${others}. Choose automatic caption language on Local.`
        : "This video has no captions, so there's nothing to dub. You can load a caption file instead.");
    }
    const exact = (lines) => {
      mine.lines = lines;
      mine.language = Lang.base(track.languageCode);
      mine.source = `${languageName(track.languageCode)}${track.kind === "asr" ? ", automatic" : ""}`;
      mine.hearing = readOriginal(mine, tracks, track);
    };
    const id = ++asked;
    const never = new Promise(() => {});
    let captions = Promise.resolve([]);
    if (track) {
      const blank = new Promise((done) => { blanks.set(id, done); });
      captions = askPage("load", { video: mine.video, track }, 60000, id).then((reply) => { blanks.delete(id); return parse(reply?.text); });
      const lines = await Promise.race([captions, blank]);
      if (show !== mine) return;
      if (lines?.length) return exact(lines);
      mine.trace.stage("captions_blank");
    }
    // The transcript has whole seconds only. The page goes on asking for the captions meanwhile, and they win if they come first.
    const read = await Promise.race([
      captions.then((lines) => (lines.length ? { exact: lines } : never)),
      readTranscript(mine, language, tracks).then((lines) => ({ lines }), (problem) => ({ problem })),
    ]);
    if (show !== mine) return;
    const late = read.exact || (read.lines?.length ? [] : await captions);
    if (show !== mine) return;
    if (late.length) return exact(late);
    if (read.problem) throw read.problem;
    if (!read.lines.length) throw new Error("YouTube didn't hand over the captions. Reload the page and try again, or load a caption file.");
    window.postMessage({ from: "mimicast", type: "enough", id }, location.origin);
    mine.lines = read.lines;
    mine.language = read.lines.language || Lang.base(language);
    mine.source = "transcript panel";
  }

  // The original-language track: it says when the actors talk, often hints at who, and sometimes names them.
  async function readOriginal(mine, tracks, used) {
    const timeline = mine.lines;
    const heard = tracks.find((t) => t.kind === "asr")?.languageCode;
    const others = tracks.filter((t) => t.languageCode.split("-")[0] !== used.languageCode.split("-")[0]);
    const track = heard ? choose(others, heard) : others.length === 1 ? others[0] : null;
    if (!track) return;
    const reply = await askPage("load", { video: mine.video, track, once: true }, 60000);
    const lines = parse(reply?.text);
    if (!lines.length || timeline !== mine.lines) return;
    mine.original = { language: languageName(track.languageCode), lines };
    mine.trace.stage("original_ready", { count: lines.length });
    if (mine.dubber) mine.dubber.original = lines;
  }

  // ---- the transcript panel, for when the captions come back empty ---------------------------

  const PANEL = "ytd-engagement-panel-section-list-renderer";
  const ROW = "transcript-segment-view-model, ytd-transcript-segment-renderer"; // newer, older
  const isOpen = (panel) => panel?.getAttribute("visibility") === "ENGAGEMENT_PANEL_VISIBILITY_EXPANDED";

  const withBreaks = (node) => [...node.childNodes].map((n) => (n.nodeName === "BR" ? "\n" : n.childNodes.length ? withBreaks(n) : n.textContent)).join("");

  // The rows of one panel: the open one if there are several, so a hidden copy isn't read twice.
  function panelRows() {
    const all = [...document.querySelectorAll(ROW)].filter((row) => !row.parentElement.closest(ROW));
    const panels = [...new Set(all.map((row) => row.closest(PANEL)))];
    const panel = panels.find(isOpen) || panels[0];
    const rows = [];
    for (const row of all) {
      if (row.closest(PANEL) !== panel) continue;
      // The time is the first thing that is only a time. The newer rows spell it out next to it for screen readers.
      const time = [...row.querySelectorAll("*")].map((node) => node.textContent.trim()).find((t) => /^(?:\d+:)?\d{1,2}:\d\d$/.test(t));
      const words = row.querySelector(".ytAttributedStringHost, .segment-text, .yt-core-attributed-string");
      const text = words?.textContent; // leaves out <br>, which can be where the speaker changes
      if (time && text) rows.push({ time, text, rows: words.querySelector("br") ? withBreaks(words) : text });
    }
    return { rows, last: all.at(-1) };
  }
  const written = ({ rows }) => rows.map((row) => `${row.time}|${row.text}`).join("\n");

  // The lines in the panel's data, or off the page. The last video's rows stay up for a moment after a move.
  function transcriptOnHand(mine) {
    const lines = parse(mine.transcript);
    if (lines.length) return { lines };
    const page = panelRows();
    return page.rows.length && written(page) !== mine.leftover ? { page } : null;
  }

  // The panel's data can come a moment after its first rows. It's whole, so there's no need to scroll on then.
  // Long lists can load as they're scrolled. Rows are told apart by time, text and which repeat they are.
  async function scrollRows(mine) {
    const seen = new Map();
    let box = null;
    let top = 0;
    let data = [];
    for (let still = 0, end = Date.now() + 20000; still < 4 && show === mine && Date.now() < end;) {
      const { rows, last } = panelRows();
      const before = seen.size;
      const repeats = new Map();
      for (const row of rows) {
        const key = `${row.time}|${row.text}`;
        repeats.set(key, (repeats.get(key) || 0) + 1);
        const name = `${key}|${repeats.get(key)}`;
        if (!seen.has(name)) seen.set(name, row);
      }
      if (!box) {
        box = last?.parentElement;
        while (box && !(box.clientHeight && box.scrollHeight > box.clientHeight)) box = box.closest(PANEL) === box ? null : box.parentElement;
        top = box?.scrollTop || 0;
      }
      if (box) box.scrollTop = box.scrollHeight; // only the list moves, never the page
      still = seen.size === before ? still + 1 : 0;
      for (let i = 0; i < 5 && !data.length; i++) {
        await pause(50);
        data = parse(mine.transcript);
      }
      if (data.length) break;
    }
    if (box && show === mine) box.scrollTop = top;
    return data.length ? data : fromRows([...seen.values()]);
  }

  // Null when it's fine, otherwise the name of the language it's in, or "" when that's not known.
  async function wrongLanguage(mine, lines, language, tracks) {
    const base = language.split("-")[0];
    const named = transcriptLanguage(mine.transcript);
    const code = named && tracks?.find((t) => t.name === named)?.languageCode;
    if (code) return code.split("-")[0] === base ? null : languageName(code);
    const text = lines.map((l) => l.text).join(" ");
    // Chrome's own detector works on this computer and needs no permission.
    const guess = await Promise.resolve(chrome.i18n?.detectLanguage?.(text.slice(0, 5000))).catch(() => null);
    const top = guess?.isReliable && guess.languages[0]?.language;
    if (top) return top.split("-")[0] === base ? null : languageName(top);
    const latin = (text.match(/\p{Script=Latin}/gu) || []).length / ((text.match(/\p{L}/gu) || []).length || 1);
    return base === "en" === latin > 0.6 ? null : "";
  }

  // Copies the transcript, opening the panel only if its lines aren't there yet, and closing it again after.
  async function readTranscript(mine, language, tracks) {
    let found = transcriptOnHand(mine);
    const were = [...document.querySelectorAll(PANEL)].filter(isOpen);
    // Twice, because the first button can still be the last video's.
    for (let i = 0; i < 2 && !found && show === mine; i++) {
      document.querySelector("ytd-video-description-transcript-section-renderer button")?.click();
      for (let wait = 0; wait < 25 && !found && show === mine; wait++) {
        await pause(100);
        found = transcriptOnHand(mine);
      }
    }
    const lines = !found || show !== mine ? [] : found.lines || await scrollRows(mine);
    if (show !== mine) return [];
    for (const panel of document.querySelectorAll(PANEL)) {
      if (isOpen(panel) && !were.includes(panel)) panel.querySelector("#visibility-button button")?.click();
    }
    // The panel follows YouTube's own language. Don't read Japanese out in an English voice.
    if (lines.length && mine.localTranslation) {
      const named = transcriptLanguage(mine.transcript);
      const code = named && tracks?.find(t => t.name === named)?.languageCode;
      lines.language = Lang.base(code) || await Lang.detect(lines) || (tracks?.length === 1 && Lang.base(tracks[0].languageCode)) || "en";
      return lines;
    }
    const other = lines.length ? await wrongLanguage(mine, lines, language, tracks) : null;
    if (other !== null) {
      const wanted = languageName(language.split("-")[0]);
      throw new Error(`YouTube's transcript ${other ? `is in ${other}, not ${wanted}` : `isn't in ${wanted}`}. Set YouTube's language to ${wanted} and reload, or load a caption file.`);
    }
    return lines;
  }

  // ---- casting -------------------------------------------------------------------------------

  const cues = (lines) => lines.map(({ index, start, end, raw }) => ({ index, start, end, text: raw }));

  // Has the helper work out who says what and in which mood. If it can't, the dub goes on in one voice.
  async function castVoices(mine, again) {
    const { provider } = mine;
    Object.assign(mine, { step: "Reading the script", castProblem: "" });
    await Promise.race([mine.hearing, pause(12000)]);
    if (show !== mine) return;
    mine.trace.stage("cast_request");
    let reply = await askHelper({ type: "cast", body: {
      trace: { session_id: mine.trace.session, cue_id: "cast", generation: 0, revision: 0, attempt: 0 },
      provider, video: mine.video, title: mine.title, channel: mine.channel, again,
      lines: cues(mine.lines), original: cues(mine.original?.lines || []),
      ...(mine.turnEdits && { parts: Object.fromEntries(mine.lines.filter((l) => l.parts).map((l) => [l.index, l.parts])) }),
    } });
    for (const start = Date.now(); reply.ok && reply.data.state === "working" && show === mine;) {
      mine.step = reply.data.step;
      if (Date.now() - start > 240000) reply = { ok: false, error: "It took too long." };
      else {
        await pause(Math.min(1200, 200 + (Date.now() - start) / 5)); // a short cast is noticed quickly
        reply = await askHelper({ type: "castState", video: mine.video, provider });
      }
    }
    mine.step = "";
    if (reply.status === 409) throw new Error(SWITCHED);
    if (reply.ok && reply.data.state === "done") mine.cast = reply.data;
    else mine.castProblem = `One voice for now. Casting failed: ${reply.data?.error || reply.error || "no answer"}`;
    mine.trace.stage(mine.castProblem ? "cast_failed" : "cast_ready");
  }

  // The lines as they'll be performed. Noises have no words to say, so the original keeps them.
  function performed(mine) {
    return mine.lines.map((line) => {
      const [who, mood] = mine.cast?.lines[line.index] || [];
      const keys = mine.turnEdits && mine.cast?.turn_keys?.[line.index];
      const turns = keys && keys.length === line.parts?.length ? line.parts.map((part, i) => {
        const key = keys[i];
        const fixed = mine.cast.turns?.[line.index]?.[key];
        const label = mine.cast.turn_labels?.[line.index]?.[key];
        return { ...part, key, who: fixed ?? label ?? who, fixed: fixed != null };
      }) : null;
      return { ...line, who, mood, turns, text: mood === "sound" ? "" : line.text };
    });
  }

  // Corrections go to the helper one at a time, in the order they were made, so an older answer can't undo a
  // newer choice. Changing your mind while one is on its way replaces it. None start during a cast, which could
  // number the people differently.
  function editCast(change) {
    const mine = show;
    if (!mine.cast || mine.state === "reading") return;
    // Keep part, default and apply-to-all edits in order. They affect each other.
    const key = change.turn || mine.cast.turn_keys?.[change.line] ? Symbol() :
      "line" in change ? `line ${change.line}` : `voice ${change.who}`;
    mine.edits.delete(key);
    mine.edits.set(key, change);
    mine.saving ||= saveEdits(mine).finally(() => { mine.saving = null; });
  }

  async function saveEdits(mine) {
    const { provider } = mine;
    let latest = null;
    while (mine.edits.size) {
      const [key, change] = mine.edits.entries().next().value;
      mine.edits.delete(key);
      const guard = mine.cast.cast_id ? { cast_id: mine.cast.cast_id } : {};
      const reply = await askHelper({ type: "castEdit", body: { provider, video: mine.video, ...guard, ...change } });
      if (reply.status === 409) {
        mine.edits.clear();
        return switched(mine);
      }
      if (reply.ok) latest = reply.data;
      else mine.problem = `That change wasn't saved: ${reply.error}`;
    }
    if (latest) {
      const voices = (cast) => new Map(cast.characters.map((c) => [c.id, c.voice]));
      const [before, after] = [voices(mine.cast), voices(latest)];
      mine.cast = latest;
      mine.dubber?.assign(performed(mine), (unit) => before.get(unit.who) !== after.get(unit.who));
    }
    if (show === mine) drawCast(); // also puts a menu back when its change wasn't saved
  }

  // ---- starting and stopping -----------------------------------------------------------------

  // The helper was set to another provider during the watch. Two sources never mix in one dub.
  function switched(mine) {
    if (mine.state === "on") {
      mine.dubber.stop();
      Object.assign(mine, { dubber: null, state: "idle" });
    }
    if (mine.state !== "reading") mine.problem = SWITCHED; // a new dub asks for itself
    draw();
  }

  // Where the video is, and when that was, to count the lines that go by before the dub is ready.
  function position(mine) {
    const video = element();
    return video && !inAd() ? { media: video.currentTime, at: mine.trace.now(), rate: video.playbackRate } : null;
  }

  // Null when an ad or a jump makes the answer a guess. A pause is fine.
  function linesGoneBy(mine) {
    const [from, to] = [mine.from, position(mine)];
    if (!from || !to || to.media < from.media || to.media - from.media > ((to.at - from.at) / 1000) * Math.max(from.rate, to.rate) + 1) return null;
    return performed(mine).filter((line) => line.text && line.start >= from.media && line.start < to.media).length;
  }

  async function begin(file, again = false) {
    const mine = show;
    if (!mine.video || mine.state === "reading" || mine.state === "on") return;
    // Made inside the click, because browsers only let sound start from one.
    context ||= new AudioContext({ latencyHint: "interactive" });
    context.resume();
    Object.assign(mine, { state: "reading", problem: "", trace: new Trace() });
    mine.trace.stage("click");
    mine.from = position(mine);
    draw();
    try {
      await mine.saving; // corrections belong to the cast they were made on, so they land before it can change
      if (show !== mine) return;
      if (site && site.protectedVideo(element())) throw new Error("This player uses protected or live media.");
      const helper = await askHelper({ type: "status" });
      if (show !== mine) return;
      if (!helper.ok) throw new Error(helper.error);
      mine.trace.stage("helper_ready");
      // The provider is fixed here for the whole watch. A cast belongs to the voices it was made with.
      const { provider, model, local_voice, language_code } = helper.data;
      mine.turnEdits = helper.data.turn_edits === true;
      mine.localTranslation = provider === "local" && !!helper.data.local_languages;
      const choice = `${provider} ${language_code} ${provider === "local" ? local_voice : model} ${mine.turnEdits}`;
      if (choice !== mine.choice) Object.assign(mine, { provider, choice, cast: null, castProblem: "", made: 0, saved: 0 });
      const language = language_code.split("-")[0]; // en-US and en-IN read the same captions
      mine.target = language;
      const preferred = mine.localTranslation ? sourceLanguage.value : "";
      const switchTrack = preferred !== mine.preferred && !mine.file;
      mine.preferred = preferred;
      if (file) {
        mine.file = true;
        mine.original = mine.hearing = null;
        mine.lines = parse(await file.text());
        mine.cast = null;
        mine.source = file.name;
        mine.language = mine.localTranslation ? await Lang.detect(mine.lines) || "en" : language;
        if (!mine.lines.length) throw new Error("That file has no lines I can read. Use .srt, .vtt or YouTube's json3.");
      } else if (switchTrack || !mine.lines.length || (!mine.localTranslation && mine.language && mine.language !== language)) {
        mine.original = mine.hearing = null;
        mine.file = false;
        mine.lines = [];
        mine.source = "";
        mine.language = language;
        mine.cast = null;
        await readCaptions(mine, language_code);
      }
      if (show !== mine) return;
      mine.sourceCode = (mine.file && mine.preferred) || mine.language;
      mine.trace.stage("captions_ready", { count: mine.lines.length });
      draw();
      if (!mine.cast || again) await castVoices(mine, again);
      if (show !== mine) return;
      const video = element();
      if (site && site.protectedVideo(video)) throw new Error("This player uses protected or live media.");
      if (!video) throw new Error("I can't find the player. Reload the page.");
      mine.delivery = delivery.value;
      mine.dubber = new Dubber({
        fastest: Number(fitting.value),
        video, context, lines: performed(mine), original: mine.original?.lines, blocked: inAd,
        keep: performed(mine).filter((line) => line.mood === "sound"),
        under: Number(slider.value) / 100,
        // Mac voices share one engine, so a line that's due gets it to itself. Online ones don't slow each other down.
        ...(provider === "local" && { parallel: 3, alone: 3 }),
        getClip: (line, stamp, signal) => getClip(mine, line, stamp, signal),
        trace: mine.trace,
        onProblem: (problem) => { mine.problem = problem.message; },
      });
      mine.trace.stage("dub_start", { count: linesGoneBy(mine) });
      mine.dubber.start();
      mine.state = "on";
    } catch (problem) {
      Object.assign(mine, { state: "idle", problem: problem.message });
      mine.trace.stage("startup_failed");
    }
    draw();
  }

  async function getClip(mine, line, stamp, signal) {
    const { trace, provider } = mine;
    const asked = trace.now();
    let text = line.text;
    if (mine.localTranslation && mine.sourceCode !== mine.target) {
      try { text = await Lang.translate(mine, line, askHelper); }
      catch (problem) {
        if (show === mine && mine.trace === trace && !signal.aborted) {
          mine.problem = problem.message;
          end();
        }
        throw problem;
      }
      if (signal.aborted || show !== mine || mine.trace !== trace) throw new Error("Dub stopped.");
    }
    const ticket = crypto.randomUUID();
    signal.addEventListener("abort", () => askHelper({ type: "clipCancel", ticket }), { once: true });
    const direction = provider === "local" ? mine.delivery : line.mood;
    const parent = mine.lines[line.parent ?? line.index];
    const hint = direction === "auto" && line.parent == null
      ? (parent?.raw.match(/\[[^\]]{1,50}\]|\([^)]{1,50}\)|【[^】]{1,50}】|（[^）]{1,50}）/g) || []).join(" ").slice(0, 200) : "";
    const room = line.room > 0 && line.room <= 120 ? line.room / (line.pieces?.length || 1) : undefined;
    const reply = await askHelper({ type: "clip", ticket, body: { provider, video: mine.video, line: line.parent ?? line.index, text, who: line.who, mood: direction, ...(provider === "local" && { hint, room, target: mine.target }), trace: stamp } });
    const back = trace.now();
    trace.mark("reply", { ...stamp, round_trip_ms: back - asked, helper_ms: reply?.helper_ms, saved: reply?.saved, status: reply?.status });
    const current = mine.trace === trace && mine.state === "on"; // not a late answer for a dub that has ended
    if (current && reply?.status === 409) switched(mine);
    if (!reply?.ok) throw new Error(reply?.error || "The helper didn't answer.");
    if (current) {
      mine[reply.saved ? "saved" : "made"]++;
      mine.problem = "";
    }
    const bytes = Uint8Array.from(atob(reply.audio), (c) => c.charCodeAt(0));
    const sound = readWav(bytes);
    const decoded = !sound && await context.decodeAudioData(bytes.buffer);
    trace.mark("decoded", { ...stamp, decode_ms: trace.now() - back });
    return { ...(sound || { samples: decoded.getChannelData(0), rate: decoded.sampleRate }), saved: reply.saved };
  }

  function end() {
    show.dubber?.stop();
    show.dubber = null;
    show.picked = null;
    show.state = "idle";
    draw();
  }

  // ---- the panel -----------------------------------------------------------------------------

  const STYLE = `
    :host { all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2100; font: 13px/1.45 system-ui, sans-serif; }
    .box { max-height: calc(100vh - 36px); overflow-y: auto; width: 292px; box-sizing: border-box; padding: 12px 14px; border-radius: 12px; background: #17181c; color: #f3f1ec; box-shadow: 0 6px 24px #0008; }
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
    details { margin-top: 10px; border-top: 1px solid #34363e; padding-top: 8px; }
    summary { cursor: pointer; }
    .cast { max-height: 210px; overflow: auto; margin-top: 6px; }
    .who { display: grid; grid-template-columns: 14px 1fr 98px; align-items: center; gap: 4px; padding: 3px 4px; border-radius: 6px; font-size: 12px; }
    .who.now { background: #34363e; }
    .cast button { font-size: 12px; padding: 3px 4px; border-radius: 6px; background: none; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .cast button:hover, .on button:hover { background: #3d4049; }
    .new { font-style: italic; color: #c9c6be; }
    .on { margin-top: 6px; max-height: 210px; overflow: auto; }
    .on .scope { display: flex; gap: 5px; }
    .on .scope button { flex: 1; color: #c9c6be; }
    .on button { display: block; width: 100%; font-size: 12px; padding: 4px 8px; margin-top: 4px; text-align: left; border-left: 3px solid transparent; }
    .on button[aria-pressed=true] { border-left-color: #f0b429; }
    .on span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .on span + span { color: #c9c6be; }
    .on .part { padding-left: 8px; }
    .shared { font-size: 12px; margin-top: 4px; }
    .who span:first-child { color: #f0b429; }
    .who span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    select { font: inherit; width: 100%; padding: 3px; border-radius: 6px; border: 0; background: #2b2d34; color: inherit; }
    [hidden] { display: none !important; }`;

  const host = document.createElement("div");
  const shade = host.attachShadow({ mode: "closed" });
  const make = (tag, parent, props = {}) => parent.appendChild(Object.assign(document.createElement(tag), props));
  make("style", shade, { textContent: STYLE });
  const box = make("div", shade, { className: "box" });
  const top = make("div", box, { className: "top" });
  make("b", top, { textContent: "Mimicast" });
  const toggle = make("button", top, { className: "main", type: "button" });
  const voices = make("p", box);
  const captions = make("p", box);
  const progress = make("p", box);
  const timing = make("p", box);
  const problem = make("p", box, { className: "problem" });
  problem.setAttribute("role", "status");
  const cast = make("details", box);
  const castTitle = make("summary", cast);
  const nowOn = make("div", cast, { className: "on" });
  const castList = make("div", cast, { className: "cast" });
  const castHint = make("p", cast, { textContent: `Wrong speaker? Click who says it, or press ${/Mac/.test(navigator.platform) ? "Option" : "Alt"} and a number. Click a line first to hold on to it.` });
  const recastNote = make("p", cast, { id: "recast-note", hidden: true });
  const castAgain = make("button", cast, { type: "button", textContent: "Cast again" });
  castAgain.setAttribute("aria-describedby", recastNote.id);
  castAgain.style.marginTop = "8px";
  castAgain.addEventListener("click", () => { end(); begin(null, true); });
  castHint.style.fontSize = "12px";
  const mix = make("label", box, { className: "mix", textContent: "Original under the dub" });
  const slider = make("input", mix, { type: "range", min: 0, max: 60, step: 5 });
  // Sites cannot set or persist the viewer's mix and delivery preferences.
  const preferences = site ? null : localStorage;
  slider.value = preferences?.getItem("mimicast-under") || 0;
  const more = make("div", box, { className: "more" });
  const pick = make("label", more, { textContent: "Caption file" });
  const file = make("input", pick, { type: "file", accept: ".srt,.vtt,.json,.json3,.xml,.ttml" });
  const copy = make("button", more, { type: "button", textContent: "Copy report" });
  const timings = make("button", more, { type: "button", textContent: "Copy timings", title: "Numbers only: no dialogue, names or video" });

  const settings = make("details", box);
  make("summary", settings, { textContent: "Delivery and timing" });
  const selectSetting = (title, key, values) => {
    const row = make("label", settings, { className: "mix", textContent: title });
    const menu = make("select", row, { id: key });
    for (const [value, textContent] of values) make("option", menu, { value, textContent });
    menu.value = values.find(([v]) => v === preferences?.getItem(key))?.[0] || values[0][0];
    menu.addEventListener("change", () => {
      if (key !== "mimicast-source") preferences?.setItem(key, menu.value);
      if (show.state === "on") { end(); begin(); }
    });
    return menu;
  };
  const sourceLanguage = selectSetting("Caption language", "mimicast-source",
    [["", "Detect automatically"], ["en", "English"], ["hi", "Hindi"], ["ja", "Japanese"], ["ko", "Korean"]]);
  const delivery = selectSetting("Local delivery", "mimicast-delivery",
    [["auto", "Follow captions"], ["neutral", "Plain"], ["whisper", "Soft"], ["excited", "Energetic"]]);
  const fitting = selectSetting("Maximum compression", "mimicast-fit",
    [["1.25", "1.25×"], ["1", "Natural"], ["1.5", "1.5×"]]);
  make("p", settings, { textContent: "Faster speech can save line endings. Changing a setting restarts the dub." });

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
    preferences?.setItem("mimicast-under", slider.value);
    if (show.dubber) show.dubber.set.under = Number(slider.value) / 100;
  });
  // Option or Alt with a number says who is really speaking. Plain numbers belong to YouTube.
  window.addEventListener("keydown", (event) => {
    const digit = event.altKey && !event.ctrlKey && !event.metaKey && event.code.match(/^Digit([1-9])$/)?.[1];
    const person = digit && show.dubber && show.cast?.characters[digit - 1];
    if (!person || !target()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    giveLine(person.id);
  }, { capture: true, signal: lifetime.signal });

  // ---- which line a correction is for ----

  const HELD = 20; // seconds of video a line stays held after it ends

  // The line the viewer clicked, while it's still near, or null.
  function held() {
    const line = show.picked !== null && show.dubber?.lines.find((l) => l.index === show.picked.index);
    const now = element()?.currentTime;
    if (line && now > line.start - 2 && now < Math.max(line.end, line.start + 2) + HELD) return line;
    show.picked = null;
    return null;
  }
  function target() {
    const line = held();
    if (!line) return show.dubber?.current() || null;
    const turn = line.turns?.find((p) => p.key === show.picked.key);
    return turn ? { ...line, who: turn.who, turn } : { ...line, all: show.picked.all };
  }

  // `line` is what was on when the mouse went down, because the next one can begin before it comes up.
  function giveLine(who, line = target()) {
    if (!line || !show.dubber) return;
    show.picked = null;
    if (line.turn) editCast({ turn: { line: line.index, key: line.turn.key }, who });
    else if (line.all) editCast({ turn: { line: line.index, all: true }, who });
    else if (line.turns || show.dubber.lines.find((l) => l.index === line.index)?.who !== who || show.edits.has(`line ${line.index}`) || show.saving) editCast({ line: line.index, who });
    drawNow();
  }
  let grabbed = null;
  castList.addEventListener("pointerdown", () => { grabbed = { on: show.dubber, line: target() }; });

  copy.addEventListener("click", async () => {
    await navigator.clipboard.writeText(reportText()).catch(() => {});
    copy.textContent = "Copied";
    setTimeout(() => { copy.textContent = "Copy report"; }, 1500);
  });

  timings.addEventListener("click", async () => {
    const done = await navigator.clipboard.writeText(JSON.stringify(show.trace, null, 1)).then(() => true, () => false);
    timings.textContent = done ? "Copied" : "Couldn't copy";
    setTimeout(() => { timings.textContent = "Copy timings"; }, 1500);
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
    sourceLanguage.disabled = toggle.disabled || show.provider === "sarvam";
    delivery.disabled = toggle.disabled || show.provider === "sarvam";
    fitting.disabled = toggle.disabled;
    if (show.state === "reading" && show.step) toggle.textContent = "Casting...";
    write(voices, show.state !== "idle" && show.provider ? `Voices: ${PROVIDERS[show.provider]}` : "");
    const count = show.lines.length;
    const shared = show.lines.filter((line) => line.parts).length;
    const route = show.localTranslation && show.sourceCode ? " · " + languageName(show.sourceCode) + " → " + languageName(show.target) : "";
    write(captions, count
      ? `${count} lines read (${show.source}${route})${shared ? `, ${shared} with more than one speaker` : ""}${show.original ? `, plus ${show.original.lines.length} in ${show.original.language}` : ""}`
      : show.state === "reading" ? "Getting the captions. An ad has to finish first." : "");
    const now = show.dubber?.report();
    write(progress, now ? `${now.readyAhead} ready ahead. ${show.made} voiced, ${show.saved} from saved clips` : "");
    write(timing, now?.spoken || now?.missed
      ? `${now.onTime} of ${now.spoken} on time, worst ${now.worst} ms${now.cut ? `, ${now.cut} cut to fit` : ""}${now.missed ? `, ${now.missed} not ready` : ""}` : "");
    write(problem, show.problem || show.castProblem);
    if (show.step) write(progress, `${show.step}. ${show.provider === "sarvam" ? "This takes a minute or so the first time, and the" : "The"} original plays until then.`);
    drawNow();
    copy.hidden = !now;
    timings.hidden = !show.trace;
  }

  const label = (voice) => voice.name || voice.id.replace("_en_", ", ");

  // Local voices may not say a sex, and a saved voice may have been uninstalled since.
  function listVoices(menu, voices, chosen) {
    const option = (parent, v) => make("option", parent, { value: v.id, textContent: label(v) });
    if (chosen && !voices.some((v) => v.id === chosen)) make("option", menu, { value: chosen, textContent: `${label({ id: chosen })} (not installed)`, disabled: true });
    for (const v of voices) if (v.sex !== "F" && v.sex !== "M") option(menu, v);
    for (const [sex, title] of [["F", "Female"], ["M", "Male"]]) {
      const some = voices.filter((v) => v.sex === sex);
      if (some.length) { const group = make("optgroup", menu, { label: title }); for (const v of some) option(group, v); }
    }
    menu.value = chosen || "";
  }

  // On Local, "0" is the helper's place for lines whose captions don't say who speaks.
  const unassigned = (id) => show.provider === "local" && id === "0";
  function nameOf(id) {
    if (unassigned(id)) return "No speaker yet";
    return show.cast.characters.find((c) => c.id === id)?.name || "?";
  }

  // Redrawing replaces the buttons, so the keyboard goes back to the one it was on.
  function redraw(parent, work) {
    const at = shade.activeElement;
    const spot = at && parent.contains(at) && at.dataset.spot;
    work();
    if (spot) [...parent.querySelectorAll("[data-spot]")].find((node) => node.dataset.spot === spot)?.focus({ preventScroll: true });
  }

  function drawCast() {
    drawn = show.cast || show.castProblem || show;
    cast.hidden = !show.cast && !show.castProblem;
    write(recastNote, show.provider === "sarvam"
      ? "Casting again with Sarvam can reassign corrected lines and use credit." : "");
    redraw(castList, () => {
      castList.replaceChildren();
      for (const [i, person] of (show.cast?.characters || []).entries()) {
        const row = make("div", castList, { className: "who" });
        row.dataset.who = person.id;
        make("span", row, { textContent: i < 9 ? i + 1 : "" });
        const name = nameOf(person.id);
        const says = make("button", row, { type: "button", textContent: `${name} (${person.lines || "new"})`, title: `${name}, ${person.lines} lines. Click to give them the line above.` });
        if (unassigned(person.id) || !person.lines) says.className = "new";
        says.dataset.spot = `says ${person.id}`;
        says.addEventListener("click", (event) => { giveLine(person.id, event.detail && grabbed?.on === show.dubber ? grabbed.line : undefined); grabbed = null; }); // no detail: it was the keyboard
        const voice = make("select", row, { title: unassigned(person.id) ? "Voice for lines without a speaker" : `${name}'s voice` });
        voice.dataset.spot = `voice ${person.id}`;
        listVoices(voice, show.cast.voices, person.voice);
        voice.addEventListener("change", () => editCast({ who: person.id, voice: voice.value }));
      }
    });
    shown = null;
    drawNow();
  }

  function castSummary() {
    if (!show.cast) return "Cast";
    const people = show.cast.characters.filter((c) => c.lines);
    const loose = people.find((c) => unassigned(c.id))?.lines;
    return loose ? `Cast: ${people.length - 1} known, ${loose} lines without a speaker` : `Cast: ${people.length} voices`;
  }

  function drawTurns(line, holding, chosen) {
    const selected = chosen?.index === line.index;
    function pick(parent, scope, text, key, all = false) {
      const active = selected && chosen.turn?.key === key && !!chosen.all === all;
      const button = make("button", parent, { type: "button" });
      button.dataset.spot = `${line.index} ${scope}`;
      button.setAttribute("aria-pressed", String(active));
      make("span", button, { textContent: (holding && active ? "Held: " : "") + text });
      button.addEventListener("click", () => {
        show.picked = holding && active ? null : { index: line.index, key, all };
        drawNow();
      });
      return button;
    }
    for (const [i, part] of line.turns.entries()) {
      const button = pick(nowOn, i, `${i + 1}. ${nameOf(part.who)}${part.fixed ? " (edited)" : ""}`, part.key);
      button.dataset.turn = i;
      make("span", button, { textContent: part.text, title: part.text });
    }
    const scope = make("div", nowOn, { className: "scope" });
    pick(scope, "default", `Default: ${nameOf(line.who)}`).dataset.default = "";
    pick(scope, "all", "Apply to all", undefined, true).dataset.all = "";
    if (selected) make("p", nowOn, { className: "shared", textContent: chosen.all
      ? "Choose a speaker to replace every part, including individual edits."
      : chosen.turn ? "Choose a speaker for this part only."
        : "Pick a part first, or choose a default speaker for all unedited parts." });
  }

  // The lines on now, one button each. Runs often, so it only touches the page when something changed.
  let drawn = null;
  let shown = null;
  function drawNow() {
    if (drawn !== (show.cast || show.castProblem || show)) return drawCast();
    const chosen = show.cast && target();
    const hold = chosen && held();
    const lines = show.cast ? show.dubber?.speaking() || [] : [];
    if (hold && !lines.some((l) => l.index === hold.index)) lines.unshift(hold);
    const key = JSON.stringify([lines.map((l) => [l.index, l.who, l.mood]), chosen?.index, show.picked, !!show.dubber]);
    if (key === shown) return;
    shown = key;
    for (const row of castList.children) {
      row.className = lines.some((l) => l.turns ? l.turns.some((p) => p.who === row.dataset.who) : l.who === row.dataset.who) ? "who now" : "who";
      row.querySelector("button").setAttribute("aria-pressed", String(chosen?.who === row.dataset.who));
    }
    redraw(nowOn, () => {
      nowOn.replaceChildren();
      for (const line of lines) {
        const holding = hold?.index === line.index;
        if (line.turns) {
          drawTurns(line, holding, chosen);
          continue;
        }
        const button = make("button", nowOn, { type: "button", title: holding ? "Click to let go of this line" : "Click to hold on to this line" });
        button.dataset.spot = button.dataset.line = line.index;
        button.setAttribute("aria-pressed", String(line.index === chosen?.index));
        make("span", button, { textContent: `${holding ? "Held: " : ""}${nameOf(line.who)}${line.parts ? ", whole caption" : ""}` });
        if (!line.parts) make("span", button, { textContent: line.text });
        for (const { name, text } of line.parts || []) make("span", button, { className: "part", textContent: `${name || "–"}${name ? ":" : ""} ${text}` });
        button.addEventListener("click", () => { show.picked = holding ? null : { index: line.index }; drawNow(); });
      }
      if (lines.some((l) => l.parts && !l.turns && l.index === chosen?.index)) {
        make("p", nowOn, { className: "shared", textContent: "This caption marks more than one speaker. They share one voice for now, so your choice changes all of it." });
      }
      if (!lines.length && show.dubber && show.cast) make("p", nowOn, { textContent: "No line right now." });
    });
    const names = [...new Set(lines.flatMap((l) => (l.turns || [l]).map((p) => nameOf(p.who))))].join(" + ");
    castTitle.textContent = !lines.length ? castSummary() : `Now: ${names}${show.provider === "sarvam" ? `, ${chosen.mood}` : ""}`;
  }

  function reportText() {
    const now = show.dubber?.report();
    if (!now) return "";
    const { letters } = show.trace.summary();
    return [
      `Mimicast report for ${show.video}`,
      `Captions: ${show.lines.length} lines (${show.source})${show.original ? `, ${show.original.lines.length} in ${show.original.language}` : ""}`,
      `Spoken: ${now.spoken}. Within 200 ms: ${now.onTime}. Worst: ${now.worst} ms. Cut to fit: ${now.cut}. Not ready: ${now.missed}.`,
      `Voices: ${PROVIDERS[show.provider]}`,
      `Clips: ${show.made} voiced, ${show.saved} saved. ${letters.voiced} characters voiced, ${letters.never_played} of them not played.`,
      `Browser: ${navigator.userAgent}`,
      `Cast: ${show.cast ? show.cast.characters.map((c) => `${c.name} = ${c.voice} (${c.lines})`).join("; ") : show.castProblem || "none"}`,
      "", "line\tcaption at\tlate by\tnote\twho\tmood\ttext",
      ...now.detail.map((d) => ({ ...d, who: show.cast?.characters.find((c) => c.id === d.who)?.name })).map((d) => `${d.line}\t${d.at.toFixed(2)}s\t${d.ms === null ? "-" : `${d.ms} ms`}\t${d.note}\t${d.who || ""}\t${d.mood || ""}\t${d.text}`),
    ].join("\n");
  }

  // ---- the loop ------------------------------------------------------------------------------

  // YouTube changes videos without reloading the page.
  function followPage() {
    const before = media;
    media = scan?.();
    const video = site ? media.id : videoOnPage();
    if (site && site.protectedVideo(media.video) && show.state !== "idle") {
      show.dubber?.stop();
      show = fresh(video);
      show.problem = "This player uses protected or live media.";
      draw();
      return;
    }
    if (video === show.video && before?.video === media?.video && before?.signature === media?.signature) return;
    show.dubber?.stop();
    const leftover = !site && show.video ? written(panelRows()) : show.leftover;
    show = fresh(video);
    sourceLanguage.value = "";
    show.leftover = leftover;
    draw();
  }

  function receive(message) {
    if (site && message.type === "detachSite" && scope.pattern === message.pattern) {
      show.dubber?.stop();
      show = fresh("");
      clearInterval(poll);
      clearInterval(refresh);
      lifetime.abort();
      chrome.runtime.onMessage.removeListener(receive);
      host.remove();
      context?.close?.();
      site.attached = false;
      return;
    }
    if (message.type !== "settingsChanged" || show.state === "idle") return;
    if (show.state === "reading") show = fresh(show.video);
    else end();
    show.problem = SWITCHED;
    draw();
  }
  chrome.runtime.onMessage?.addListener(receive);

  document.documentElement.appendChild(host);
  if (!site) document.addEventListener("yt-navigate-finish", followPage);
  followPage();
  draw();
  const poll = setInterval(() => { followPage(); show.dubber?.tick(); drawNow(); }, 50);
  const refresh = setInterval(draw, 500);
})();
