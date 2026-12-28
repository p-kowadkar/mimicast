// The finished sound, and the finished frames encoded in the page. The server only joins them.
(function (root) {
  "use strict";
  const { FPS } = StudioMotion;
  const RATE = 48000;

  // One track with every voice in its place.
  async function mix(plan, clip) {
    const context = new OfflineAudioContext(1, plan.frames * RATE / FPS, RATE);
    for (const { id, start } of plan.shots.flatMap((s) => s.lines)) {
      const { samples, rate } = clip(id), buffer = context.createBuffer(1, samples.length, rate), source = context.createBufferSource();
      buffer.copyToChannel(samples, 0);
      source.buffer = buffer;
      source.connect(context.destination);
      source.start(start);
    }
    return context.startRendering();
  }

  // `draw(pen, frame)` paints one frame. Returns the MP4.
  async function save({ plan, sound, stage: [width, height], draw, progress, signal }) {
    const config = { codec: "avc1.640028", width, height, framerate: FPS, bitrate: 8e6, avc: { format: "annexb" } };
    if (typeof VideoEncoder === "undefined" || !(await VideoEncoder.isConfigSupported(config)).supported) throw new Error("This browser can't make an H.264 video. Use Chrome or Edge.");
    const canvas = new OffscreenCanvas(width, height), pen = canvas.getContext("2d", { alpha: false });
    const parts = [];
    let broken = null, last = -1;
    const encoder = new VideoEncoder({
      output: (chunk) => {
        if (chunk.timestamp <= last) broken = new Error("The browser returned frames out of order.");
        last = chunk.timestamp;
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        parts.push(bytes);
      },
      error: (error) => { broken = error; },
    });
    try {
      encoder.configure(config);
      for (let i = 0; i < plan.frames; i++) {
        draw(pen, i);
        const frame = new VideoFrame(canvas, { timestamp: Math.round(i * 1e6 / FPS), duration: Math.round(1e6 / FPS) });
        encoder.encode(frame, { keyFrame: i % (2 * FPS) === 0 });
        frame.close();
        do {
          signal.throwIfAborted();
          if (broken) throw broken;
          if (i % 10 === 0 || encoder.encodeQueueSize > 8) await new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });
        } while (encoder.encodeQueueSize > 8);
        if (i % 10 === 0) progress(i / plan.frames);
      }
      await encoder.flush();
      if (broken) throw broken;
      if (parts.length !== plan.frames) throw new Error("The browser lost some frames. Try again.");
    } finally { if (encoder.state !== "closed") encoder.close(); }
    signal.throwIfAborted();
    const samples = sound.getChannelData(0), pcm = new Int16Array(samples.length);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.max(-1, Math.min(1, samples[i])) * 32767;
    progress(1);
    return new Blob([await StudioApi.call(`/api/comic/film?frames=${plan.frames}`, new Blob([pcm, ...parts]), { signal })], { type: "video/mp4" });
  }

  root.StudioFilm = { mix, save };
})(globalThis);
