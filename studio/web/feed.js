// Cuts the incoming sound into overlapping windows, sends them one at a time and hands back finished stretches.
(function (root) {
  "use strict";
  const RATE = 44100;
  const HOP = 3 * RATE;
  const WINDOW = 2 * HOP;

  class Feed {
    // send(start, window) resolves to { dialogue, background }, each HOP long.
    constructor({ start = 0, send, ready, failed }) {
      Object.assign(this, { start, send, ready, failed });
      this.at = start; // the next window
      this.end = start; // everything received so far
      this.blocks = [];
      this.busy = false;
      this.closed = false;
      this.final = null;
      this.peak = 0;
      this.waits = [];
    }

    add(mid, side) {
      if (this.closed || this.final !== null) return;
      this.blocks.push({ at: this.end, mid, side });
      this.end += mid.length;
      for (const x of mid) if (Math.abs(x) > this.peak) this.peak = Math.abs(x);
      this.pump();
    }

    // The source is over. Silence fills the last windows.
    finish() {
      if (this.final !== null) return;
      this.final = this.end;
      this.pump();
    }

    get finished() { return this.final !== null && this.at >= this.final && !this.busy; }

    slice(from, length) {
      const mid = new Float32Array(length), side = new Float32Array(length);
      for (const block of this.blocks) {
        const a = Math.max(from, block.at), b = Math.min(from + length, block.at + block.mid.length);
        if (b <= a) continue;
        mid.set(block.mid.subarray(a - block.at, b - block.at), a - from);
        side.set(block.side.subarray(a - block.at, b - block.at), a - from);
      }
      return { mid, side };
    }

    async pump() {
      if (this.busy || this.closed) return;
      this.busy = true;
      try {
        while (!this.closed && (this.end - this.at >= WINDOW || (this.final !== null && this.at < this.final))) {
          const at = this.at;
          const { mid, side } = this.slice(at, WINDOW);
          const began = performance.now();
          const { dialogue, background } = await this.send(at, mid);
          if (this.closed) return;
          this.waits.push(performance.now() - began);
          const length = this.final === null ? HOP : Math.min(HOP, this.final - at);
          this.at = at + HOP;
          this.blocks = this.blocks.filter((b) => b.at + b.mid.length > this.at);
          if (this.final !== null && this.at >= this.final) this.busy = false;
          this.ready({ at, length, dialogue, background, side: side.subarray(0, HOP), heard: Math.min(at + WINDOW, this.final ?? Infinity) });
        }
      } catch (error) {
        if (!this.closed) { this.close(); this.failed(error); }
      } finally {
        this.busy = false;
      }
    }

    close() {
      this.closed = true;
      this.blocks = [];
    }
  }

  const api = { Feed, RATE, HOP, WINDOW };
  if (typeof module !== "undefined") module.exports = api;
  else root.StudioFeed = api;
})(globalThis);
