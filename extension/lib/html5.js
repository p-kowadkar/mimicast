// Shared scheduler, independent discovery. No requests to a site's media or caption endpoints.
(function (root) {
  "use strict";
  if (root.MimicastSite) return;

  const advertising = v => !!v?.closest(".ad-showing,.vjs-ad-playing,[data-ad-playing=true],[data-ad=true]");
  const protectedVideo = v => !!v?.mediaKeys || !!v?.srcObject;
  function* candidates(doc, depth = 0) {
    yield* doc.querySelectorAll("video");
    if (depth >= 4) return;
    for (const frame of doc.querySelectorAll("iframe")) {
      if (frame.contentDocument && !frame.hidden) yield* candidates(frame.contentDocument, depth + 1);
    }
  }

  function mainVideo(doc) {
    let best = null;
    let score = -1;
    for (const v of candidates(doc)) {
      if (v.hidden || v.closest("[hidden]")) continue;
      const size = v.clientWidth * v.clientHeight;
      const rank = (v.paused ? 0 : 2 ** 40) + (v.textTracks?.length ? 1 : 0) + size;
      if (rank > score) { best = v; score = rank; }
    }
    return best;
  }

  // Keep signed queries, page titles and source URLs out of casts, logs and helper calls.
  function identity(page, src, duration) {
    const url = new URL(page);
    const media = new URL(src || page, page);
    const path = ["http:", "https:"].includes(media.protocol) ? media.origin + media.pathname : media.protocol;
    const label = [url.origin, url.pathname, path, Number.isFinite(duration) ? Math.round(duration) : ""].join("\n");
    let hash = 14695981039346656037n;
    for (const c of label) hash = BigInt.asUintN(64, (hash ^ BigInt(c.codePointAt(0))) * 1099511628211n);
    return "html5-v1-" + hash.toString(16);
  }

  function monitor(doc, page) {
    let current, last = -Infinity, signature, id = "";
    return () => {
      const now = performance.now();
      if (now - last > 300 || (current && !current.isConnected)) {
        current = mainVideo(doc);
        last = now;
      }
      const video = current;
      if (!video) { signature = null; return { id: "", video }; }
      const src = video.currentSrc || video.src || "";
      const href = video.ownerDocument?.location?.href || page.href;
      const key = [href, src, Number.isFinite(video.duration) ? Math.round(video.duration) : ""].join("\n");
      if (key !== signature) {
        signature = key;
        try { id = identity(href, src, video.duration); } catch { id = ""; }
      }
      return { id, video, signature };
    };
  }

  async function captions(video, target, local, alive, preferred) {
    const { base, track, detect } = root.MimicastLanguages;
    const { choose, fromNative } = root.MimicastCaptions;
    if (protectedVideo(video)) throw new Error("This player uses protected or live media.");
    if (advertising(video)) throw new Error("Wait for the ad to finish, then press Dub this.");
    const tracks = Array.from(video.textTracks || [])
      .filter(t => ["subtitles", "captions"].includes(t.kind))
      .map(t => ({ track: t, languageCode: t.language || "" }));
    const selected = track(tracks, preferred || target, local && !preferred, choose) || tracks.find(t => !t.languageCode);
    if (!selected) throw new Error("No readable caption track for this language. Try Local or load a caption file.");
    const t = selected.track;
    const disabled = t.mode === "disabled";
    try {
      if (disabled) t.mode = "hidden";
      for (let i = 0; i < 50 && !t.cues?.length && alive(); i++) await new Promise(resolve => setTimeout(resolve, 100));
      if (!alive()) throw new Error("The video changed.");
      const lines = fromNative(Array.from(t.cues || []));
      if (!lines.length) throw new Error("This player does not expose readable captions. Load a caption file.");
      const language = base(t.language) || preferred || await detect(lines) || "en";
      if (!local && language !== base(target)) throw new Error("Use Local to translate these captions.");
      return { lines, language, source: "video captions", title: "HTML5 video", channel: "" };
    } finally {
      if (disabled && t.mode === "hidden") t.mode = "disabled";
    }
  }

  const site = { monitor, mainVideo, identity, captions, advertising, protectedVideo };
  if (typeof module !== "undefined") module.exports = site;
  else root.MimicastSite = site;
})(globalThis);
