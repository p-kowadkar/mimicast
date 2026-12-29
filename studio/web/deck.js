// Plays the delayed show. Picture, background, original dialogue and dub all follow one clock:
//   position in the show = the audio context's time - `shift`
// Pausing, jumping and catching up only change `shift`, so nothing can drift apart.
// A line that isn't ready in time leaves the original dialogue playing.
(function (root) {
  "use strict";
  const GRACE = 0.2; // a line may start this late
  const FADE = 0.04;
  const KEEP = 30; // seconds you can jump back

  const TAIL = 2; // allow a final word, but don't keep playing into an unrelated scene
  const spokenEnd = (clip) => (clip.playAt ?? clip.start) + clip.length;
  const coveredUntil = (clip) => Math.max(clip.end, spokenEnd(clip));

  // When the original dialogue is silent: [[from, to]], close neighbours joined.
  function quiet(clips) {
    const spans = clips.map((c) => [c.start - FADE, coveredUntil(c)]).sort((a, b) => a[0] - b[0]);
    const joined = [];
    for (const [a, b] of spans) {
      const last = joined.at(-1);
      if (last && a - last[1] < 0.25) last[1] = Math.max(last[1], b);
      else joined.push([a, b]);
    }
    return joined;
  }

  class Deck {
    constructor({ context, out = context.destination, delay = 14, changed = () => {}, event = () => {} }) {
      Object.assign(this, { context, delay, changed, event });
      this.volume = context.createGain();
      this.volume.connect(out);
      this.original = context.createGain();
      this.original.connect(this.volume);
      this.background = context.createGain();
      this.background.connect(this.volume);
      this.clear(0);
    }

    // Forget everything and wait for sound from `at`.
    clear(at) {
      this.silence();
      this.chunks = [];
      this.clips = new Map();
      this.held = at;
      this.edge = at;
      this.over = this.began = false;
      this.stats = { started: 0, missed: 0, stale: 0, waits: 0, late: [], lead: [] };
      this.set("buffering");
    }

    set(state) {
      if (this.state === state) return;
      this.state = state;
      this.changed(state);
    }

    get playing() { return this.state === "playing"; }
    // Let speech run to completion while the picture and slider stay on the last frame.
    get cursor() { return this.playing ? Math.max(this.held, this.context.currentTime - this.shift) : this.held; }
    get now() { return Math.min(this.cursor, this.edge); }
    get end() {
      if (!this.over) return this.edge;
      let end = this.edge;
      for (const clip of this.clips.values()) {
        if (clip.start < this.edge && this.heard(clip)) end = Math.max(end, spokenEnd(clip));
      }
      return Math.min(end, this.edge + TAIL);
    }
    get oldest() { return this.chunks.length ? this.chunks[0].at : this.edge; }

    silence() {
      for (const item of [...(this.chunks || []), ...(this.clips?.values() || [])]) this.stop(item);
    }

    stop(item) {
      for (const node of item.nodes || []) { node.onended = null; try { node.stop(); } catch { /* never started */ } node.disconnect(); }
      item.nodes = null;
    }

    source(buffer, into, at) {
      const node = this.context.createBufferSource();
      node.buffer = buffer;
      node.connect(into);
      const from = Math.max(at, this.cursor);
      node.start(from + this.shift, from - at);
      return node;
    }

    // Three seconds of the show, or less at its end: { at, seconds, dialogue, background } with audio buffers.
    add(chunk) {
      if (Math.abs(chunk.at - this.edge) > 0.001) throw new Error("The sound skipped.");
      this.chunks.push(chunk);
      this.edge = chunk.at + chunk.seconds;
      if (this.playing) this.play(chunk);
    }

    play(chunk) {
      if (chunk.at + chunk.seconds <= this.now) return;
      chunk.nodes = [this.source(chunk.dialogue, this.original, chunk.at), this.source(chunk.background, this.background, chunk.at)];
    }

    // A dubbed line: { id, start, end, length, buffer }.
    line(clip) {
      if (this.over && (clip.start >= this.edge || this.state === "ended")) return false;
      const now = this.now;
      this.stats.lead.push(clip.start - now);
      this.drop(clip.id);
      clip.outcome = "";
      this.clips.set(clip.id, clip);
      if (this.playing) this.book(clip);
      this.duck();
      return clip.outcome !== "missed";
    }

    book(clip) {
      if (clip.nodes) return;
      const now = this.cursor;
      const late = now - clip.start;
      const again = clip.outcome === "resume";
      // Finished speaking doesn't mean the original actor has stopped.
      if (again && now >= spokenEnd(clip)) { clip.outcome = "past"; return; }
      if (!again && late > GRACE) {
        clip.outcome = "missed";
        this.stats.missed++;
        this.event("missed", clip);
        return;
      }
      clip.outcome = again ? "resumed" : "booked";
      if (!again) clip.playAt = Math.max(now, clip.start);
      const from = Math.max(now, clip.playAt ?? clip.start);
      clip.booked = from + this.shift;
      const node = this.context.createBufferSource();
      node.buffer = clip.buffer;
      node.connect(this.volume);
      node.start(clip.booked, from - (clip.playAt ?? clip.start));
      clip.lateness = Math.max(0, late);
      clip.nodes = [node];
    }

    // Called for lines that got no clip by the time they were due.
    miss(line) { this.stats.missed++; this.event("missed", line); }

    drop(id) {
      const clip = this.clips.get(id);
      if (!clip) return;
      this.stop(clip);
      this.clips.delete(id);
      this.duck();
    }

    heard(clip) { return clip.outcome !== "missed"; }

    duck() {
      const gain = this.original.gain, time = this.context.currentTime;
      gain.cancelScheduledValues(time);
      const spans = quiet([...this.clips.values()].filter((c) => this.heard(c)));
      if (!this.playing) { gain.setValueAtTime(1, time); return; }
      const now = this.now;
      const inside = spans.find(([a, b]) => a <= now && now < b);
      gain.setValueAtTime(inside ? 0 : 1, time);
      for (const [a, b] of spans) {
        if (b <= now) continue;
        if (a > now) {
          gain.setValueAtTime(1, a + this.shift);
          gain.linearRampToValueAtTime(0, a + FADE + this.shift);
        }
        gain.setValueAtTime(0, b + this.shift);
        gain.linearRampToValueAtTime(1, b + FADE + this.shift);
      }
    }

    start(at) {
      this.held = at;
      this.shift = this.context.currentTime + 0.05 - at;
      this.set("playing");
      for (const chunk of this.chunks) this.play(chunk);
      for (const clip of this.clips.values()) if (this.heard(clip)) this.book(clip);
      this.duck();
    }

    hold(state) {
      this.held = Math.min(this.cursor, this.end);
      this.silence();
      for (const clip of this.clips.values()) {
        // A line cut off here goes on from the same word. One still to come starts afresh.
        if (this.heard(clip)) clip.outcome = clip.start >= this.held ? "" : "resume";
      }
      this.set(state);
      this.duck();
    }

    pause() { if (this.state !== "paused") this.hold("paused"); }

    resume(head) {
      if (this.state !== "paused") return;
      this.set("buffering");
      this.tick(head);
    }

    // Anywhere still in memory. Lines ahead of the new place play again.
    seek(to) {
      const at = Math.min(Math.max(to, this.oldest), Math.max(this.oldest, this.edge - 0.3));
      const paused = this.state === "paused";
      this.hold(paused ? "paused" : "buffering");
      this.held = at;
      for (const [id, clip] of this.clips) {
        if (clip.superseded) { this.clips.delete(id); continue; }
        if (!this.heard(clip) && clip.start < at) continue;
        clip.playAt = clip.start;
        clip.outcome = clip.start >= at ? "" : "resume";
      }
      if (!paused) this.start(at);
      return at;
    }

    finish() {
      this.over = true;
      for (const [id, clip] of this.clips) if (clip.start >= this.edge) this.drop(id);
    }

    // `head` is the newest sound received, so the first start waits for the chosen delay.
    tick(head = Infinity) {
      if (this.state === "buffering") {
        const ahead = this.end - this.held;
        if (this.over && ahead <= 0) { this.hold("ended"); return this.state; }
        const enough = this.began ? 2 : Math.min(3, this.delay);
        if (ahead > 0 && (this.over || (ahead >= enough && (this.began || head - this.held >= this.delay)))) {
          this.began = true;
          this.start(this.held);
        }
      } else if (this.playing) {
        const now = this.now;
        for (const clip of this.clips.values()) {
          if (clip.outcome === "booked" && this.context.currentTime >= clip.booked) {
            clip.outcome = "started";
            this.stats.started++;
            this.stats.late.push(clip.lateness);
            this.event("started", clip);
          }
        }
        if (this.over) {
          if (this.cursor >= this.end) this.hold("ended");
        } else if (now >= this.edge - 0.05) {
          this.stats.waits++;
          this.hold("buffering");
        }
        while (this.chunks.length && this.chunks[0].at + this.chunks[0].seconds < now - KEEP) this.stop(this.chunks.shift());
        for (const [id, clip] of this.clips) if (coveredUntil(clip) < this.oldest) { this.stop(clip); this.clips.delete(id); }
      }
      return this.state;
    }
  }

  const api = { Deck, quiet, GRACE, KEEP };
  if (typeof module !== "undefined") module.exports = api;
  else root.StudioDeck = api;
})(globalThis);
