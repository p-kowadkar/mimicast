// Turns whatever caption format arrives into one list of lines:
//   { index, start, end, raw, text, parts }   times in seconds, text = what gets spoken ("" = nothing to say)
// `parts` is only there when the caption itself marks more than one speaker: [{ name, text, start }], in order.
// `name` can be "", and `start` is only there when the captions time that part. `raw` never changes with any of
// this: saved casts are recognised by it.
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

  const SOUNDS = "music|applause|laughter|sighs|laughs|gasps|screams|panting|gasping|sighing|laughing|screaming|sobbing|coughing";
  const SOUND_LABEL = new RegExp(`^(?:(?:>>|[-–—])\\s*)?(?:${SOUNDS})\\s*[:：]\\s*`, "i");

  // What a voice should say: no tags, no [door slams], no speaker labels, no music notes.
  function spoken(raw) {
    let text = decode(raw).replace(/<[^>]*>/g, "").replace(/\{\\[^}]*\}/g, "");
    if (/^\s*[♪♫#].*[♪♫#]?\s*$/u.test(text) && /[♪♫]/u.test(text)) return "";
    text = text.replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）|【[^】]*】/g, " ").replace(/[♪♫]/gu, " ");
    text = tidy(text)
      .replace(SOUND_LABEL, "")
      .replace(/^(?:>>\s*)?[A-Z][A-Z0-9 .'-]{1,24}:\s+/, "")
      .replace(/(^|[.!?…]\s)[-–—]\s*/g, "$1")
      .replace(/^>>\s*/, "")
      .replace(/\s*[–—]\s*/g, ", ");
    return /[\p{L}\p{N}]/u.test(text) ? tidy(text) : "";
  }

  // ---- more than one speaker in a caption ----
  // A missed change leaves one voice for the caption, as before. A wrong one invents a person and can drop
  // words, so when the marks could mean something else, the caption stays whole.

  // Words before a colon that are headings, not people.
  const HEADINGS = new Set((`${SOUNDS}|sfx|sound|sounds|silence|note|notes|warning|caution|danger|tip|tips|step|part|chapter|scene|episode|rule|section|figure|page|`
    + "item|option|question|answer|q|a|example|result|summary|problem|solution|lesson|level|round|score|total|price|cost|ingredients|"
    + "time|date|place|location|address|phone|email|name|age|title|subject|from|to|re|dear|ps|http|https|who|what|when|where|why|how|which|"
    + "monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|"
    + "today|tomorrow|yesterday|tonight|morning|afternoon|evening|night|day|week|month|year|breakfast|lunch|dinner|dessert|"
    + "first|second|third|finally|next|then|before|after|previously|left|right|pros|cons|good|bad|yes|no|ok|okay|so|well|but|and|or|"
    + "listen|look|wait|remember|see|think|please|sorry|breaking|update|alert|live|subtitles|captions|translation|written|directed|produced").split("|"));

  // "NAME: words" at the start of a row, or null. `loud` is a name in capitals.
  function label(row) {
    const found = row.match(/^(\p{L}[\p{L}\p{M}\p{N} .'’&-]{0,24}?)\s*(?:：|:(?=\s|$|\p{Lo}))\s*(.*)$/u);
    if (!found) return null;
    const [, name, rest] = found;
    const words = name.split(/\s+/);
    if (words.length > 3 || !words.every((w) => /^[\p{Lu}\p{Lt}\p{Lo}\p{N}&]/u.test(w)) || HEADINGS.has(words[0].toLowerCase())) return null;
    return { name, rest, loud: name === name.toUpperCase() && name !== name.toLowerCase() };
  }

  const timed = (seconds) => `\ue000${Math.round(seconds * 1000)}\ue001`; // where in a caption's text a time belongs
  const timeless = (text) => text.replace(/\ue000\d+\ue001/g, "");
  const DASH = /^[-–—](?![-–—]|\s*\d)\s*/;
  const CHEVRONS = /^>>(?!>)\s*/;

  // The caption's text cut where its speaker is marked as changing, or null: [{ name, start, text }].
  function turns(cue) {
    // A tag can be spread over two timed pieces. Its time goes in front of it.
    const source = cue.replace(/<[^<>\n]*>/g, (tag) => (tag.match(/\ue000\d+\ue001/)?.[0] || "") + timeless(tag));
    const voices = [...source.matchAll(/<v(?:\.[^\s>]*)?\s+([^>]+)>/g)];
    if (voices.length) {
      const from = [0, ...voices.map((v) => v.index + v[0].length)];
      const to = [...voices.map((v) => v.index), source.length];
      const pieces = from.map((at, i) => source.slice(at, to[i]));
      return pieces.map((piece, i) => ({
        name: i ? tidy(decode(voices[i - 1][1])) : "", text: timeless(piece),
        start: (piece.match(/^\s*\ue000(\d+)\ue001/) || pieces[i - 1]?.match(/\ue000(\d+)\ue001\s*$/))?.[1],
      }));
    }

    const rows = decode(source).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "").replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
      .replace(/([.!?…。！？"'”’)\]♪]\s*)((?:\ue000\d+\ue001)?\s*)(?=>>(?!>)\s*(?:\ue000\d+\ue001)?\s*[^\s\d>])/gu, "$1\n$2")
      .replace(/(\ue000\d+\ue001)(\s*\n\s*)/g, "$2$1")
      .split("\n").map((row) => {
        const start = row.match(/^\s*\ue000(\d+)\ue001/)?.[1];
        const whole = timeless(row).trim();
        const mark = CHEVRONS.test(whole) ? "chevrons" : DASH.test(whole) ? "dash" : "";
        const words = mark ? whole.replace(mark === "dash" ? DASH : CHEVRONS, "") : whole;
        return { start, whole, mark, words, label: label(words) };
      }).filter((row) => row.whole);

    // Speech ends like speech somewhere, and nobody's turn starts in lower case. Lists do neither.
    const talk = (some, words) => some.every((row) => !/^\p{Ll}/u.test(words(row))) && rows.some((row) => /[.!?…。！？।؟]["'”’)\]»]*$/u.test(row.whole));
    const labelled = rows.filter((row) => row.label);
    const dashed = rows.filter((row) => row.mark === "dash");
    const byName = labelled.length > 1 && (labelled.every((row) => row.label.loud) || talk(labelled, (row) => row.label.rest));
    const byDash = dashed.length > 1 && rows[0].mark === "dash" && talk(dashed, (row) => row.words);
    const found = [];
    for (const row of rows) {
      const named = row.label && (byName || row.label.loud) ? row.label : null;
      const changes = (byName && named) || (byDash && row.mark === "dash") || row.mark === "chevrons";
      if (changes || !found.length) found.push({ name: named && changes ? named.name : "", start: row.start, text: changes ? (named ? named.rest : row.words) : row.whole });
      else found.at(-1).text += `\n${row.whole}`;
    }
    return found.length > 1 ? found : null;
  }

  function hint(raw) {
    return (decode(raw).replace(/<[^>]*>/g, "").match(/\[[^\]]{1,50}\]|\([^)]{1,50}\)|【[^】]{1,50}】|（[^）]{1,50}）/g) || []).join(" ").slice(0, 200);
  }

  // What gets spoken for one caption, and by how many people if it says so.
  function speech(cue) {
    const { start, end, raw, source = raw } = cue;
    // Keep hints beside parts. The parts themselves identify saved corrections.
    const parts = [], hints = [];
    const same = (a, b) => a && a.toLowerCase() === b.toLowerCase();
    const found = turns(source);
    if (!found) return { text: spoken(raw) };
    for (const turn of found) {
      const part = { name: turn.name, text: spoken(turn.text) };
      if (!part.text) continue; // only a sound
      const at = turn.start / 1000;
      if (at >= start && (at < end || !(end > start))) part.start = at;
      const last = parts.at(-1);
      if (last && same(part.name, last.name)) {
        last.text += ` ${part.text}`;
        hints[hints.length - 1] = [hints.at(-1), hint(turn.text)].filter(Boolean).join(" ").slice(0, 200);
      } else {
        parts.push(part);
        hints.push(hint(turn.text));
      }
    }
    const text = parts.map((p, i) => (i < parts.length - 1 && !/\p{P}$/u.test(p.text) ? `${p.text}.` : p.text)).join(" ");
    return parts.length > 1 ? { text, parts, ...(hints.some(Boolean) && { hints }) } : { text };
  }

  function finish(cues) {
    const lines = cues
      .filter((c) => Number.isFinite(c.start) && tidy(c.raw))
      .sort((a, b) => a.start - b.start)
      .map((c, index) => ({ index, start: c.start, end: c.end, raw: tidy(c.raw), ...speech(c) }));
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
      .map((e) => {
        const start = e.tStartMs || 0;
        const raw = e.segs.map((s) => s.utf8 || "").join("");
        if (!e.segs.some((s) => Number.isFinite(s.tOffsetMs))) return { start: start / 1000, end: (start + (e.dDurationMs || 0)) / 1000, raw };
        const offset = (s, i) => s.tOffsetMs ?? (i ? NaN : 0); // the first one leaves out its zero
        return { start: start / 1000, end: (start + (e.dDurationMs || 0)) / 1000, raw,
          source: e.segs.map((s, i) => (Number.isFinite(offset(s, i)) ? timed((start + offset(s, i)) / 1000) : "") + (s.utf8 || "")).join("") };
      }));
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
      if (/(?:^|\s)a="1"/.test(attrs)) continue;
      const hasTimes = /<s\b[^>]*\st="/.test(body);
      const source = body.replace(/<s\b([^>]*)>/g, (tag, a, at) => {
        const offset = attribute(a, "t");
        return hasTimes && (offset >= 0 || !at) ? timed(start + (offset || 0) / 1000) : "";
      });
      cues.push({ start, end: start + (attribute(attrs, "d") || 0) / 1000, raw: body.replace(/<[^>]*>/g, ""), source });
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
      const raw = rows.slice(at + 1).join("\n");
      const source = raw.replace(/<((?:\d+:)?\d\d:\d\d\.\d{3})>/g, (tag, time) => timed(clock(time))); // WebVTT's times inside a cue
      cues.push({ start: clock(from), end: clock(to.trim().split(/\s/)[0]), raw, source });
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

  // Rows read off the page itself: [{ time: "1:02", text, rows }]. Only accurate to the second.
  // `rows` is the same text with the line breaks it's shown with.
  function fromRows(rows) {
    return finish(rows.map(({ time, text, rows: source = text }) => ({
      start: seconds(time), end: NaN, raw: text, source,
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

  function fromNative(cues) {
    return finish(cues.filter(c => typeof c.text === "string").map(c => ({
      start: c.startTime, end: c.endTime, raw: c.text,
      source: c.text.replace(/<((?:\d+:)?\d\d:\d\d\.\d{3})>/g, (_, time) => timed(seconds(time))),
    })));
  }

  const api = { parse, fromNative, fromRows, transcriptLanguage, choose, spoken, hint };
  if (typeof module !== "undefined") module.exports = api;
  else root.MimicastCaptions = api;
})(globalThis);
