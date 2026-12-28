// Turns whatever caption format arrives into one list of lines:
//   { index, start, end, raw, text }   times in seconds, text = what gets spoken ("" = nothing to say)
// Handles YouTube's json3, its XML formats, WebVTT, SRT and the transcript panel's own data.
(function (root) {
  "use strict";

  const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

  function decode(text) {
    return text.replace(/&(#x?[0-9a-f]+|\w+);/gi, (whole, name) => {
      if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
  }

  const tidy = (text) => text.replace(/[\u200b-\u200f\u2060\ufeff]/g, "").replace(/\s+/g, " ").trim();

  // What a voice should say: no tags, no [door slams], no speaker labels, no music notes.
  function spoken(raw) {
    let text = decode(raw).replace(/<[^>]*>/g, "").replace(/\{\\[^}]*\}/g, "");
    if (/^\s*[♪♫#].*[♪♫#]?\s*$/u.test(text) && /[♪♫]/u.test(text)) return "";
    text = text.replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）|【[^】]*】/g, " ").replace(/[♪♫]/gu, " ");
    text = tidy(text)
      .replace(/^(?:(?:>>|[-–—])\s*)?(?:music|applause|laughter|sighs|laughs|gasps|screams|panting|gasping|sighing|laughing|screaming|sobbing|coughing)\s*[:：]\s*/i, "")
      .replace(/^(?:>>\s*)?[A-Z][A-Z0-9 .'-]{1,24}:\s+/, "")
      .replace(/(^|[.!?…]\s)[-–—]\s*/g, "$1")
      .replace(/^>>\s*/, "")
      .replace(/\s*[–—]\s*/g, ", ");
    return /[\p{L}\p{N}]/u.test(text) ? tidy(text) : "";
  }

  function finish(cues) {
    const lines = cues
      .filter((c) => Number.isFinite(c.start) && tidy(c.raw))
      .sort((a, b) => a.start - b.start)
      .map((c, index) => ({ index, start: c.start, end: c.end, raw: tidy(c.raw), text: spoken(c.raw) }));
    let next; // the first line that starts later, not one that shares this start
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (lines[i + 1]?.start > line.start) next = lines[i + 1];
      if (!(line.end > line.start)) line.end = next ? Math.max(next.start, line.start + 0.5) : line.start + 4;
    }
    return lines;
  }

  function fromJson3(data) {
    return finish((data.events || [])
      .filter((e) => e.segs && !e.aAppend)
      .map((e) => ({
        start: (e.tStartMs || 0) / 1000,
        end: ((e.tStartMs || 0) + (e.dDurationMs || 0)) / 1000,
        raw: e.segs.map((s) => s.utf8 || "").join(""),
      })));
  }

  const seconds = (time) => String(time).split(":").reduce((total, part) => total * 60 + parseFloat(part), 0);

  // The transcript panel's reply: the rows sit at different depths in different layouts, so look for them.
  // The newer rows only have the time as shown, like "1:02".
  function fromTranscript(data) {
    const cues = [];
    const words = (s) => s?.simpleText ?? s?.content ?? (s?.runs || []).map((r) => r.text).join("");
    (function walk(node) {
      if (!node || typeof node !== "object") return;
      const row = node.transcriptSegmentRenderer;
      const shown = node.transcriptSegmentViewModel;
      if (row) cues.push({ start: row.startMs / 1000, end: row.endMs / 1000, raw: words(row.snippet) });
      else if (shown) cues.push({ start: seconds(shown.timestamp), end: NaN, raw: words(shown) });
      else Object.values(node).forEach(walk);
    })(data);
    return finish(cues);
  }

  // The language picked in the panel's own menu, as YouTube names it. The newer panel doesn't say, so "".
  function transcriptLanguage(text) {
    let name = "";
    try {
      JSON.parse(text, (key, value) => {
        if (key === "subMenuItems" && Array.isArray(value)) name ||= value.find((item) => item?.selected)?.title || "";
        return value;
      });
    } catch { /* not readable, so nothing to say */ }
    return name;
  }

  function fromXml(text) {
    const cues = [];
    const attribute = (attrs, name) => {
      const found = attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
      return found ? parseFloat(found[1]) : NaN;
    };
    // <p t="ms" d="ms"> is the newer form; <text start="s" dur="s"> the older one.
    for (const [, attrs, body] of text.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)) {
      const start = attribute(attrs, "t") / 1000;
      if (!/(?:^|\s)a="1"/.test(attrs)) cues.push({ start, end: start + (attribute(attrs, "d") || 0) / 1000, raw: body.replace(/<[^>]*>/g, "") });
    }
    if (!cues.length) {
      for (const [, attrs, body] of text.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) {
        const start = attribute(attrs, "start");
        cues.push({ start, end: start + (attribute(attrs, "dur") || 0), raw: decode(body) });
      }
    }
    return finish(cues);
  }

  function fromTimedText(text) {
    const clock = (s) => seconds(s.trim().replace(",", "."));
    const cues = [];
    for (const block of text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n").split(/\n[ \t]*\n+/)) {
      const rows = block.split("\n");
      const at = rows.findIndex((row) => row.includes("-->"));
      if (at < 0) continue;
      const [from, to] = rows[at].split("-->");
      cues.push({ start: clock(from), end: clock(to.trim().split(/\s/)[0]), raw: rows.slice(at + 1).join("\n") });
    }
    return finish(cues);
  }

  // Returns [] for anything empty or unreadable, never throws.
  function parse(text) {
    const body = (text || "").trim();
    if (!body) return [];
    try {
      if (body[0] === "{" || body.startsWith(")]}'")) {
        const data = JSON.parse(body.replace(/^\)\]\}'/, ""));
        return data.events ? fromJson3(data) : fromTranscript(data);
      }
      if (body[0] === "<") return fromXml(body);
      return fromTimedText(body);
    } catch {
      return [];
    }
  }

  // Rows read off the page itself: [{ time: "1:02", text }]. Only accurate to the second.
  function fromRows(rows) {
    return finish(rows.map(({ time, text }) => ({
      start: seconds(time), end: NaN, raw: text,
    })));
  }

  // The best track for a language: made by a person first, then automatic. Exact region first.
  function choose(tracks, language) {
    const base = language.toLowerCase().split("-")[0];
    const score = (t) => {
      const code = t.languageCode.toLowerCase();
      if (code.split("-")[0] !== base) return -1;
      return (t.kind === "asr" ? 0 : 2) + (code === language.toLowerCase() || code === base ? 1 : 0);
    };
    return tracks.filter((t) => score(t) >= 0).sort((a, b) => score(b) - score(a))[0] || null;
  }

  const api = { parse, fromRows, transcriptLanguage, choose, spoken };
  if (typeof module !== "undefined") module.exports = api;
  else root.MimicastCaptions = api;
})(globalThis);
