// Copies the chosen tab's sound out, block by block. Its own output is silence, so nothing is heard twice.
// `mid` is what both sides share, where dialogue sits. `side` is the difference, kept for the background.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.clear();
    this.port.onmessage = () => { this.done = true; };
  }

  clear() {
    this.mid = new Float32Array(4096);
    this.side = new Float32Array(4096);
    this.pos = 0;
  }

  process([channels]) {
    if (this.done) return false;
    // A quiet source can stop sending blocks. Time goes on, so silence takes their place.
    const left = channels[0], right = channels[1] || left;
    for (let i = 0; i < 128; i++) {
      this.mid[this.pos] = left ? (left[i] + right[i]) / 2 : 0;
      this.side[this.pos++] = left ? (left[i] - right[i]) / 2 : 0;
    }
    if (this.pos === this.mid.length) {
      const { mid, side } = this;
      this.port.postMessage({ frame: currentFrame + 128 - this.pos, mid, side }, [mid.buffer, side.buffer]);
      this.clear();
    }
    return true;
  }
}
registerProcessor("capture", Capture);
