// Keeps the picture for later. Raw frames would need gigabytes, so they wait compressed, in memory,
// each stamped with its place in the show, and are drawn when the sound reaches it.
(function (root) {
  "use strict";
  const KEY = 1; // seconds between complete frames, which are the places a jump can land on

  class Picture {
    constructor({ draw, failed = () => {}, Encoder = root.VideoEncoder, Decoder = root.VideoDecoder, Chunk = root.EncodedVideoChunk, Frame = root.VideoFrame }) {
      Object.assign(this, { draw, failed, Encoder, Decoder, Chunk, Frame });
      this.clear();
    }

    clear() {
      this.shut();
      this.saved = []; // { at, key, data, config }
      this.next = 0;
      this.shown = null;
      this.size = "";
      this.lastKey = -Infinity;
      this.bytes = 0;
    }

    shut() {
      for (const coder of [this.encoder, this.decoder]) if (coder && coder.state !== "closed") coder.close();
      this.encoder = this.decoder = null;
      this.waiting?.forEach((f) => f.close());
      this.waiting = [];
    }

    // Takes over the frame and closes it.
    add(frame, at) {
      const scale = Math.min(1, 1280 / frame.displayWidth, 1280 / frame.displayHeight);
      const width = Math.max(2, 2 * Math.round(frame.displayWidth * scale / 2));
      const height = Math.max(2, 2 * Math.round(frame.displayHeight * scale / 2));
      const size = `${width}x${height}`;
      const broken = !this.encoder || this.encoder.state === "closed";
      if (this.size !== size || broken) {
        if (broken) {
          this.encoder = new this.Encoder({
            output: (chunk) => {
              const data = new Uint8Array(chunk.byteLength);
              chunk.copyTo(data);
              this.bytes += data.length;
              this.saved.push({ at: chunk.timestamp / 1e6, key: chunk.type === "key", data });
            },
            error: this.failed,
          });
        }
        this.encoder.configure({ codec: "vp8", width, height, bitrate: 4_000_000, framerate: 30, latencyMode: "realtime" });
        this.size = size;
        this.lastKey = -Infinity;
      }
      // Falling behind drops pictures, never sound.
      if (this.encoder.encodeQueueSize < 6) {
        const keyFrame = at - this.lastKey >= KEY;
        if (keyFrame) this.lastKey = at;
        const stamped = new this.Frame(frame, { timestamp: Math.round(at * 1e6) });
        this.encoder.encode(stamped, { keyFrame });
        stamped.close();
      }
      frame.close();
    }

    // Start decoding again from the last complete frame before `at`.
    seek(at) {
      if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
      this.decoder = null;
      this.waiting.forEach((f) => f.close());
      this.waiting = [];
      this.shown = null;
      this.next = 0;
      for (let i = 0; i < this.saved.length && this.saved[i].at <= at; i++) if (this.saved[i].key) this.next = i;
    }

    // Draw whatever belongs at `now`, and drop what's older than `oldest`.
    show(now, oldest) {
      if (this.next < this.saved.length && !this.decoder) {
        this.decoder = new this.Decoder({ output: (f) => { this.waiting.push(f); }, error: this.failed });
        this.decoder.configure({ codec: "vp8", optimizeForLatency: true });
      }
      while (this.next < this.saved.length && this.saved[this.next].at < now + 0.4 && this.decoder.decodeQueueSize < 12 && this.waiting.length < 20) {
        const piece = this.saved[this.next++];
        this.decoder.decode(new this.Chunk({ type: piece.key ? "key" : "delta", timestamp: Math.round(piece.at * 1e6), data: piece.data }));
      }
      let due = null;
      while (this.waiting.length && this.waiting[0].timestamp / 1e6 <= now) { due?.close(); due = this.waiting.shift(); }
      if (due) {
        this.shown = due.timestamp / 1e6;
        this.draw(due);
        due.close();
      }
      // Cut only at a complete frame that has already been decoded.
      let cut = 0;
      for (let i = 0; i < this.next && this.saved[i].at <= oldest; i++) if (this.saved[i].key) cut = i;
      if (cut) { for (const p of this.saved.splice(0, cut)) this.bytes -= p.data.length; this.next -= cut; }
      return this.shown;
    }
  }

  const api = { Picture };
  if (typeof module !== "undefined") module.exports = api;
  else root.StudioPicture = api;
})(globalThis);
