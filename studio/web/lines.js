// The dub's lines: which captions are ready to be voiced, in what order, and for whom.
(function (root) {
  "use strict";
  const AT_ONCE = 3;
  const KNOW = 4; // the server listens to this much of a line to tell who it is
  const FASTEST = 1.25;

  // Captions as lines with one speaker each. Parts without their own time share the caption's by length.
  function split(cues) {
    const lines = [];
    for (const cue of cues) {
      if (!cue.text) continue;
      if (!cue.parts) { lines.push({ start: cue.start, end: cue.end, text: cue.text, raw: cue.raw, name: "" }); continue; }
      const letters = cue.parts.reduce((n, p) => n + p.text.length, 0);
      let before = 0;
      const starts = cue.parts.map((part) => {
        const at = part.start ?? cue.start + (cue.end - cue.start) * before / letters;
        before += part.text.length;
        return at;
      });
      cue.parts.forEach((part, i) => {
        const end = starts[i + 1] ?? cue.end;
        if (end > starts[i]) lines.push({ start: starts[i], end, text: part.text, raw: cue.hints?.[i] || "", name: part.name });
      });
    }
    lines.sort((a, b) => a.start - b.start);
    // Each line may run on into the pause after it, until somebody else speaks.
    lines.forEach((line, i) => {
      const next = lines.slice(i + 1).find((l) => l.start > line.start + 0.05);
      line.room = Math.max(0.3, Math.min(line.end + 1.5, next ? next.start : Infinity) - line.start);
    });
    return lines;
  }

  class Lines {
    // ask(cues) -> server lines, clip(line, signal) -> { samples, rate }, place(line, sound), now() -> position in the show
    constructor({ ask, clip, place, missed = () => {}, now, known = () => {}, failed = () => {} }) {
      Object.assign(this, { ask, clip, place, missed, now, known, failed });
      this.script = [];
      this.offset = 0; // time in the video minus position in the show
      this.reset();
    }

    // A jump or a new script: whatever is still on its way belongs to the old one.
    reset() {
      this.turn = (this.turn || 0) + 1;
      this.jobs?.forEach((job) => job.abort.abort());
      this.jobs = new Set();
      this.queue = [];
      this.sent = new Set();
      this.lines = new Map();
      this.chain = Promise.resolve();
      this.stale = 0;
    }

    load(cues, offset = this.offset) {
      this.script = split(cues);
      this.offset = offset;
      this.reset();
    }

    // Sound up to `heard` is with the server.
    hear(heard, over = false) {
      const due = [];
      this.script.forEach((line, i) => {
        const start = line.start - this.offset, end = line.end - this.offset;
        if (this.sent.has(i) || (Math.min(end, start + KNOW) > heard && !(over && start < heard))) return;
        this.sent.add(i);
        if (start < this.now() - 0.2 || start < 0) return;
        due.push({ id: `${this.turn}:${i}`, start, end, room: line.room, text: line.text, raw: line.raw || "", name: line.name || "" });
      });
      for (let i = 0; i < due.length; i += 40) this.request(() => this.ask(due.slice(i, i + 40)));
    }

    // One question at a time, so speakers are met in order. It brings captions, or asks what was heard.
    request(question) {
      const turn = this.turn;
      this.chain = this.chain.then(async () => {
        if (turn !== this.turn) return;
        try {
          const lines = await question();
          if (turn !== this.turn) { this.stale += lines.length; return; }
          if (!lines.length) return;
          for (const line of lines) { this.lines.set(line.id, line); this.queue.push(line); }
          this.queue.sort((a, b) => a.start - b.start);
          this.known(lines);
          this.pump();
        } catch (error) {
          if (turn === this.turn && error.status !== 410) this.failed(error);
        }
      });
      return this.chain;
    }

    pump() {
      while (this.jobs.size < AT_ONCE && this.queue.length) this.fetch(this.queue.shift());
    }

    async fetch(line) {
      const turn = this.turn;
      if (line.start < this.now() - 0.2) { this.missed(line); return; } // the original voice is already saying it
      const job = { line, abort: new AbortController() };
      this.jobs.add(job);
      try {
        const sound = await this.clip(line, job.abort.signal);
        if (turn !== this.turn || job.old) this.stale++;
        else this.place(line, sound);
      } catch (error) {
        if (turn === this.turn && !job.old && error.name !== "AbortError" && error.status !== 410) { this.missed(line); this.failed(error); }
      } finally {
        this.jobs.delete(job);
        if (turn === this.turn) this.pump();
      }
    }

    // Voice again whatever hasn't started yet and matches. Returns those lines.
    redo(match, from = this.now() + 0.3) {
      const again = [...this.lines.values()].filter((l) => l.start >= from && match(l));
      for (const job of this.jobs) if (match(job.line)) { job.old = true; job.abort.abort(); }
      this.queue = [...this.queue.filter((l) => !again.includes(l)), ...again].sort((a, b) => a.start - b.start);
      this.pump();
      return again;
    }

    // A playing clip may finish, but its old voice must never be booked on a rewind.
    recast(deck, match) {
      for (const clip of deck.clips.values()) if (match(clip)) clip.superseded = true;
      const now = this.now();
      // Keep an imminent booking. If the old audio hasn't arrived, request its replacement now.
      const replace = line => match(line) && (!deck.clips.has(line.id) || line.start >= now + 0.3);
      for (const line of this.redo(replace, now)) deck.drop(line.id);
    }

    // A rewind can land just before a changed line. Try even within the normal edit margin.
    retry(has) {
      this.redo((l) => !has(l.id) && !this.queue.includes(l) && ![...this.jobs].some((j) => j.line === l && !j.old), this.now());
    }
  }

  // A clip trimmed and fitted into its slot, and how long it lasts.
  function shape(Sound, { samples, rate }, room) {
    let out = Sound.trim(samples, rate);
    const { speed, cut } = Sound.fit(out.length / rate, room, FASTEST);
    if (speed > 1) out = Sound.stretch(out, rate, speed);
    if (cut > 0) {
      out = out.slice(0, Math.max(1, Math.floor(room * rate)));
      const fade = Math.min(out.length, Math.round(rate * 0.03));
      for (let i = 0; i < fade; i++) out[out.length - 1 - i] *= i / fade;
    }
    return { samples: out, rate, cut };
  }

  const api = { Lines, split, shape };
  if (typeof module !== "undefined") module.exports = api;
  else root.StudioLines = api;
})(globalThis);
