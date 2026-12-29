// Plays dubbed lines on the video's clock. Knows nothing about YouTube or the helper.
//
//   video    an HTMLVideoElement (or anything shaped like one)
//   context  an AudioContext
//   getClip  async (line, stamp, signal) => ({ samples, rate, saved })  mono sound for one line, or throws.
//            `signal` aborts when the line isn't needed any more. `saved` is false when it had to be made.
//   lines    { index, start, end, text, who, mood }; who and mood are optional and go back to getClip
//   original the original-language lines { start, end }, to know when the actors are talking
//   keep     { start, end } moments where the original must be heard, like a scream
//   blocked  () => true while something else is on screen, like an ad
//   trace    optional, a MimicastTrace.Trace. It only watches: playback is the same without it.
(function (root) {
  "use strict";
  const Sound = typeof module !== "undefined" ? require("./audio.js") : root.MimicastAudio;

  const DEFAULTS = {
    ahead: 60,        // the most seconds of video to keep voiced in advance
    near: 15,         // the usual, in real seconds. A viewer who leaves wastes whatever was voiced beyond that
    parallel: 4,      // clips asked for at once
    alone: 0,         // a line due within this many seconds isn't slowed down by later ones
    lead: 1.5,        // seconds before a line that its sound is booked with the audio clock
    grace: 0.2,       // a clip that arrives this late can still start; later than that, keep the original
    under: 0,         // how much of the original is left under a line, 0 to 1
    join: 1.2,        // gaps shorter than this stay quiet
    fastest: 1.25,    // the most a line is sped up to fit
    gap: 0.04,        // silence kept before the next line
    retries: 2,
  };

  // Combine fragments of one voice. Different speakers can start together.
  const TOGETHER = 0.15;
  // One booking per real timestamp. Replies without one follow their predecessor
  // in the same buffer, so pausing and seeking use the actual spoken durations.
  function turnUnits(line) {
    const units = [];
    for (const [i, turn] of line.turns.entries()) {
      let unit = units.at(-1);
      if (!unit || (turn.start > unit.start && turn.start < line.end)) {
        const start = turn.start >= line.start && turn.start < line.end ? turn.start : line.start;
        if (unit) unit.end = unit.limit = start;
        unit = { index: `${line.index}.${i}`, parent: line.index, start, end: line.end, text: "",
          who: turn.who, mood: line.mood, revision: 0, merged: [], pieces: [] };
        units.push(unit);
      }
      unit.pieces.push({ text: turn.text, who: turn.who, ...(turn.hint && { hint: turn.hint }) });
      unit.text += (unit.text ? " " : "") + turn.text;
    }
    return units;
  }

  function group(lines) {
    const units = [];
    const bySpeaker = new Map();
    for (const line of lines) {
      if (!line.text) continue;
      if (line.turns) {
        units.push(...turnUnits(line));
        bySpeaker.clear();
        continue;
      }
      const last = bySpeaker.get(line.who);
      if (last && line.start < last.start + TOGETHER) {
        last.text += ` ${line.text}`;
        last.end = Math.max(last.end, line.end);
        last.merged.push({ index: line.index, who: line.who });
      } else {
        units.push({ index: line.index, start: line.start, end: line.end, text: line.text, who: line.who, mood: line.mood, revision: 0, merged: [] });
        bySpeaker.set(line.who, units.at(-1));
      }
    }
    // Fit each voice up to the next separate start, never the simultaneous voice.
    units.sort((a, b) => a.start - b.start);
    let next = 0;
    for (const unit of units) {
      while (next < units.length && units[next].start < unit.start + TOGETHER) next++;
      unit.room = Math.min(unit.limit ?? Infinity, units[next]?.start ?? Infinity) - unit.start;
    }
    return units;
  }

  class Dubber {
    constructor({ video, context, lines, original = [], keep = [], getClip, blocked = () => false, onProblem = () => {}, trace = null, ...settings }) {
      Object.assign(this, { video, context, lines, original, keep, getClip, blocked, onProblem, trace }, { set: { ...DEFAULTS, ...settings } });
      this.units = group(lines);
      this.revisions = new Map(); // line -> how often its clip was replaced by a correction
      this.clips = new Map();    // unit -> { state, samples, rate, tries, after }
      this.booked = new Map();   // unit -> { node, gain, at, until, checked }; may hold a replaced unit that's still speaking
      this.quiet = new Map();    // unit -> { from, to } in video time
      this.next = 0;             // position of the first unit that hasn't come up yet
      this.passed = new Set();   // units after that one that did, because a correction split them off a spoken one
      this.waiting = new Set();  // lines within booking range, each with its own deadline
      this.joining = true;       // true right after a start, pause or jump
      this.running = false;
      this.loading = new Map();  // unit -> its request that's still on the way
      this.recent = [];          // seconds each of the last few new clips took to make
      this.moved = false;        // true after a jump, until requests for the old place are called off
      this.started = new Map();  // line -> how late it began, in milliseconds
      this.cut = new Set();
      this.missed = new Set();
      this.volume = null;        // the viewer's own volume while ducked, otherwise null
      this.restart = this.restart.bind(this);
      this.heardVolume = this.heardVolume.bind(this);
      this.jumped = this.jumped.bind(this);
      this.seen = 0;             // the video's time at the last tick, for the trace
    }

    start() {
      if (this.running) return;
      this.running = true;
      // Ahead of restart, so the trace closes the old deadlines before the bookings go.
      for (const name of ["seeking", "emptied"]) this.video.addEventListener(name, this.jumped);
      for (const name of ["seeking", "seeked", "pause", "play", "ratechange", "emptied"]) this.video.addEventListener(name, this.restart);
      this.video.addEventListener("volumechange", this.heardVolume);
      this.tick();
    }

    stop() {
      if (this.running) {
        this.noteStarts();
        this.trace?.stop(this.units, this.seen, this.set.grace);
      }
      this.running = false;
      for (const unit of this.loading.keys()) this.drop(unit);
      this.clear();
      for (const name of ["seeking", "emptied"]) this.video.removeEventListener(name, this.jumped);
      this.release();
      for (const name of ["seeking", "seeked", "pause", "play", "ratechange", "emptied"]) this.video.removeEventListener(name, this.restart);
      this.video.removeEventListener("volumechange", this.heardVolume);
    }

    restart() {
      this.noteStarts();
      this.clear();
      this.joining = true;
    }

    jumped() {
      this.moved = true;
      this.noteStarts();
      this.trace?.jump(this.units, this.seen, this.set.grace);
    }

    // Lines that began since the last tick, before their bookings are thrown away.
    noteStarts() {
      if (!this.trace) return;
      for (const [unit, sound] of this.booked) {
        if (sound.checked || sound.noted || this.context.currentTime < sound.heard) continue;
        sound.noted = true;
        this.trace.heard(unit, sound.note, "started", null);
      }
    }

    cancel(unit) {
      const { node } = this.booked.get(unit);
      try { node.stop(); } catch { /* already over */ }
      node.disconnect();
      this.booked.delete(unit);
      this.quiet.delete(unit);
    }

    clear() {
      for (const unit of this.booked.keys()) this.cancel(unit);
      this.waiting.clear();
      this.quiet.clear();
    }

    // Call this about 20 times a second. Once a second still works, because sound is booked ahead.
    tick() {
      if (!this.running) return;
      if (this.blocked()) {
        if (!this.joining) this.restart();
        this.release();
        return;
      }
      const { video, context } = this;
      if (video.paused || video.seeking || video.ended || video.readyState < 3 || context.state !== "running") {
        this.fill();
        if (this.booked.size) this.restart();
        this.release();
        return;
      }
      this.seen = video.currentTime;
      this.check();
      this.book();
      this.fill(); // after booking, so nothing is voiced for a line that's already half over
      this.duck();
    }

    delay() {
      return this.context.outputLatency || this.context.baseLatency || 0;
    }

    // How far ahead to voice, in seconds of video: further when speech takes longer to make. A run of saved
    // clips doesn't extend it, or a replay would pay for lines past the point where the last watch ended.
    reach() {
      const { ahead, near } = this.set;
      const slowest = Math.max(0, ...this.recent);
      return Math.min(ahead, Math.max(near, slowest * 8) * Math.max(1, this.video.playbackRate));
    }

    // Calls off a request. If its clip comes anyway it's kept, because a rewind can still use it.
    drop(unit) {
      const request = this.loading.get(unit);
      this.loading.delete(unit);
      request.stop.abort();
    }

    // Requests nobody is waiting for: lines that went by, and after a jump everything outside the new place.
    prune(now, reach) {
      const from = this.moved && this.units[this.firstFrom(now)]?.start;
      for (const unit of this.loading.keys()) {
        const elsewhere = this.moved && !(unit.start >= from && unit.start <= now + reach);
        const over = !this.joining && unit.start < now - this.set.grace && !this.waiting.has(unit);
        if (elsewhere || over) this.drop(unit);
      }
      this.moved = false;
    }

    // The start of the first line on its way that's due soon, or Infinity.
    pressing(now) {
      const soon = [...this.loading.keys()].map((unit) => unit.start).filter((start) => (start - now) / this.video.playbackRate < this.set.alone);
      return Math.min(Infinity, ...soon);
    }

    fill() {
      const now = this.video.currentTime;
      const clock = Date.now();
      const reach = this.reach();
      this.prune(now, reach);
      // Lines well behind are dropped from memory. The helper still has them on disk.
      for (const [unit, clip] of this.clips) {
        if (clip.state === "ready" && !this.booked.has(unit) && (unit.start < now - 120 || unit.start > now + this.set.ahead * 3)) this.clips.delete(unit);
      }
      for (let i = this.firstFrom(now); i < this.units.length && this.loading.size < this.set.parallel; i++) {
        const unit = this.units[i];
        if (unit.start > now + reach || unit.start > this.pressing(now) + 1) break;
        // A correction to a line already spoken only needs fresh audio on replay.
        if (!this.joining && (i < this.next || this.passed.has(unit)) && !this.waiting.has(unit)) continue;
        const clip = this.clips.get(unit);
        if (clip && !clip.stop?.signal.aborted && (clip.state !== "failed" || clip.tries > this.set.retries || clock < clip.after)) continue;
        this.fetch(unit, clip?.tries || 0);
      }
    }

    async fetch(unit, tries) {
      const { video, trace } = this;
      const revision = unit.revision;
      const playing = () => !video.paused && !video.seeking && !video.ended;
      let stamp;
      const mine = { state: "loading", tries, stop: new AbortController() };
      const { signal } = mine.stop;
      this.clips.set(unit, mine);
      this.loading.set(unit, mine);
      const put = (clip) => { if (this.clips.get(unit) !== mine) return false; this.clips.set(unit, clip); return true; }; // unless it was corrected meanwhile
      try {
        const clips = [];
        let trim_ms = 0;
        let made = 0;
        for (const piece of unit.pieces || [unit]) {
          const line = unit.pieces ? { ...unit, ...piece } : unit;
          stamp = trace?.dispatch(line, { media: video.currentTime, rate: video.playbackRate, playing: playing() });
          const asked = Date.now();
          const { samples, rate, saved } = await this.getClip(line, stamp, signal);
          if (saved === false) this.recent = [...this.recent.slice(-7), (Date.now() - asked) / 1000];
          const began = trace?.now();
          const clean = Sound.trim(samples, rate);
          trim_ms += trace?.now() - began;
          if (!clean.length) throw new Error("A clip came back silent.");
          if (saved === false) {
            made += piece.text.length;
            if (unit.pieces) trace?.generated(stamp, piece.text.length);
          }
          clips.push({ samples: clean, rate, saved });
          if (unit.pieces && (this.clips.get(unit) !== mine || !this.running || signal.aborted)) {
            if (this.clips.get(unit) === mine) this.clips.delete(unit);
            trace?.ended("discarded", stamp, !this.running ? "stopped" : signal.aborted ? "not_needed" : "corrected");
            return;
          }
        }
        const { samples, rate } = Sound.sequence(clips, this.set.gap);
        const saved = made ? false : clips[0].saved;
        const kept = put({ state: "ready", samples, rate, revision });
        trace?.ready(stamp, unit, { lead: (unit.start - video.currentTime) / video.playbackRate, playing: playing(), saved,
          chars: made, trim_ms, length_ms: (samples.length / rate) * 1000 });
        if (!kept || !this.running) trace?.ended("discarded", stamp, kept ? "stopped" : "corrected");
      } catch (problem) {
        trace?.ended(signal.aborted ? "cancelled" : "failed", stamp);
        if (signal.aborted) {
          if (this.clips.get(unit) === mine) this.clips.delete(unit);
          return;
        }
        const kept = put({ state: "failed", tries: tries + 1, after: Date.now() + 2000 * 2 ** tries });
        if (kept && this.running) this.onProblem(problem, unit);
      } finally {
        if (this.loading.get(unit) === mine) this.loading.delete(unit);
      }
    }

    // Takes the same lines with other speakers or moods. `revoiced` is for units whose speaker sounds different now.
    // Lines are grouped again, so one spoken together with another can go its own way. What didn't change
    // keeps its clip and its booking. A clip that's already sounding finishes, and isn't said again.
    assign(lines, revoiced = () => false) {
      this.check(); // account for any starts since the last tick before changing revisions
      const old = new Map(this.units.map((unit) => [unit.index, unit]));
      const came = new Map(); // line -> "waiting" or "passed", for lines whose time has come
      const note = (unit, state) => { for (const { index } of [unit, ...unit.merged]) came.set(index, state); };
      this.units.forEach((unit, i) => {
        const coming = this.waiting.has(unit) || (this.booked.has(unit) && !this.booked.get(unit).checked);
        if (coming) note(unit, "waiting");
        else if (i < this.next || this.passed.has(unit)) note(unit, "passed");
      });

      const parts = (unit) => [unit.index, ...unit.merged.map((m) => m.index)].join();
      this.lines = lines;
      this.units = group(lines).map((unit) => {
        const before = old.get(unit.index);
        const same = before && before.who === unit.who && before.mood === unit.mood && before.text === unit.text && parts(before) === parts(unit);
        const unchanged = same && (!unit.pieces || (unit.pieces.length === before.pieces?.length &&
          unit.pieces.every((piece, i) => piece.text === before.pieces[i].text && piece.who === before.pieces[i].who && piece.hint === before.pieces[i].hint)));
        if (unchanged && !(unit.pieces || [unit]).some(revoiced)) return Object.assign(before, { room: unit.room });
        unit.revision = (this.revisions.get(unit.index) || 0) + 1;
        this.revisions.set(unit.index, unit.revision);
        this.trace?.corrected(unit);
        return unit;
      });

      const kept = new Set(this.units);
      for (const unit of old.values()) {
        if (kept.has(unit)) continue;
        this.clips.delete(unit); // a reply still on its way finds nothing to fill
        if (this.loading.has(unit)) this.drop(unit);
        this.waiting.delete(unit);
        if (this.booked.has(unit) && !this.booked.get(unit).checked) this.cancel(unit);
      }

      // Any part already said means the rest isn't said now either. It would repeat words.
      const state = (unit) => {
        const states = [unit, ...unit.merged].map(({ index }) => came.get(index));
        return states.includes("passed") ? "passed" : states.includes("waiting") ? "waiting" : "ahead";
      };
      const next = this.units.findIndex((unit) => state(unit) === "ahead");
      this.next = next < 0 ? this.units.length : next;
      this.passed.clear();
      this.units.forEach((unit, i) => {
        const now = state(unit);
        if (now === "waiting" && !this.booked.has(unit)) this.waiting.add(unit);
        if (now !== "ahead" && i > this.next) this.passed.add(unit);
      });
    }

    // Has every unit `change` picks voiced again.
    recast(change) {
      this.assign(this.lines, change);
    }

    // The lines on now, each by itself even when one clip speaks several: the latest to begin, whatever
    // began with it, and any earlier one that hasn't ended.
    speaking() {
      const now = this.video.currentTime;
      const on = this.lines.filter((l) => l.text && l.start <= now + 0.1 && now < Math.max(l.end, l.start + 2));
      const last = on.at(-1);
      return on.filter((l) => last.start < l.start + TOGETHER || now < l.end);
    }

    current() {
      return this.speaking().at(-1) || null;
    }

    // The first line that still has something to say at this moment. Speech can outlast its caption.
    firstFrom(now) {
      const over = (u) => (this.clips.get(u)?.state === "ready" ? u.start + this.plan(u).lasts : u.end);
      const at = this.units.findIndex((u) => u.start >= now || (u.start + u.room > now && over(u) > now));
      return at < 0 ? this.units.length : at;
    }

    // Seconds of video a ready clip takes up, and how it's squeezed into its slot.
    plan(unit) {
      const clip = this.clips.get(unit);
      const length = clip.samples.length / clip.rate;
      const gap = Math.min(this.set.gap, unit.room / 2);
      const { speed, cut } = Sound.fit(length, unit.room - gap, this.set.fastest);
      return { speed, cut, lasts: length / speed - cut };
    }

    book() {
      const { video, set } = this;
      const now = video.currentTime;
      const rate = video.playbackRate;
      if (this.joining) {
        this.joining = false;
        this.passed.clear();
        this.next = this.firstFrom(now);
        this.trace?.join(this.units.slice(0, this.next), now);
        // A pause or seek can land inside more than one voice.
        while (this.units[this.next]?.start < now - 0.05) {
          const unit = this.units[this.next];
          const ready = this.clips.get(unit)?.state === "ready";
          const into = now - unit.start;
          if (ready && this.plan(unit).lasts - into > 0.3) this.play(unit, 0, into, rate);
          else this.trace?.lost(unit, "skipped", ready ? "nearly_over" : "landed_before_clip");
          this.next++;
        }
      }
      while (this.next < this.units.length && (this.units[this.next].start - now) / rate <= set.lead) {
        const unit = this.units[this.next++];
        if (!this.passed.has(unit)) this.waiting.add(unit);
      }
      for (const unit of this.waiting) {
        const wait = (unit.start - now) / rate;
        const clip = this.clips.get(unit);
        if (clip?.state === "ready" && wait > -set.grace) this.play(unit, Math.max(0, wait), 0, rate);
        else if (wait > -set.grace) continue;
        else {
          this.missed.add(unit.index);
          this.trace?.lost(unit, "missed", { loading: "still_waiting", failed: "request_failed", ready: "ready_too_late" }[clip?.state] || "never_requested");
        }
        this.waiting.delete(unit);
      }
    }

    play(unit, wait, into, rate) {
      const { context } = this;
      const clip = this.clips.get(unit);
      const { speed, cut, lasts } = this.plan(unit);
      const total = speed * rate;
      const began = this.trace?.now();
      if (clip.shapedFor !== total) {
        const shaped = Sound.stretch(clip.samples, clip.rate, total);
        clip.buffer = context.createBuffer(1, shaped.length, clip.rate);
        clip.buffer.copyToChannel(shaped, 0);
        clip.shapedFor = total;
      }
      const fit_ms = this.trace?.now() - began;
      const node = context.createBufferSource();
      const gain = context.createGain();
      node.buffer = clip.buffer;
      node.connect(gain);
      gain.connect(context.destination);
      const heard = context.currentTime + wait;                       // when it should reach the ear
      const at = Math.max(context.currentTime, heard - this.delay());
      const until = heard + (lasts - into) / rate;
      node.start(at, into / rate);
      if (cut > 0.02 || (unit.limit && clip.buffer.duration > (lasts / rate))) {
        const end = until - this.delay();
        gain.gain.setValueAtTime(1, Math.max(at, end - 0.04));
        gain.gain.linearRampToValueAtTime(0, Math.max(at + 0.01, end));
        node.stop(Math.max(at + 0.01, end));
        if (cut > 0.02) this.cut.add(unit.index);
      }
      this.quiet.set(unit, this.quietFor(unit, lasts));
      const note = this.trace?.scheduled(unit, clip, { into, cut, speed: total, fit_ms, wait_ms: wait * 1000, rate });
      this.booked.set(unit, { node, gain, heard: at + this.delay(), until, into, checked: into > 0, note });
    }

    // Measures each line as it starts, and rebooks everything if the video and the sound drift apart.
    check() {
      const now = this.context.currentTime;
      const time = this.video.currentTime;
      const rate = this.video.playbackRate;
      for (const [unit, sound] of this.booked) {
        const off = time + (sound.heard - now) * rate - (unit.start + sound.into);
        if (now < sound.heard) {
          if (Math.abs(off) > 0.08) return this.restart();
          continue;
        }
        if (!sound.checked) {
          sound.checked = true;
          const lateMs = (off * 1000) / rate;
          this.started.set(unit.index, Math.round(lateMs));
          this.trace?.heard(unit, sound.note, "started", lateMs);
        } else if (Math.abs(off) > 0.35 && now < sound.until) {
          return this.restart();
        }
        if (now > sound.until + 0.1) this.booked.delete(unit);
      }
    }

    // When the original should be quiet for a line, in video time. The dub is often shorter than the
    // original speech, so this follows the original's own captions when there are any.
    quietFor(unit, lasts) {
      const next = unit.start + unit.room;
      let from = unit.start;
      let to = unit.start + lasts;
      const under = this.original.filter((o) => o.start > unit.start - 0.6 && o.start < next - 0.3 && o.start < unit.end + 0.5);
      for (const line of under) { from = Math.min(from, line.start); to = Math.max(to, line.end); }
      if (!under.length) to = Math.max(to, Math.min(unit.end, to + 3));
      const noise = this.keep.find((k) => k.start >= unit.start + 0.3 && k.start < to);
      if (noise) to = Math.max(noise.start, unit.start + lasts);
      return { from: from - 0.15, to: Math.min(to + 0.1, Math.max(next, unit.start + lasts)) };
    }

    duck() {
      const time = this.video.currentTime;
      for (const [unit, window] of this.quiet) if (time > window.to + 5) this.quiet.delete(unit);
      const windows = [...this.quiet.values()];
      const now = windows.some((w) => time >= w.from && time < w.to);
      // Stay down through short gaps, so the sound doesn't pump up and down between lines.
      const noise = this.keep.some((k) => time > k.start - 0.2 && time < k.end);
      const soon = !noise && this.volume !== null && windows.some((w) => w.from > time && w.from - time < this.set.join);
      if (!now && !soon && this.volume === null) return;
      if (this.volume === null) { this.volume = this.video.volume; this.ours = this.volume; }
      const goal = now || soon ? this.volume * this.set.under : this.volume;
      const step = this.volume * 0.45;
      this.setVolume(Math.abs(goal - this.ours) <= step ? goal : this.ours + Math.sign(goal - this.ours) * step);
      if (!now && !soon && Math.abs(this.ours - goal) < 0.001) this.volume = null;
    }

    setVolume(level) {
      this.ours = Math.min(1, Math.max(0, level));
      this.video.volume = this.ours;
    }

    release() {
      if (this.volume === null) return;
      this.setVolume(this.volume);
      this.volume = null;
    }

    // The viewer moved the slider while a line was playing: that's their new normal.
    heardVolume() {
      if (this.volume !== null && Math.abs(this.video.volume - this.ours) > 0.005) {
        this.volume = this.video.volume;
        this.ours = this.video.volume;
      }
    }

    report() {
      const now = this.video.currentTime;
      const late = [...this.started.values()].map(Math.abs);
      let ready = 0;
      for (let i = this.firstFrom(now); i < this.units.length && this.clips.get(this.units[i])?.state === "ready"; i++) ready++;
      return {
        lines: this.units.length, spoken: this.started.size,
        onTime: late.filter((ms) => ms <= 200).length, worst: late.length ? Math.max(...late) : 0,
        cut: this.cut.size, missed: this.missed.size, readyAhead: ready,
        detail: this.units.map((u) => ({
          line: (u.parent ?? u.index) + 1, at: u.start, text: u.text, who: u.who, mood: u.mood, ms: this.started.get(u.index) ?? null,
          note: this.missed.has(u.index) ? "clip not ready in time" : this.cut.has(u.index) ? "end cut to fit" : "",
        })).filter((row) => row.ms !== null || row.note === "clip not ready in time"),
      };
    }
  }

  const api = { Dubber, group, DEFAULTS };
  if (typeof module !== "undefined") module.exports = api;
  else root.MimicastDubber = api;
})(globalThis);
