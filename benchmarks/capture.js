class TabAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(4096);
    this.pos = 0;
    this.port.onmessage = () => {
      if (this.pos) this.port.postMessage(this.buffer.slice(0, this.pos));
      this.port.postMessage(null);
      this.done = true;
    };
  }

  process([channels]) {
    if (this.done) return false;
    if (!channels.length) return true;
    for (let i = 0; i < channels[0].length; i++) {
      let value = 0;
      for (const channel of channels) value += channel[i];
      this.buffer[this.pos++] = value / channels.length;
      if (this.pos === this.buffer.length) {
        this.port.postMessage(this.buffer);
        this.pos = 0;
      }
    }
    return true; // Output is silence. The selected tab continues to play normally.
  }
}
registerProcessor("tab-audio", TabAudio);
