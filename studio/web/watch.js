// The Watch page: picks a source, buffers it and keeps everything together.
(function () {
  "use strict";
  const { call } = StudioApi, { Feed, RATE, HOP } = StudioFeed, { Deck } = StudioDeck, { Picture } = StudioPicture, { Lines, shape } = StudioLines;
  const Sound = MimicastAudio;
  const el = (id) => document.getElementById(id);
  const HANDLE = "mimicast-studio";
  const LAG = { tab: 0.05, file: -0.03 }; // seconds the sound arrives after its picture, measured in Chrome with tests/live.js
  const FULL = 120; // seconds held while paused before a tab has to be let go
  const NAMES = new Intl.DisplayNames(["en"], { type: "language" });
  let show = null;
  let cues = [];
  let offset = null; // video time minus show position, once known
  let ready = false;

  const say = (words, bad = false) => { el("state").textContent = words; el("state").classList.toggle("bad", bad); };
  const clock = (s) => { s = Math.max(0, Math.floor(s)); return `${s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}` : Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const readClock = (words) => /^\d{1,3}(:[0-5]?\d){0,2}(\.\d+)?$/.test(words.trim()) ? words.trim().split(":").reduce((t, p) => t * 60 + Number(p), 0) : NaN;

  // Lets this page recognise itself, so its own output can never be its source.
  navigator.mediaDevices?.setCaptureHandleConfig?.({ handle: HANDLE, permittedOrigins: ["*"] });

  async function chooseTab() {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("This browser can't share a tab. Use Chrome or Edge.");
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: "browser", frameRate: { ideal: 30, max: 30 } },
      audio: { suppressLocalAudioPlayback: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      selfBrowserSurface: "exclude", systemAudio: "exclude", monitorTypeSurfaces: "exclude", surfaceSwitching: "exclude",
    });
    try { check(stream); } catch (error) { stream.getTracks().forEach((t) => t.stop()); throw error; }
    return stream;
  }

  function check(stream) {
    const [video] = stream.getVideoTracks();
    if (video?.getSettings().displaySurface !== "browser") throw new Error("Choose a browser tab, not a window or the whole screen.");
    if (video.getCaptureHandle?.()?.handle === HANDLE) throw new Error("That's the studio itself. It would hear its own dub. Choose the tab with the video.");
    if (!stream.getAudioTracks().length) throw new Error("That tab came without sound. Choose it again and turn on “Also share tab audio”.");
  }

  // Everything one watch holds. `close` lets go of all of it.
  class Show {
    constructor(kind) {
      this.kind = kind;
      this.generation = 0;
      this.context = new AudioContext({ sampleRate: RATE, latencyHint: "interactive" });
      this.deck = new Deck({ context: this.context, delay: Number(el("delay").value), changed: () => paint(), event: (what, line) => mark(what, line) });
      this.deck.background.gain.value = Number(el("background").value);
      const screen = el("screen"), pen = screen.getContext("2d");
      this.picture = new Picture({
        draw: (frame) => {
          if (screen.width !== frame.displayWidth || screen.height !== frame.displayHeight) { screen.width = frame.displayWidth; screen.height = frame.displayHeight; }
          pen.drawImage(frame, 0, 0);
        },
        failed: () => say("The picture can't be kept on this browser. The sound goes on.", true),
      });
      this.lines = new Lines({
        now: () => this.deck.now,
        ask: async (rows) => {
          const reply = await call("/api/captions", { session: this.session, generation: this.generation, cues: rows, source: el("source").value || script(cues) });
          people(reply.people);
          return reply.lines;
        },
        clip: async (line, signal) => {
          const sound = Sound.readWav(new Uint8Array(await call("/api/clip", { session: this.session, generation: this.generation, id: line.id }, { signal })));
          if (!sound) throw new Error("A voice returned unusable sound.");
          return sound;
        },
        place: (line, sound) => this.place(line, sound),
        missed: (line) => this.deck.miss(line),
        known: (lines) => list(lines),
        failed: (error) => say(`${error.message} The original voice plays instead.`, true),
      });
      this.began = performance.now();
      this.last = null; // where the newest block ended, in the show and on the clock
    }

    // The newest position in the show, right now.
    get head() { return this.last ? this.last.at + (this.open ? this.context.currentTime - this.last.time : 0) : this.from || 0; }

    async connect(stream) {
      if (this.context.sampleRate !== RATE) throw new Error("This browser can't work at 44.1 kHz.");
      await this.context.audioWorklet.addModule("/capture.js");
      await this.context.resume();
      const session = await call("/api/open", { target: el("target").value, source: el("source").value });
      if (this.closed) { call("/api/stop", { session: session.session }).catch(() => {}); return false; }
      Object.assign(this, { session: session.session, voices: session.voices });
      this.stream = stream;
      this.feeds(0);
      this.node = new AudioWorkletNode(this.context, "capture", { numberOfInputs: 1, numberOfOutputs: 1 });
      this.node.port.onmessage = ({ data }) => this.block(data);
      this.node.onprocessorerror = () => fail(new Error("Sound capture stopped."));
      const source = this.element ? this.context.createMediaElementSource(this.element) : this.context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      source.connect(this.node).connect(this.context.destination);
      this.open = true;
      this.timer = setInterval(() => this.tick(), 50);
      this.pings = setInterval(() => call("/api/ping", { session: this.session }).catch(fail), 20000);
      const draw = () => { if (this.closed) return; this.draw(); this.frame = requestAnimationFrame(draw); };
      draw();
      return true;
    }

    feeds(start) {
      this.feed?.close();
      const { generation } = this;
      this.last = null;
      this.from = start / RATE;
      this.heard = 0;
      this.feed = new Feed({
        start,
        send: async (at, sound) => {
          const stems = new Float32Array(await call(`/api/window?session=${this.session}&generation=${generation}&start=${at}`, sound));
          if (stems.length !== 2 * HOP) throw new Error("The separated sound came back incomplete.");
          return { dialogue: stems.subarray(0, HOP), background: stems.subarray(HOP) };
        },
        ready: (part) => { if (!this.closed && generation === this.generation) this.part(part); },
        failed: (error) => { if (!this.closed && generation === this.generation && error.status !== 410) fail(error); },
      });
    }

    block({ frame, mid, side }) {
      if (!this.open || this.closed) return;
      this.feed.add(mid, side);
      this.last = { at: this.feed.end / RATE, time: (frame + mid.length) / RATE };
      if (this.element) this.align();
    }

    // A file knows its own time. Captions follow it, however the player started or paused.
    align() {
      const measured = this.element.currentTime - this.head;
      if (offset === null || Math.abs(measured - offset) > 0.15) { offset = this.lines.offset = measured; }
    }

    part({ at, length, dialogue, background, side, heard }) {
      const voice = this.context.createBuffer(1, length, RATE), rest = this.context.createBuffer(2, length, RATE);
      voice.copyToChannel(dialogue.subarray(0, length), 0);
      const left = new Float32Array(length), right = new Float32Array(length);
      for (let i = 0; i < length; i++) { left[i] = background[i] + side[i]; right[i] = background[i] - side[i]; }
      rest.copyToChannel(left, 0);
      rest.copyToChannel(right, 1);
      this.deck.add({ at: at / RATE, seconds: length / RATE, dialogue: voice, background: rest });
      if (this.feed.finished) this.deck.finish();
      this.heard = heard / RATE;
      if (cues.length) { if (offset !== null) this.lines.hear(this.heard, this.feed.final !== null); }
      else if (el("listen").checked) this.lines.request(() => this.hear(this.feed.finished));
    }

    async hear(over) {
      const reply = await call("/api/listen", { session: this.session, generation: this.generation, over });
      people(reply.people);
      if (reply.language && reply.language !== this.spoken) {
        this.spoken = reply.language;
        say(reply.language === el("target").value ? `They're speaking ${NAMES.of(reply.language)}, so their own voices play.` : `They're speaking ${NAMES.of(reply.language)}.`);
      }
      return reply.lines;
    }

    place(line, sound) {
      const { samples, rate, cut } = shape(Sound, sound, line.room);
      if (!samples.length) return this.deck.miss(line);
      const buffer = this.context.createBuffer(1, samples.length, rate);
      buffer.copyToChannel(samples, 0);
      if (cut > 0) this.cuts = (this.cuts || 0) + 1;
      this.first ??= performance.now() - this.began;
      this.deck.line({ id: line.id, start: line.start, end: line.end, who: line.who, length: buffer.duration, buffer });
    }

    async frames(track) {
      if (!track) return;
      if (typeof MediaStreamTrackProcessor === "undefined" || typeof VideoEncoder === "undefined") {
        say("This browser can't delay a picture, so only the sound plays. Use Chrome or Edge.", true);
        return;
      }
      const reader = this.reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ done: true }));
        if (done || this.closed) { value?.close(); return; }
        if (this.open && this.last) this.picture.add(value, Math.max(this.from, this.head + LAG[this.kind]));
        else value.close();
      }
    }

    draw() {
      // What's heard now left the page a moment ago.
      const now = this.deck.now - (this.deck.playing ? this.context.outputLatency || 0 : 0);
      this.picture.show(now, this.deck.oldest);
    }

    tick() {
      this.deck.tick(this.head);
      if (this.open && this.head - this.deck.now > FULL) {
        this.end("It was paused for too long to keep more. Press Play for the rest of what's here.");
      } else if (this.open && !this.quiet && this.head - this.from > 10 && this.feed.peak < 1e-4) {
        this.quiet = true;
        say("No sound is arriving. Is the video playing? Some sites don't allow their sound to be shared.", true);
      } else if (this.quiet && this.feed.peak >= 1e-4) { this.quiet = false; say(""); }
      paint();
    }

    // The source is over, but what's buffered still plays.
    end(words = "The source has ended. Playing what's left.") {
      if (!this.open) return;
      this.last = { at: this.feed.end / RATE, time: 0 };
      this.open = false;
      this.feed.finish();
      if (this.feed.finished) this.deck.finish();
      if (!this.element) this.release(); // a file can still be played from an earlier point
      say(words);
    }

    release() {
      this.node?.port.postMessage(null);
      this.reader?.cancel().catch(() => {});
      this.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    }

    pause() {
      this.deck.pause();
      if (this.element && this.open) { this.open = false; this.element.pause(); this.last = { at: this.feed.end / RATE, time: 0 }; this.idle = true; }
    }

    async resume() {
      this.deck.resume(this.head);
      if (this.idle) { this.idle = false; await this.element.play(); this.last = null; this.from = this.feed.end / RATE; this.open = true; }
    }

    // `to` is a position in the show, or for a file any time in it.
    async jump(to) {
      if (this.edits) await this.edits;
      if (this.closed) return;
      const at = this.element ? to - (offset || 0) : to;
      if (at >= this.deck.oldest && at <= this.deck.edge - 0.3) {
        this.picture.seek(this.deck.seek(at));
        this.lines.retry((id) => this.deck.clips.has(id));
        return;
      }
      if (!this.element) return;
      const generation = ++this.generation;
      const start = Math.round(to * RATE);
      this.open = false;
      this.feed.close();
      this.lines.reset();
      this.deck.clear(start / RATE);
      this.picture.clear();
      this.jumped = performance.now();
      offset = null;
      this.element.pause();
      this.element.currentTime = to;
      await Promise.all([call("/api/jump", { session: this.session, generation, start }), new Promise((done) => this.element.addEventListener("seeked", done, { once: true }))]);
      if (this.closed || generation !== this.generation) return;
      this.feeds(start);
      this.idle = false;
      await this.element.play();
      if (generation === this.generation && !this.closed) this.open = true;
    }

    close() {
      this.closed = true;
      this.open = false;
      clearInterval(this.timer);
      clearInterval(this.pings);
      cancelAnimationFrame(this.frame);
      this.release();
      this.feed?.close();
      this.lines.reset();
      this.deck.clear(0);
      this.picture.clear();
      if (this.element) { this.element.pause(); URL.revokeObjectURL(this.element.src); this.element.removeAttribute("src"); this.element.load(); }
      if (this.context.state !== "closed") this.context.close();
      if (this.session) call("/api/stop", { session: this.session }, { keepalive: true }).catch(() => {});
    }
  }

  // ---- the page ----

  function options(select, entries, chosen) {
    select.replaceChildren(...entries.map(([value, words]) => new Option(words, value, false, value === chosen)));
  }

  function people(rows) {
    if (!show || !rows.length) return;
    const voices = Object.entries(show.voices);
    const key = JSON.stringify(rows);
    if (show.peopleKey === key) return;
    show.peopleKey = key;
    show.people = rows;
    el("people").replaceChildren(...rows.map(({ who, voice }) => {
      const row = document.createElement("label"), name = document.createElement("span"), select = document.createElement("select");
      name.textContent = nameOf(who);
      options(select, voices, voice);
      select.onchange = () => cast({ who, voice: select.value }, (l) => l.who === who);
      row.append(name, select);
      return row;
    }));
    for (const select of el("lines").querySelectorAll("select")) speakers(select, select.dataset.who);
  }

  const nameOf = (who) => (who ? who.replace(/^voice-(\d+)$/, "Speaker $1") : "Not sure");

  function speakers(select, who) {
    select.dataset.who = who;
    options(select, [...(who ? [] : [["", "Not sure"]]), ...(show.people || []).map((p) => [p.who, nameOf(p.who)]), ["+", "Someone new"]], who);
  }

  function cast(change, match) {
    const mine = show, { generation } = mine;
    const current = () => mine === show && generation === mine.generation;
    // Save in click order, including when a viewer corrects a line and immediately rewinds.
    mine.edits = (mine.edits || Promise.resolve()).then(async () => {
      if (!current()) return;
      const view = await call("/api/cast", { session: mine.session, generation, ...change });
      if (!current()) return;
      people(view.people);
      mine.lines.recast(mine.deck, match);
    }).catch((error) => { if (current()) say(error.message, true); });
  }

  function list(lines) {
    for (const line of lines) {
      const row = document.createElement("li"), at = document.createElement("span"), words = document.createElement("span"), select = document.createElement("select");
      row.dataset.id = line.id;
      at.textContent = clock(line.start + (offset || 0));
      words.textContent = line.text;
      select.setAttribute("aria-label", "Who says this");
      speakers(select, line.who || "");
      select.onchange = () => {
        const who = select.value === "+" ? `Speaker ${(show.people || []).length + 1}` : select.value;
        line.who = who;
        select.dataset.who = who;
        cast({ id: line.id, who }, (l) => l.id === line.id);
      };
      row.append(at, words, select);
      el("lines").append(row);
    }
    while (el("lines").children.length > 60) el("lines").firstChild.remove();
  }

  function mark(what, line) {
    if (what !== "started") return;
    for (const row of el("lines").children) row.classList.toggle("now", row.dataset.id === line.id);
  }

  const WORDS = { buffering: "Buffering", paused: "Paused", ended: "Finished" };
  function paint() {
    if (!show) return;
    const { deck } = show;
    el("wait").hidden = deck.playing;
    const left = deck.began ? 0 : Math.max(0, deck.delay - (show.head - deck.held));
    el("wait").textContent = WORDS[deck.state] + (deck.state === "buffering" && left ? ` · ${Math.ceil(left)} s` : "");
    el("play").textContent = deck.state === "paused" ? "Play" : "Pause";
    el("play").disabled = deck.state === "ended";
    const by = show.element ? offset || 0 : 0, slider = el("seek");
    slider.min = show.element ? 0 : deck.oldest;
    slider.max = show.element ? show.element.duration || 0 : Math.max(deck.oldest, deck.edge);
    if (!slider.matches(":active")) slider.value = deck.now + by;
    el("time").textContent = clock(deck.now + (offset || 0));
    const { started, missed, waits, late } = deck.stats;
    el("stats").textContent = `${(show.head - deck.now).toFixed(1)} s behind the source. ${started} lines started, ${missed} missed, ${show.cuts || 0} shortened, ${show.lines.stale} dropped after a jump, ${waits} waits. `
      + `Latest start ${Math.round(1000 * Math.max(0, ...late))} ms. First line ready ${show.first ? `${(show.first / 1000).toFixed(1)} s after the source opened` : "not yet"}.`;
  }

  function stop(words = "Stopped. Nothing was kept.", bad = false) {
    show?.close();
    show = globalThis.studioShow = null;
    offset = null;
    el("screen").getContext("2d").clearRect(0, 0, el("screen").width, el("screen").height);
    el("cover").hidden = false;
    el("controls").hidden = el("wait").hidden = el("clock").hidden = true;
    el("people").innerHTML = "<p>Speakers appear here once they've been heard.</p>";
    el("lines").replaceChildren();
    for (const id of ["target", "source", "delay"]) el(id).disabled = false;
    el("tab").disabled = el("file").disabled = !ready;
    say(words, bad);
  }

  function fail(error) { if (show) stop(error.message, true); }

  async function start(kind, open) {
    el("tab").disabled = el("file").disabled = true;
    let mine;
    try {
      say(kind === "tab" ? "Choose the tab with the video, with its sound." : "Opening the file…");
      const got = await open();
      mine = show = globalThis.studioShow = new Show(kind);
      mine.element = got.element;
      for (const id of ["target", "source", "delay"]) el(id).disabled = true;
      if (!(await mine.connect(got.stream))) return;
      for (const track of got.stream.getTracks()) if (kind === "tab") track.onended = () => mine === show && mine.end("Sharing has stopped. Playing what's left.");
      if (got.element) { got.element.onended = () => mine.end(); await got.element.play(); }
      if (cues.length) mine.lines.load(cues, 0);
      mine.frames(got.stream.getVideoTracks()[0]);
      el("cover").hidden = true;
      el("controls").hidden = false;
      captionsNote();
      paint();
    } catch (error) {
      if (mine && mine !== show) return;
      stop(error.name === "NotAllowedError" ? "No tab was shared." : error.message, true);
    }
  }

  function captionsNote() {
    const needs = show?.kind === "tab" && cues.length > 0;
    el("clock").hidden = !needs;
    if (needs && offset === null) say("Type the time the tab's video shows, then press Set, so the captions line up.");
    else say(cues.length ? "" : el("listen").checked ? "No captions, so I'm listening for the dialogue." : "No captions loaded, so you'll hear the original voices.");
  }

  // A caption file doesn't name its language. Its letters usually do.
  function script(rows) {
    const words = rows.slice(0, 200).map((c) => c.text).join("");
    for (const [code, letters] of [["ko", /\p{Script=Hangul}/u], ["ja", /[ぁ-ヿ]/u], ["zh", /\p{Script=Han}/u], ["hi", /\p{Script=Devanagari}/u]]) if (letters.test(words)) return code;
    return "en";
  }

  // Lines after this moment are asked for again at their new places.
  function realign(value) {
    offset = value;
    for (const id of [...show.deck.clips.keys()]) if (show.deck.clips.get(id).start > show.deck.now) show.deck.drop(id);
    show.lines.load(cues, offset);
    if (show.heard) show.lines.hear(show.heard);
  }

  el("tab").onclick = () => start("tab", async () => ({ stream: await chooseTab() }));
  el("file").onclick = () => el("video").click();
  el("video").onchange = () => {
    const [file] = el("video").files;
    el("video").value = "";
    if (file) start("file", () => openFile(file));
  };

  async function openFile(file) {
    const element = document.createElement("video");
    element.playsInline = true;
    element.src = URL.createObjectURL(file);
    await new Promise((done, bad) => {
      element.onloadeddata = done;
      element.onerror = () => bad(new Error("This browser can't play that file."));
    });
    element.onerror = null;
    const stream = element.captureStream();
    return { element, stream };
  }

  el("captions").onchange = async () => {
    const [file] = el("captions").files;
    if (file && file.size > 5e6) return say("That caption file is too large.", true);
    cues = file ? MimicastCaptions.parse(await file.text()) : [];
    if (file && !cues.length) say("No timed captions in that file. Use .srt or .vtt.", true);
    else if (show) { if (offset !== null || show.kind === "file") realign(offset || 0); captionsNote(); }
    else if (file) say(`${cues.length} captions ready.`);
  };
  el("set").onclick = () => {
    const at = readClock(el("at").value);
    if (!show || Number.isNaN(at)) return say("Type a time like 6:39.", true);
    realign(at - show.head);
    say("");
  };
  el("earlier").onclick = () => show && offset !== null && realign(offset + 0.5);
  el("later").onclick = () => show && offset !== null && realign(offset - 0.5);
  el("setup").onsubmit = (e) => e.preventDefault();
  el("play").onclick = () => show && (show.deck.state === "paused" ? show.resume() : show.pause());
  el("back").onclick = () => show?.jump(show.deck.now - 5 + (show.element ? offset || 0 : 0)).catch(fail);
  el("seek").onchange = () => show?.jump(Number(el("seek").value)).catch(fail);
  el("background").oninput = () => { if (show) show.deck.background.gain.value = Number(el("background").value); };
  el("stop").onclick = () => stop();
  addEventListener("pagehide", () => show && stop());

  (async function begin() {
    for (;;) {
      try {
        const status = await call("/api/status");
        if (status.error) return say(status.error, true);
        if (status.ready) {
          options(el("target"), status.languages.map((c) => [c, NAMES.of(c)]), "en");
          options(el("source"), [["", "Find out"], ...["ja", "ko", "en", "hi", ...status.languages].filter((c, i, all) => all.indexOf(c) === i).map((c) => [c, NAMES.of(c)])], "");
          ready = true;
          el("tab").disabled = el("file").disabled = false;
          return say("Ready.");
        }
      } catch (error) { return say(error.message, true); }
      await new Promise((r) => setTimeout(r, 700));
    }
  })();
})();
