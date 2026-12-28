// Times one watch, from the click to the last line. Kept in memory, with a limit on its size.
// It holds numbers and IDs only. What was said, who said it and which video it was never get in.
//
// "Started" means the browser's audio clock reached the line. It can't tell whether anyone heard it.
(function (root) {
  "use strict";

  const NUMBERS = new Set(["generation", "revision", "attempt", "media_ms", "cue_start_ms", "rate", "budget_ms", "lead_ms", "wait_ms",
    "into_ms", "late_ms", "length_ms", "cut_ms", "speed", "trim_ms", "fit_ms", "round_trip_ms", "helper_ms", "decode_ms", "count", "chars", "status"]);
  const FLAGS = new Set(["playing", "saved", "stale"]);
  const WORD = /^[a-z_]{1,24}$/;
  const CUE = /^[A-Za-z0-9_.:-]{1,80}$/;
  const FINAL = new Set(["started", "resumed", "missed", "skipped", "superseded", "stopped", "merged"]);
  const tidy = (n) => Math.round(n * 10) / 10;

  // Drops anything that isn't on the lists above, so a careless caller can't leak dialogue.
  function clean(fields) {
    const row = {};
    for (const [name, value] of Object.entries(fields)) {
      if (NUMBERS.has(name) && Number.isFinite(value)) row[name] = name === "rate" || name === "speed" ? Math.round(value * 1000) / 1000 : tidy(value);
      else if (FLAGS.has(name) && typeof value === "boolean") row[name] = value;
      else if (name === "reason" && WORD.test(value)) row.reason = value;
      else if (name === "cue_id" && CUE.test(String(value))) row.cue_id = String(value);
    }
    return row;
  }

  function spread(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const at = (part) => (sorted.length ? sorted[Math.max(0, Math.ceil(part * sorted.length) - 1)] : null);
    return { n: sorted.length, p50: at(0.5), p95: at(0.95), worst: sorted.at(-1) ?? null };
  }

  class Trace {
    constructor({ session = root.crypto.randomUUID(), now = () => performance.now(), limit = 5000 } = {}) {
      Object.assign(this, { session, now, limit, zero: now(), generation: 0, origin: null });
      this.events = [];
      this.dropped = 0;
      this.stages = {};          // first time each step of starting up was reached, in ms since the click
      this.cues = new Map();     // cue -> { state, late, inFlight }, for this generation only
      this.totals = {};          // finished cues by outcome, over all generations
      this.counts = { requests: 0, bookings: 0, cut: 0, stale_starts: 0, superseded_in_flight: 0, merged_speakers: 0 };
      this.late = [];
      this.leads = [];
      this.latest = new Map();   // cue -> its newest revision, once it's been corrected
      this.attempts = new Map(); // cue and revision -> requests so far
      this.voiced = new Map();   // cue and revision -> letters newly voiced and not yet played
      this.letters = { voiced: 0, played: 0 };
    }

    mark(event, fields = {}) {
      if (!WORD.test(event)) return;
      if (this.events.length >= this.limit) { this.events.shift(); this.dropped++; }
      this.events.push({ at_ms: tidy(this.now() - this.zero), event, ...clean(fields) });
    }

    stage(name, fields) {
      if (name in this.stages) return;
      this.stages[name] = tidy(this.now() - this.zero);
      this.mark(name, fields);
    }

    // ---- one line's way to the speakers ----

    ids(unit) {
      return { generation: this.generation, cue_id: String(unit.index), revision: unit.revision || 0 };
    }

    cue(unit) {
      const id = String(unit.index);
      if (!this.cues.has(id)) this.cues.set(id, { state: "new" });
      return this.cues.get(id);
    }

    // The first outcome counts. A line that was missed and then joined halfway is still a missed line.
    finish(unit, state) {
      const cue = this.cue(unit);
      if (FINAL.has(cue.state)) return false;
      cue.state = state;
      this.totals[state] = (this.totals[state] || 0) + 1;
      // Captions spoken inside this one's clip never get a start of their own.
      if (state !== "superseded" && state !== "stopped") {
        for (const other of unit.merged || []) {
          this.finish({ index: other.index }, "merged");
          if (other.who !== unit.who) this.counts.merged_speakers++;
          this.mark("merged", { ...this.ids(unit), cue_id: other.index, reason: other.who === unit.who ? "same_speaker" : "other_speaker" });
        }
      }
      return true;
    }

    // Returns what travels with the request, so the helper's timings can be matched by ID.
    dispatch(unit, { media, rate, playing }) {
      const cue = this.cue(unit);
      if (!FINAL.has(cue.state)) cue.state = "requested";
      const name = `${unit.index}/${unit.revision || 0}`;
      const attempt = this.attempts.get(name) || 0;
      this.attempts.set(name, attempt + 1);
      this.counts.requests++;
      const stamp = { ...this.ids(unit), attempt, media_ms: tidy(media * 1000), cue_start_ms: tidy(unit.start * 1000), rate };
      // While paused there is no real time left to count down.
      if (playing) stamp.budget_ms = tidy(((unit.start - media) / rate) * 1000);
      this.mark("dispatch", { ...stamp, playing, chars: unit.text.length });
      return { session_id: this.session, ...stamp };
    }

    // Account for each generated part, even if a later request fails or the
    // viewer changes the voice before this group is ready to play.
    generated(stamp, chars) {
      const key = `${stamp.cue_id}/${stamp.revision}`;
      this.voiced.set(key, (this.voiced.get(key) || 0) + chars);
      this.letters.voiced += chars;
    }

    // One reply came back. `lead` is how long before its caption, in real seconds; below zero is too late.
    ready(stamp, unit, { lead, playing, saved, ...fields }) {
      const cue = stamp.generation === this.generation && this.cue(unit); // an old reply opens nothing new
      if (cue && cue.state === "requested") cue.state = "ready";
      if (playing && cue && this.leads.length < this.limit) this.leads.push(tidy(lead * 1000));
      if (saved === false && !unit.pieces) this.generated(stamp, unit.text.length);
      if (!("first_ready" in this.stages)) this.stage("first_ready", stamp);
      this.mark("ready", { ...stamp, ...fields, ...(playing && { lead_ms: lead * 1000 }), playing, saved });
    }

    ended(event, stamp, reason) {
      this.mark(event, { ...stamp, reason });
    }

    scheduled(unit, clip, { into, cut, ...fields }) {
      const cue = this.cue(unit);
      if (!FINAL.has(cue.state)) cue.state = "scheduled";
      const note = { generation: this.generation, revision: clip.revision || 0 };
      this.counts.bookings++;
      if (cut > 0.02) this.counts.cut++;
      if (!("first_scheduled" in this.stages)) this.stage("first_scheduled", this.ids(unit));
      this.mark("scheduled", { ...this.ids(unit), ...note, into_ms: into * 1000, cut_ms: cut * 1000, ...fields });
      if (into > 0) this.heard(unit, note, "resumed", null);
      return note;
    }

    // `late` is in real milliseconds, or null when it wasn't measured.
    heard(unit, note, state, late) {
      const stale = note.generation !== this.generation || note.revision !== (this.latest.get(String(unit.index)) ?? (unit.revision || 0));
      if (stale) this.counts.stale_starts++;
      const name = `${unit.index}/${note.revision}`;
      if (this.voiced.has(name)) { this.letters.played += this.voiced.get(name); this.voiced.delete(name); }
      if (this.finish(unit, state) && late !== null && this.late.length < this.limit) this.late.push(tidy(Math.abs(late)));
      if (!("first_started" in this.stages)) this.stage("first_started", this.ids(unit));
      this.mark(state, { ...this.ids(unit), ...note, ...(late !== null && { late_ms: late }), stale });
    }

    lost(unit, state, reason) {
      if (this.finish(unit, state)) this.mark(state, { ...this.ids(unit), cue_start_ms: unit.start * 1000, reason });
    }

    // ---- the video's clock ----

    // Playback starts or picks up again at `media`. Lines that went by in between were never played.
    join(units, media) {
      if (this.origin === null) this.origin = media;
      else for (const unit of units) if (unit.start >= this.origin) this.lost(unit, "skipped", "player_not_ready");
    }

    // A jump. Every open deadline goes, but clips that are still right can be used again.
    jump(units, seen, grace) {
      this.close(units, seen, grace, "superseded");
      this.generation++;
      this.origin = null;
      this.cues.clear();
      this.mark("seek", { generation: this.generation });
    }

    stop(units, seen, grace) {
      this.close(units, seen, grace, "stopped");
      this.origin = null;
      this.mark("stop", { generation: this.generation });
    }

    close(units, seen, grace, state) {
      for (const unit of units) {
        if (this.origin !== null && unit.start >= this.origin && unit.start < seen - grace) this.lost(unit, "skipped", "player_not_ready");
        const cue = this.cues.get(String(unit.index));
        if (!cue || FINAL.has(cue.state)) continue;
        if (state === "superseded" && cue.state === "requested") this.counts.superseded_in_flight++;
        this.lost(unit, state, cue.state === "requested" ? "waiting" : "ready");
      }
    }

    corrected(unit) {
      this.latest.set(String(unit.index), unit.revision);
      this.mark("corrected", { ...this.ids(unit) });
    }

    // ---- reading it ----

    summary() {
      const done = Object.fromEntries([...FINAL].map((state) => [state, this.totals[state] || 0]));
      const open = [...this.cues.values()].filter((cue) => !FINAL.has(cue.state)).length;
      return {
        startup_ms: { ...this.stages },
        cues: { due: done.started + done.resumed + done.missed + done.skipped + done.merged, ...done, open, ...this.counts },
        late_ms: spread(this.late),
        ready_lead_ms: { n: this.leads.length, least: this.leads.length ? Math.min(...this.leads) : null, p50: spread(this.leads).p50 },
        letters: { voiced: this.letters.voiced, never_played: this.letters.voiced - this.letters.played },
      };
    }

    toJSON() {
      return { version: 1, session_id: this.session, note: "Starts are estimates from the browser's clocks, not a check by ear.",
        summary: this.summary(), events_dropped: this.dropped, events: this.events };
    }
  }

  const api = { Trace };
  if (typeof module !== "undefined") module.exports = api;
  else root.MimicastTrace = api;
})(globalThis);
