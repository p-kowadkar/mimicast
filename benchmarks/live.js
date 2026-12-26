"use strict";

const RATE = 44100;
const WINDOW = 6 * RATE;
const HOP = WINDOW / 2;

async function post(path, samples) {
  const response = await fetch(path, {
    method: "POST", headers: {"Content-Type": "application/octet-stream"}, body: samples
  });
  if (response.status === 409) throw Error("The analyzer is busy. Close other benchmark sessions and retry.");
  if (!response.ok) throw Error("Local analysis failed. Check the benchmark server.");
  return response;
}

async function separate(samples) {
  const response = await post("/window", samples);
  return {audio: new Float32Array(await response.arrayBuffer()), seconds: Number(response.headers.get("X-Seconds"))};
}

// Run one request at a time, including on devices slower than the three-second hop.
class Recording {
  constructor(limit, split = separate) {
    this.split = split;
    this.original = new Float32Array(limit * RATE);
    this.dialogue = new Float32Array(limit * RATE);
    this.background = new Float32Array(limit * RATE);
    this.n = this.next = this.seconds = 0;
    this.pending = Promise.resolve();
    this.started = performance.now();
  }

  append(data) {
    const count = Math.min(data.length, this.original.length - this.n);
    this.original.set(data.subarray(0, count), this.n);
    this.n += count;
    while (this.next + WINDOW <= this.n) this.queue(WINDOW);
    return this.n === this.original.length;
  }

  queue(length) {
    const start = this.next;
    this.next += HOP;
    this.pending = this.pending.then(async () => {
      if (this.error) return;
      const input = new Float32Array(WINDOW);
      input.set(this.original.subarray(start, start + length));
      const {audio, seconds} = await this.split(input);
      if (audio.length !== WINDOW * 2) throw Error("Incomplete separation result.");
      this.first ??= (performance.now() - this.started) / 1000;
      this.seconds += seconds;
      for (let i = 0; i < length; i++) {
        const weight = start && i < HOP ? 0.5 : 1;
        this.dialogue[start+i] = (this.dialogue[start+i] + audio[i]) * weight;
        this.background[start+i] = (this.background[start+i] + audio[WINDOW+i]) * weight;
      }
    }).catch(error => { this.error = error; });
  }

  async finish() {
    if (this.n && (!this.next || this.n > this.next + HOP)) this.queue(this.n - this.next);
    await this.pending;
    if (this.error) throw this.error;
    return [this.original, this.dialogue, this.background].map(data => data.subarray(0, this.n));
  }
}

function wav(samples) {
  const bytes = new DataView(new ArrayBuffer(44 + samples.length * 2));
  function write(offset, word) {
    for (let i = 0; i < word.length; i++) bytes.setUint8(offset + i, word.charCodeAt(i));
  }
  write(0, "RIFF");
  bytes.setUint32(4, bytes.byteLength - 8, true);
  write(8, "WAVEfmt ");
  bytes.setUint32(16, 16, true);
  bytes.setUint16(20, 1, true);
  bytes.setUint16(22, 1, true);
  bytes.setUint32(24, RATE, true);
  bytes.setUint32(28, 2 * RATE, true);
  bytes.setUint16(32, 2, true);
  bytes.setUint16(34, 16, true);
  write(36, "data");
  bytes.setUint32(40, samples.length * 2, true);
  samples.forEach((x, i) => bytes.setInt16(44 + 2*i, Math.max(-1, Math.min(1, x)) * 32767, true));
  return new Blob([bytes], {type: "audio/wav"});
}

