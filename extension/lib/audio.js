// Sound maths only, so it can be tested without a browser. Samples are mono Float32Arrays.
(function (root) {
  "use strict";

  // Reads a 16-bit PCM WAV into one channel. Returns null for anything else, so the browser can try instead.
  function readWav(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const name = (at) => String.fromCharCode(...bytes.subarray(at, at + 4));
    if (bytes.length < 44 || name(0) !== "RIFF" || name(8) !== "WAVE") return null;
    let format = null;
    for (let at = 12; at + 8 <= bytes.length;) {
      const size = view.getUint32(at + 4, true);
      if (name(at) === "fmt ") {
        format = { kind: view.getUint16(at + 8, true), channels: view.getUint16(at + 10, true), rate: view.getUint32(at + 12, true), bits: view.getUint16(at + 22, true) };
      } else if (name(at) === "data") {
        if (!format || format.kind !== 1 || format.bits !== 16 || !format.channels) return null;
        const step = 2 * format.channels;
        const count = Math.floor(Math.min(size, bytes.length - at - 8) / step);
        const samples = new Float32Array(count);
        for (let i = 0; i < count; i++) samples[i] = view.getInt16(at + 8 + i * step, true) / 32768;
        return { samples, rate: format.rate };
      }
      at += 8 + size + (size % 2);
    }
    return null;
  }

  // Generated clips start and end with a little silence. Without cutting it, every line sounds late.
  function trim(samples, rate) {
    const step = Math.max(1, Math.round(rate * 0.01));
    const loud = (from) => {
      let peak = 0;
      for (let i = from; i < Math.min(from + step, samples.length); i++) peak = Math.max(peak, Math.abs(samples[i]));
      return peak > 0.012;
    };
    let first = 0;
    while (first < samples.length && !loud(first)) first += step;
    if (first >= samples.length) return samples.subarray(0, 0);
    let last = samples.length - step;
    while (last > first && !loud(last)) last -= step;
    const from = Math.max(0, first - Math.round(rate * 0.02));
    const to = Math.min(samples.length, last + step + Math.round(rate * 0.06));
    return samples.subarray(from, to);
  }

  // Changes the speed and keeps the pitch (WSOLA): overlapping 30 ms pieces, each nudged to where it lines up best.
  function stretch(samples, rate, speed) {
    if (Math.abs(speed - 1) < 0.01 || samples.length < rate * 0.1) return samples;
    const size = 2 * Math.round(rate * 0.015);
    const hop = size / 2;
    const reach = Math.round(rate * 0.008);
    const out = new Float32Array(Math.ceil(samples.length / speed) + size);
    const fade = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
    out.set(samples.subarray(0, hop));
    let previous = 0;
    let written = 0;
    for (let at = 0; ; at += hop) {
      const ideal = Math.round(at * speed);
      let best = ideal;
      if (at > 0) {
        // The natural continuation of the last piece; find the spot near `ideal` that sounds most like it.
        const target = previous + hop;
        let top = -Infinity;
        for (let shift = -reach; shift <= reach; shift += 2) {
          const from = ideal + shift;
          if (from < 0 || from + size > samples.length || target + hop > samples.length) continue;
          let match = 0;
          let energy = 1e-9;
          for (let i = 0; i < hop; i += 4) {
            match += samples[from + i] * samples[target + i];
            energy += samples[from + i] * samples[from + i];
          }
          const score = match / Math.sqrt(energy);
          if (score > top) { top = score; best = from; }
        }
      }
      if (best + size > samples.length || at + size > out.length) break;
      for (let i = 0; i < size; i++) {
        if (at === 0 && i < hop) continue;
        out[at + i] += samples[best + i] * fade[i];
      }
      previous = best;
      written = at + size;
    }
    return out.subarray(0, written || samples.length);
  }

  // How a line of `length` seconds fits before the next one is due.
  // Speeds up to `most`, and says how many seconds still have to be cut.
  function fit(length, room, most) {
    if (length <= room) return { speed: 1, cut: 0 };
    const speed = Math.min(most, length / room);
    return { speed, cut: Math.max(0, length / speed - room) };
  }

  // Parts may come from voices with different sample rates.
  function sequence(clips, gap) {
    if (clips.length === 1) return clips[0];
    const rate = Math.max(...clips.map((clip) => clip.rate));
    const pause = Math.round(gap * rate);
    const sizes = clips.map((clip) => Math.round(clip.samples.length * rate / clip.rate));
    const samples = new Float32Array(sizes.reduce((n, size) => n + size, pause * (clips.length - 1)));
    let at = 0;
    for (const [i, clip] of clips.entries()) {
      const input = clip.samples;
      if (clip.rate === rate) samples.set(input, at);
      else {
        for (let j = 0; j < sizes[i]; j++) {
          const pos = j * clip.rate / rate, left = Math.floor(pos);
          const right = Math.min(left + 1, input.length - 1);
          samples[at + j] = input[left] + (input[right] - input[left]) * (pos - left);
        }
      }
      at += sizes[i] + pause;
    }
    return { samples, rate };
  }

  const api = { readWav, trim, stretch, fit, sequence };
  if (typeof module !== "undefined") module.exports = api;
  else root.MimicastAudio = api;
})(globalThis);
