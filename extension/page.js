// Runs inside YouTube's page, before YouTube's own scripts.
//
// Asking YouTube for a caption track directly returns an empty reply, so this never does. It keeps a
// copy of the reply YouTube's own player gets, and can ask the player to switch tracks to trigger one.
// It can't use any chrome.* feature, so it hands the text to content.js with postMessage.
(function () {
  "use strict";
  if (window.__mimicast) return;
  window.__mimicast = true;

  const kept = new Map(); // "video|language|kind" -> the reply, exactly as it came
  const blanks = new Map(); // "video|language|kind" -> how many replies came back with nothing in them
  const asking = new Map(); // "video|language|kind" -> requests YouTube is still waiting on
  const CAPTIONS = /\/api\/timedtext\b/;
  const TRANSCRIPT = /\/youtubei\/v1\/(get_transcript|get_panel)\b/;

  const tell = (message) => window.postMessage({ from: "mimicast-page", ...message }, location.origin);
  const currentVideo = () => new URLSearchParams(location.search).get("v") || "";

  // Notes a caption request, and returns what to call when it's over, whatever came of it.
  function begun(address) {
    const url = new URL(address, location.href);
    if (!CAPTIONS.test(url.pathname) || url.searchParams.get("tlang")) return () => {};
    const name = ["v", "lang", "kind"].map((key) => url.searchParams.get(key) || "").join("|");
    const add = (n) => asking.set(name, (asking.get(name) || 0) + n);
    add(1);
    return () => add(-1);
  }

  // `asked` is the video on the page when the request went out. The answer can come after a move to another one.
  function keep(address, text, asked) {
    const url = new URL(address, location.href);
    if (TRANSCRIPT.test(url.pathname)) {
      if (!text.includes("transcriptSegment")) return;
      // Right after a move the old video's button is still there. Its rows name the video they belong to.
      const named = text.match(/"videoId":\s*"([^"]+)"/)?.[1];
      tell({ type: "transcript", video: named || asked, text });
      return;
    }
    const get = (name) => url.searchParams.get(name) || "";
    if (get("tlang")) return; // machine-translated by YouTube, not the real track
    const track = { video: get("v"), languageCode: get("lang"), kind: get("kind") };
    const name = `${track.video}|${track.languageCode}|${track.kind}`;
    if (!text) return blanks.set(name, (blanks.get(name) || 0) + 1);
    kept.set(name, { ...track, text });
    tell({ type: "captions", ...track, text });
  }

  const wanted = (address) => CAPTIONS.test(address) || TRANSCRIPT.test(address);

  const realFetch = window.fetch;
  window.fetch = function (input) {
    const reply = realFetch.apply(this, arguments);
    try {
      const address = typeof input === "string" ? input : input?.url || String(input);
      const video = currentVideo();
      if (wanted(address)) reply.then((r) => r.clone().text()).then((text) => keep(address, text, video)).catch(() => {}).finally(begun(address));
    } catch { /* never get in YouTube's way */ }
    return reply;
  };

  const realOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, address) {
    try {
      if (wanted(String(address))) {
        const video = currentVideo();
        this.addEventListener("loadstart", () => { this.addEventListener("loadend", begun(String(address)), { once: true }); }, { once: true });
        this.addEventListener("load", () => {
          try {
            const type = this.responseType;
            const text = !type || type === "text" ? this.responseText
              : type === "json" ? JSON.stringify(this.response)
              : type === "arraybuffer" ? new TextDecoder().decode(this.response) : "";
            keep(String(address), text, video);
          } catch { /* never get in YouTube's way */ }
        });
      }
    } catch { /* never get in YouTube's way */ }
    return realOpen.apply(this, arguments);
  };

  const player = () => document.getElementById("movie_player");
  const attempt = (work) => { try { return work(); } catch { return undefined; } };
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));

  function tracks(video) {
    const reply = attempt(() => player().getPlayerResponse());
    if (!reply || reply.videoDetails?.videoId !== video) return null;
    const list = reply.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    return list.map((t) => ({
      languageCode: t.languageCode, kind: t.kind || "",
      name: t.name?.simpleText || t.name?.runs?.map((r) => r.text).join("") || t.languageCode,
    }));
  }

  // Gets one track by having the player load it, then puts the viewer's caption setting back.
  // An empty reply is an answer too, so the next try starts right after it. YouTube can send nothing but
  // empty ones, so content.js hears about the second, or about one and then silence, and can look elsewhere
  // while the slower tries go on here.
  const ENOUGH = 2;
  let turn = Promise.resolve();
  let unneeded = null; // the load that content.js no longer needs
  async function load(id, video, track, once) {
    const name = `${video}|${track.languageCode}|${track.kind}`;
    const has = () => kept.get(name);
    const empty = () => blanks.get(name) || 0;
    const over = () => currentVideo() !== video || unneeded === id;
    const set = (value) => attempt(() => player().setOption("captions", "track", value));
    if (has()) return has();

    const before = attempt(() => player().getOption("captions", "track"));
    const target = { languageCode: track.languageCode, ...(track.kind && { kind: track.kind }) };
    const other = (tracks(video) || []).find((t) => t.languageCode !== track.languageCode);
    const tries = [
      () => { attempt(() => player().loadModule("captions")); set(target); },
      () => { set({}); set(target); },
      () => { set(other ? { languageCode: other.languageCode, ...(other.kind && { kind: other.kind }) } : {}); },
      () => { set(target); },
      () => { attempt(() => player().unloadModule("captions")); attempt(() => player().loadModule("captions")); },
      () => { set(target); },
    ];
    if (empty()) tries.shift(); // choosing a track that's already showing asks for nothing; the second try always asks
    let told = false;
    let silent = false; // whether a try got no answer at all
    const say = () => { if (!told && !once) { told = true; tell({ type: "blank", id }); } };
    for (const step of tries) {
      while (player()?.classList.contains("ad-showing") && !over()) await pause(500);
      if (currentVideo() !== video) return null;
      if (over()) break;
      const had = empty();
      step();
      // A slow reply is worth waiting for: asking again would throw it away and start over.
      for (let i = 0; (i < 30 || (i < 60 && asking.get(name) > 0)) && !has() && !over() && (told || empty() === had); i++) {
        await pause(50);
        if (i === 28 && empty()) say(); // still waiting here, but no longer holding anyone up
      }
      if (has()) break;
      if (empty() === had) silent = true;
      if (empty() >= ENOUGH || (empty() && silent)) {
        if (once) break;
        say();
      }
    }
    set(before?.languageCode ? before : {});
    return has() || null;
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== window || message?.from !== "mimicast") return;
    if (message.type === "tracks") {
      const details = attempt(() => player().getPlayerResponse().videoDetails) || {};
      const list = tracks(message.video);
      tell({ type: "answer", id: message.id, value: list && { tracks: list, title: details.title || "", channel: details.author || "" } });
    } else if (message.type === "load") {
      turn = turn.then(() => load(message.id, message.video, message.track, message.once)).catch(() => null)
        .then((value) => tell({ type: "answer", id: message.id, value }));
    } else if (message.type === "enough") {
      unneeded = message.id;
    }
  });
})();