function mount() {
  const el = id => document.getElementById(id);
  const status = text => { el("state").textContent = text; };
  const urls = [];
  let reports = {};

  function clear() {
    for (const player of el("players").querySelectorAll("audio")) {
      player.pause();
      player.removeAttribute("src");
      player.load();
    }
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
    reports = {};
    el("players").replaceChildren();
    el("turns").replaceChildren();
    el("deadlines").replaceChildren();
    el("timing").hidden = true;
    el("metrics").textContent = el("summary").textContent = "";
    el("results").hidden = el("clear").disabled = true;
    el("progress").value = 0;
    status("Waiting for a tab");
  }

  function showTurns() {
    const report = reports[el("view").value];
    if (!report) return;
    el("summary").textContent = report.turns.length + " segments · WeSpeaker " + report.speakers +
      " groups (" + report.diarize_s + " s) · Character " + report.characters + " groups (" +
      report.character_s + " s) · emotion analysis " + report.emotion_s + " s";
    el("turns").replaceChildren();
    for (const t of report.turns) {
      const row = el("turns").insertRow();
      const group = t.character == null ? "?" : t.character + 1;
      for (const value of [t.start.toFixed(2) + " to " + t.end.toFixed(2), t.speaker + 1, group, t.language, t.emotion, t.event, t.dbfs]) {
        row.insertCell().textContent = value;
      }
    }
  }

  function showTiming(run, turns) {
    for (const [key, label] of [["speaker", "WeSpeaker"], ["character", "Character"]]) {
      for (const ms of [0, 1500, 3000]) {
        const r = compareWindows(run.windows, turns, turns, key, ms);
        const {p50, p95, n} = r.firstDecision;
        const row = el("deadlines").insertRow();
        for (const value of [label, ms / 1000 + " s", r.available + " / " + r.boundaries,
          r.comparable ? r.revised + " / " + r.comparable : "N/A",
          n ? p50 + " / " + p95 + " ms (n=" + n + ")" : "N/A"]) {
          row.insertCell().textContent = value;
        }
      }
    }
    el("timing").hidden = false;
  }

  function players(tracks) {
    tracks.forEach((data, i) => {
      const label = document.createElement("label");
      label.textContent = ["Original mix", "Dialogue", "Background"][i];
      const player = document.createElement("audio");
      player.controls = true;
      player.src = URL.createObjectURL(wav(data));
      urls.push(player.src);
      player.onplay = () => {
        for (const other of el("players").querySelectorAll("audio")) if (other !== player) other.pause();
      };
      label.append(player);
      el("players").append(label);
    });
  }

  el("clear").onclick = clear;
  el("view").onchange = showTurns;
  el("start").onclick = async () => {
    clear();
    el("start").disabled = el("limit").disabled = el("rolling").disabled = true;
    const rolling = el("rolling").checked;
    const analyze = async samples => (await post("/turns", samples)).json();
    const limit = Number(el("limit").value);
    el("progress").max = limit;
    let stream, context, node, timer, run;
    function release() {
      clearTimeout(timer);
      el("stop").disabled = true;
      el("stop").onclick = null;
      window.removeEventListener("pagehide", release);
      if (node) {
        node.port.onmessage = null;
        node.disconnect();
        node = null;
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          track.onended = null;
          track.stop();
        }
        stream = null;
      }
      if (context && context.state !== "closed") context.close();
      context = null;
    }
    window.addEventListener("pagehide", release);
    try {
      if (!navigator.mediaDevices?.getDisplayMedia) throw Error("Use a browser with tab audio sharing.");
      status("Select a browser tab and include tab audio.");
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {displaySurface: "browser"}, audio: {suppressLocalAudioPlayback: false},
        systemAudio: "exclude", monitorTypeSurfaces: "exclude", selfBrowserSurface: "exclude",
        surfaceSwitching: "exclude"
      });
      const [video] = stream.getVideoTracks();
      if (video?.getSettings().displaySurface !== "browser" || !stream.getAudioTracks().length) {
        throw Error("Select a tab and enable Share tab audio.");
      }
      video.enabled = false;
      context = new AudioContext({sampleRate: RATE});
      if (context.sampleRate !== RATE) throw Error("Capture needs a 44.1 kHz audio context.");
      await context.audioWorklet.addModule("/capture.js");
      await context.resume();
      node = new AudioWorkletNode(context, "tab-audio");
      const source = context.createMediaStreamSource(stream);
      run = rolling ? new Rolling(limit, RATE, analyze) : new Recording(limit);
      await new Promise((resolve, reject) => {
        let stopping = false;
        function stop() {
          if (stopping) return;
          stopping = el("stop").disabled = true;
          clearTimeout(timer);
          node.port.postMessage("flush");
          timer = setTimeout(resolve, 500);
        }
        node.onprocessorerror = () => reject(Error("Audio processing stopped."));
        node.port.onmessage = ({data}) => {
          if (!data) return resolve();
          if (run.error) return reject(run.error);
          const full = run.append(data);
          el("progress").value = run.n / RATE;
          status("Listening · " + (run.n / RATE).toFixed(1) + " s of " + limit + " s" +
            (rolling ? " · " + run.windows.length + " windows analyzed" : ""));
          if (full) stop();
        };
        el("stop").onclick = stop;
        el("stop").disabled = false;
        for (const track of stream.getTracks()) track.onended = stop;
        timer = setTimeout(stop, (limit + 2) * 1000);
        source.connect(node).connect(context.destination);
      });
      release();
      const stopped = performance.now();
      status(rolling ? "Comparing early decisions with the full recording…" : "Finishing dialogue separation…");
      const tracks = await run.finish();
      if (!tracks[0].some(x => Math.abs(x) > 0.00001)) {
        throw Error("No audible signal. Check playback and tab audio sharing. Some players restrict capture.");
      }
      players(tracks);
      el("view").parentElement.hidden = rolling;
      el("track-heading").textContent = rolling ? "Original mix" : "Check the separation";
      el("results").hidden = false;
      el("metrics").textContent = (run.n / RATE).toFixed(1) + " s captured · ";
      if (rolling) {
        el("metrics").textContent += run.windows.length + " windows analyzed · " + run.skipped + " skipped";
      } else {
        el("metrics").textContent += "first block ready in " + run.first.toFixed(2) +
          " s · separator compute " + run.seconds.toFixed(2) + " s";
        status("Comparing speakers and emotion with and without the background…");
        reports.dialogue = await analyze(tracks[1]);
      }
      reports.original = await analyze(tracks[0]);
      if (rolling) showTiming(run, reports.original.turns);
      el("metrics").textContent += " · " + reports.original.device.toUpperCase() + " · process peak " +
        reports.original.peak_rss_mib + " MiB · results " + ((performance.now()-stopped)/1000).toFixed(2) + " s after capture";
      el("view").value = rolling ? "original" : "dialogue";
      showTurns();
      status(rolling ? "Done. Review the timing of speaker changes below." : "Done. Compare the three tracks below.");
    } catch (error) {
      status(error.name === "NotAllowedError" ? "Tab sharing was cancelled or blocked." : error.message);
    } finally {
      release();
      if (run) await run.pending;
      el("start").disabled = el("limit").disabled = el("rolling").disabled = false;
      el("clear").disabled = el("results").hidden;
    }
  };
}

if (typeof module !== "undefined") module.exports = {Recording, RATE, WINDOW, HOP, wav, mount};
else mount();
