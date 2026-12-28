// The manga page: review panels, words and speakers, then preview and save the same video.
(function () {
  "use strict";
  const { call } = StudioApi, { split, order, bubbles, check, MOTIONS } = StudioPanels, { FPS, STAGES, camera, plan, at } = StudioMotion, { mix, save } = StudioFilm;
  const Sound = MimicastAudio;
  const el = (id) => document.getElementById(id);
  const NAMES = new Intl.DisplayNames(["en"], { type: "language" });
  const MOVES = { auto: "Choose for me", still: "Hold still", in: "Move in", out: "Move out", across: "Slide across", down: "Slide down" };
  const LONGEST = 600, AT_ONCE = 3;

  // { image, rect, motion, seconds, focus, lines: [{ id, who, mood, text, words: { en: { text, of } } }] }
  let panels = [];
  let images = []; // { bitmap, blob, blur }
  let people = []; // names, in the order they were added, which decides their voices
  let voices = {}; // chosen voices by language, then person
  let about = null;
  let serial = 0;
  let edits = 0; // anything made for an older count is thrown away
  let dirty = false;
  let made = null; // { edits, plan, sound, says }
  let clips = new Map();
  let player = null;
  let busy = null; // the AbortController of whatever is being prepared or saved

  const say = (words, bad = false) => { el("state").textContent = words; el("state").classList.toggle("bad", bad); };
  const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const make = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
  const pick = (entries, chosen, change, label) => { const s = make("select", { onchange: () => change(s.value), ariaLabel: label }); s.append(...entries.map(([v, t]) => new Option(t, v, false, v === chosen))); return s; };
  const stage = () => STAGES[el("shape").value];
  const spoken = (line) => (el("source").value === el("target").value ? line.text : line.words[el("target").value]?.text || "").trim();
  const box = (p) => { const { bitmap } = images[p.image]; return { w: p.rect.w * bitmap.width, h: p.rect.h * bitmap.height }; };

  function changed() {
    edits++;
    dirty = true;
    busy?.abort();
    halt();
    made = null;
    const open = panels.flatMap((p) => p.lines).filter((l) => l.text.trim() && !l.who).length;
    el("count").textContent = panels.length ? `${panels.length}${open ? ` · ${open} ${open === 1 ? "line has" : "lines have"} no speaker yet` : ""}` : "";
    el("play").disabled = el("keep").disabled = !panels.length;
    el("film").disabled = !panels.length || !about?.video;
    el("cover").hidden = panels.length > 0;
    still();
  }

  // ---- pages in ----

  async function picture(blob) {
    const bitmap = await createImageBitmap(blob).catch(() => { throw new Error("One of those files isn't a picture this browser can open."); });
    if (bitmap.width * bitmap.height > 8e7) throw new Error("One of those pictures is too large. Keep each under 80 megapixels.");
    images.push({ bitmap, blob });
    return images.length - 1;
  }

  function pixels({ bitmap }) {
    const scale = Math.min(1, 700 / bitmap.width, Math.sqrt(8e6 / (bitmap.width * bitmap.height)));
    const pen = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale))).getContext("2d", { willReadFrequently: true });
    pen.fillStyle = "#fff";
    pen.fillRect(0, 0, pen.canvas.width, pen.canvas.height);
    pen.imageSmoothingQuality = "high";
    pen.drawImage(bitmap, 0, 0, pen.canvas.width, pen.canvas.height);
    return pen.getImageData(0, 0, pen.canvas.width, pen.canvas.height);
  }

  const fresh = (image, rect) => ({ id: `p${++serial}`, image, rect, motion: "auto", seconds: null, focus: { x: 0.5, y: 0.5 }, lines: [] });
  const line = (text = "", who = "") => ({ id: `l${++serial}`, who, mood: "neutral", text, words: {} });

  async function add(files) {
    const rtl = el("rtl").checked, found = [];
    const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const file of sorted) {
      say(`Finding panels in ${file.name}…`);
      const image = await picture(file);
      for (const rect of split(pixels(images[image]), rtl)) found.push(fresh(image, rect));
    }
    panels.push(...found);
    changed();
    list();
    if (el("read").checked) await read(found);
    else say(`${found.length} panels added. Check their order.`);
  }

  async function read(rows) {
    const source = el("source").value;
    for (const [i, panel] of rows.entries()) {
      say(`Reading panel ${i + 1} of ${rows.length}…`);
      const { bitmap } = images[panel.image], { x, y } = panel.rect, { w, h } = box(panel);
      const scale = Math.min(3, Math.max(1, 1400 / Math.max(w, h)), 4000 / Math.max(w, h)); // small lettering reads better enlarged
      const canvas = new OffscreenCanvas(Math.round(w * scale), Math.round(h * scale)), pen = canvas.getContext("2d");
      pen.fillStyle = "#fff";
      pen.fillRect(0, 0, canvas.width, canvas.height);
      pen.imageSmoothingQuality = "high";
      pen.drawImage(bitmap, x * bitmap.width, y * bitmap.height, w, h, 0, 0, canvas.width, canvas.height);
      const { words } = await call(`/api/comic/read?language=${source}`, await canvas.convertToBlob({ type: "image/png" }));
      if (!panels.includes(panel) || panel.lines.length) continue; // the viewer got there first
      panel.lines = bubbles(words, el("rtl").checked, w / h).map((b) => line(b.text.slice(0, 500)));
      changed();
      list();
    }
    say("Check the order, the words and who says them. Reading makes mistakes.");
  }

  // ---- review ----

  function list() {
    const held = document.activeElement?.dataset.key;
    el("panels").replaceChildren(...(panels.length ? panels.map(card) : [make("li", { className: "none", textContent: "No panels yet." })]));
    if (held) el("panels").querySelector(`[data-key="${held}"]`)?.focus();
  }

  function card(panel, index) {
    const act = (text, title, work, disabled = false) => {
      const button = make("button", { type: "button", textContent: text, title, ariaLabel: title, disabled, onclick: () => { work(); changed(); list(); } });
      button.dataset.key = `${panel.id}${text}`;
      return button;
    };
    const move = (by) => () => { panels.splice(index, 1); panels.splice(index + by, 0, panel); };
    const time = make("input", { type: "number", min: 0.5, max: 60, step: 0.5, placeholder: "auto", value: panel.seconds ?? "", ariaLabel: "Seconds on screen" });
    time.onchange = () => { const v = Number(time.value); panel.seconds = time.value && v > 0 ? Math.min(60, v) : null; time.value = panel.seconds ?? ""; changed(); };
    const page = make("button", { type: "button", textContent: "Page", title: "See the whole page and add a panel", onclick: () => sheet(panel) });
    const row = make("li", {}, thumb(panel), make("div", {},
      make("div", { className: "row" }, make("b", { textContent: index + 1 }), act("↑", "Earlier", move(-1), !index), act("↓", "Later", move(1), index === panels.length - 1),
        pick(MOTIONS.map((m) => [m, MOVES[m]]), panel.motion, (v) => { panel.motion = v; changed(); }, "Movement"),
        make("label", {}, time, " s"), page, act("×", "Remove this panel", () => panels.splice(index, 1))),
      ...panel.lines.map((l) => words(panel, l, act)),
      act("Add a line", "Add a line of dialogue", () => panel.lines.push(line("", panel.lines.at(-1)?.who)))));
    row.dataset.id = panel.id;
    return row;
  }

  function words(panel, l, act) {
    const target = el("target").value, same = target === el("source").value;
    const text = make("textarea", { value: l.text, rows: 1, maxLength: 500, placeholder: "What's said here", ariaLabel: "Words on the page", lang: el("source").value });
    text.oninput = () => { l.text = text.value; changed(); };
    const i = panel.lines.indexOf(l);
    const parts = [make("div", { className: "row" },
      pick([["", "Who says this?"], ...people.map((p) => [p, p])], l.who, (v) => { l.who = v; row.classList.toggle("unsure", !v); changed(); }, "Speaker"),
      pick(about.moods.map((m) => [m, m[0].toUpperCase() + m.slice(1)]), l.mood, (v) => { l.mood = v; changed(); }, "Delivery"),
      act("↑", `Line ${i + 1} earlier`, () => panel.lines.splice(i - 1, 2, l, panel.lines[i - 1]), !i),
      act("×", `Remove line ${i + 1}`, () => panel.lines.splice(i, 1))), text];
    if (!same) {
      const other = make("textarea", { value: l.words[target]?.of === l.text ? l.words[target].text : "", rows: 1, maxLength: 500, placeholder: `${NAMES.of(target)}, filled in when you preview`, ariaLabel: `Words in ${NAMES.of(target)}`, lang: target });
      other.dataset.line = l.id;
      other.oninput = () => { l.words[target] = { text: other.value, of: l.text }; changed(); };
      text.addEventListener("input", () => { other.value = ""; });
      parts.push(other);
    }
    const row = make("div", { className: `line${l.who ? "" : " unsure"}` }, ...parts);
    return row;
  }

  function thumb(panel) {
    const { bitmap } = images[panel.image], { w, h } = box(panel), scale = Math.min(340 / w, 480 / h);
    const canvas = make("canvas", { width: Math.max(1, w * scale), height: Math.max(1, h * scale), title: "Click the part to move toward" }), pen = canvas.getContext("2d");
    const paint = () => {
      pen.drawImage(bitmap, panel.rect.x * bitmap.width, panel.rect.y * bitmap.height, w, h, 0, 0, canvas.width, canvas.height);
      if (panel.focus.x === 0.5 && panel.focus.y === 0.5) return;
      pen.beginPath();
      pen.arc(panel.focus.x * canvas.width, panel.focus.y * canvas.height, 14, 0, 7);
      Object.assign(pen, { lineWidth: 5, strokeStyle: "#f2b544" }).stroke();
    };
    canvas.onclick = (e) => { panel.focus = { x: e.offsetX / canvas.clientWidth, y: e.offsetY / canvas.clientHeight }; changed(); paint(); };
    paint();
    return canvas;
  }

  // The whole page, where a missed panel can be drawn.
  function sheet(panel) {
    const { bitmap } = images[panel.image], canvas = el("sheet"), pen = canvas.getContext("2d"), scale = Math.min(1, 1400 / bitmap.width, 1800 / bitmap.height);
    canvas.width = bitmap.width * scale;
    canvas.height = bitmap.height * scale;
    let from = null, to = null;
    const drawn = () => ({ x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), w: Math.abs(from.x - to.x), h: Math.abs(from.y - to.y) });
    const paint = () => {
      pen.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      Object.assign(pen, { lineWidth: 4, strokeStyle: "#c77700", fillStyle: "#c77700", font: "bold 30px system-ui" });
      const outline = (r, name) => { pen.strokeRect(r.x * canvas.width, r.y * canvas.height, r.w * canvas.width, r.h * canvas.height); pen.fillText(name, r.x * canvas.width + 10, r.y * canvas.height + 34); };
      panels.forEach((p, i) => p.image === panel.image && outline(p.rect, i + 1));
      if (from) outline(drawn(), "new");
    };
    const where = (e) => ({ x: Math.min(1, Math.max(0, e.offsetX / canvas.clientWidth)), y: Math.min(1, Math.max(0, e.offsetY / canvas.clientHeight)) });
    canvas.onpointerdown = (e) => { from = to = where(e); canvas.setPointerCapture(e.pointerId); };
    canvas.onpointermove = (e) => { if (from) { to = where(e); paint(); } };
    canvas.onpointerup = (e) => {
      if (!from) return;
      to = where(e);
      const rect = drawn();
      from = null;
      if (rect.w > 0.03 && rect.h > 0.02) {
        // It goes where it would be read on this page.
        const added = fresh(panel.image, rect), mine = panels.filter((p) => p.image === panel.image);
        const sorted = order([...mine, added].map((p) => ({ ...p.rect, p })), el("rtl").checked).map((r) => r.p), before = sorted[sorted.indexOf(added) - 1];
        panels.splice(before ? panels.indexOf(before) + 1 : panels.indexOf(mine[0] ?? panels[0]), 0, added);
        changed();
        list();
        if (el("read").checked) read([added]).catch((error) => say(error.message, true));
      }
      paint();
    };
    paint();
    el("page").showModal();
  }

  // ---- speakers ----

  async function cast() {
    const target = el("target").value, now = edits;
    const reply = await call("/api/comic/cast", { language: target, people, chosen: voices[target] || {} });
    if (now !== edits || target !== el("target").value) return null;
    return { unsure: reply.unsure, voices: reply.voices, of: Object.fromEntries(reply.people.map((p) => [p.who, p.voice])) };
  }

  async function crew() {
    const known = await cast();
    if (!known) return;
    el("people").replaceChildren(...people.map((who) => {
      const name = make("input", { value: who, maxLength: 60, ariaLabel: "Name" });
      name.onchange = () => { rename(who, name.value.trim()); };
      return make("label", {}, name, pick(Object.entries(known.voices), known.of[who], (voice) => { (voices[el("target").value] ??= {})[who] = voice; changed(); }, `Voice for ${who}`),
        make("button", { type: "button", textContent: "×", title: `Remove ${who}`, onclick: () => rename(who, null) }));
    }), ...(people.length ? [] : [make("p", { textContent: "Add the people in the story, then choose who says each line." })]));
  }

  function rename(old, name) {
    if (name === old) return;
    if (name === "" || people.includes(name)) { say("Each speaker needs a different name.", true); return crew(); }
    people = name === null ? people.filter((p) => p !== old) : people.map((p) => (p === old ? name : p));
    for (const l of panels.flatMap((p) => p.lines)) if (l.who === old) l.who = name ?? "";
    for (const chosen of Object.values(voices)) if (old in chosen) { if (name) chosen[name] = chosen[old]; delete chosen[old]; }
    changed();
    list();
    return crew();
  }

  // ---- making it ----

  // Words, voices and timing for the project as it is now. Reuses everything that hasn't changed.
  async function prepare(signal) {
    if (made?.edits === edits) return made;
    const now = edits, source = el("source").value, target = el("target").value;
    const lines = panels.flatMap((p) => p.lines).filter((l) => l.text.trim());
    if (source !== target) {
      const missing = lines.filter((l) => l.words[target]?.of !== l.text || !l.words[target].text.trim());
      for (let i = 0; i < missing.length; i += 100) {
        say("Translating…");
        const rows = missing.slice(i, i + 100);
        const { texts } = await call("/api/comic/words", { texts: rows.map((l) => l.text), source, target }, { signal });
        signal.throwIfAborted();
        rows.forEach((l, k) => {
          l.words[target] = { text: texts[k], of: l.text };
          const field = el("panels").querySelector(`[data-line="${l.id}"]`);
          if (field) field.value = texts[k];
        });
      }
    }
    const known = await cast();
    signal.throwIfAborted();
    const wanted = lines.filter((l) => /[\p{L}\p{N}]/u.test(spoken(l))).map((l) => ({ id: l.id, body: { language: target, text: spoken(l), voice: known.of[l.who] ?? known.unsure, mood: l.mood } }));
    const keep = new Map(), queue = [...wanted], of = new Map();
    let done = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let job; (job = queue.shift());) {
        const key = JSON.stringify(job.body);
        if (!clips.has(key)) {
          const got = Sound.readWav(new Uint8Array(await call("/api/comic/voice", job.body, { signal })));
          if (!got) throw new Error("A voice returned unusable sound.");
          clips.set(key, { rate: got.rate, samples: Sound.trim(got.samples, got.rate).slice() });
        }
        keep.set(key, clips.get(key));
        of.set(job.id, clips.get(key));
        say(`Making voices, ${++done} of ${wanted.length}…`);
      }
    }));
    signal.throwIfAborted();
    clips = keep;
    const timing = plan(panels.map((p) => ({ ...p, ...box(p) })), stage(), (l) => { const c = of.get(l.id); return c ? c.samples.length / c.rate : 0; });
    if (timing.seconds > LONGEST) throw new Error("That's longer than ten minutes. Remove some panels, or make two videos.");
    const sound = await mix(timing, (id) => of.get(id));
    signal.throwIfAborted();
    made = { edits: now, plan: timing, sound, says: new Map(lines.map((l) => [l.id, spoken(l)])), voices: Object.fromEntries(wanted.map((w) => [w.id, w.body.voice])) };
    el("seek").max = timing.seconds;
    el("seek").disabled = false;
    const slow = timing.shots.filter((s) => s.stretched).length;
    say(slow ? `${slow} ${slow === 1 ? "panel stays" : "panels stay"} longer than you set, so nobody is cut off.` : "Ready.");
    return made;
  }

  // One frame of the video. The preview and the file both come through here.
  function draw(pen, panel, motion, progress, words) {
    const { width: W, height: H } = pen.canvas, [fullW] = stage(), k = W / fullW;
    const image = images[panel.image], { bitmap } = image, { w, h } = box(panel), sx = panel.rect.x * bitmap.width, sy = panel.rect.y * bitmap.height;
    // Whatever the panel doesn't cover shows a soft, dark version of it.
    if (panel.haze?.of !== `${sx},${sy},${w},${h}`) {
      const small = new OffscreenCanvas(24, 24), brush = small.getContext("2d");
      brush.imageSmoothingQuality = "high";
      brush.drawImage(bitmap, sx, sy, w, h, 0, 0, 24, 24);
      brush.fillStyle = "rgb(12 10 8 / .72)";
      brush.fillRect(0, 0, 24, 24);
      Object.defineProperty(panel, "haze", { value: { of: `${sx},${sy},${w},${h}`, small }, configurable: true, writable: true });
    }
    pen.imageSmoothingQuality = "high";
    pen.drawImage(panel.haze.small, 1, 1, 22, 22, 0, 0, W, H);
    const view = camera({ w, h, focus: panel.focus }, stage(), motion, progress, el("rtl").checked);
    pen.drawImage(bitmap, sx, sy, w, h, view.x * k, view.y * k, w * view.scale * k, h * view.scale * k);
    if (words && el("subtitles").checked) caption(pen, words, W, H);
  }

  function caption(pen, text, W, H) {
    const size = Math.round(Math.min(W, H) * 0.046), most = W * 0.86, rows = [""];
    Object.assign(pen, { font: `600 ${size}px system-ui, sans-serif`, textAlign: "center", textBaseline: "middle", lineJoin: "round" });
    for (const { segment } of new Intl.Segmenter(el("target").value, { granularity: "word" }).segment(text)) {
      if (rows.at(-1).trim() && pen.measureText(rows.at(-1) + segment).width > most) rows.push("");
      rows[rows.length - 1] += segment;
    }
    rows.forEach((row, i) => {
      const y = H - size * (1.3 + (rows.length - 1 - i) * 1.3);
      Object.assign(pen, { strokeStyle: "rgb(0 0 0 / .85)", lineWidth: size / 4, fillStyle: "#fff" });
      pen.strokeText(row.trim(), W / 2, y);
      pen.fillText(row.trim(), W / 2, y);
    });
  }

  function paint(pen, { plan: timing, says }, frame) {
    const now = at(timing, Math.min(frame, timing.frames - 1));
    const panel = panels[now.index];
    draw(pen, panel, now.shot.motion, now.progress, now.line && says.get(now.line.id));
    return panel;
  }

  function still() {
    const [w, h] = stage(), screen = el("screen");
    if (screen.width !== w || screen.height !== h) { screen.width = w; screen.height = h; }
    el("stage").style.aspectRatio = `${w} / ${h}`;
    el("stage").style.maxHeight = "74vh";
    if (panels.length) draw(screen.getContext("2d"), panels[0], "still", 0, "");
    el("seek").disabled = true;
    el("seek").value = 0;
    el("time").textContent = "0:00";
  }

  // ---- preview ----

  function halt() {
    if (!player) return;
    cancelAnimationFrame(player.frame);
    player.source.onended = null;
    player.source.stop();
    player.context.close();
    player = null;
    el("play").textContent = "Preview";
  }

  async function play(from) {
    halt();
    const ready = made, context = new AudioContext({ latencyHint: "interactive" }), source = context.createBufferSource();
    source.buffer = ready.sound;
    source.connect(context.destination);
    const mine = player = globalThis.comicPlayer = { context, source, frame: 0, zero: 0 };
    await context.resume();
    if (mine !== player) return;
    mine.zero = context.currentTime + 0.05 - from;
    source.start(context.currentTime + 0.05, from);
    source.onended = () => { halt(); el("seek").value = 0; };
    el("play").textContent = "Pause";
    const pen = el("screen").getContext("2d");
    (function look() {
      if (mine !== player) return;
      // What's heard now left the page a moment ago.
      const now = Math.max(from, context.currentTime - (context.outputLatency || 0) - mine.zero);
      mine.now = now;
      const panel = paint(pen, ready, Math.floor(now * FPS));
      if (!el("seek").matches(":active")) el("seek").value = now;
      el("time").textContent = `${clock(now)} / ${clock(ready.plan.seconds)}`;
      if (mine.panel !== panel) { mine.panel = panel; for (const row of el("panels").children) row.classList.toggle("now", row.dataset.id === panel.id); }
      mine.frame = requestAnimationFrame(look);
    })();
  }

  // One job at a time. Changing anything, or pressing the button again, stops it.
  async function work(button, job) {
    if (busy) { busy.abort(); return; }
    const mine = busy = new AbortController(), label = button.textContent;
    button.textContent = "Cancel";
    try { await job(mine.signal); } catch (error) {
      if (mine.signal.aborted || error.name === "AbortError") say("Stopped."); else say(error.message, true);
    } finally {
      busy = null;
      if (!player || button !== el("play")) button.textContent = label;
    }
  }

  const give = (blob, name) => {
    const link = make("a", { href: URL.createObjectURL(blob), download: name });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  };

  el("play").onclick = () => {
    if (player) { const now = player.now; halt(); el("seek").value = now; return; }
    work(el("play"), async (signal) => { const from = Number(el("seek").value); const { plan: p } = await prepare(signal); await play(from < p.seconds - 0.2 ? from : 0); });
  };
  el("seek").oninput = () => {
    if (!made) return;
    const to = Number(el("seek").value), playing = Boolean(player);
    halt();
    paint(el("screen").getContext("2d"), made, Math.floor(to * FPS));
    el("time").textContent = `${clock(to)} / ${clock(made.plan.seconds)}`;
    if (playing) el("seek").onchange = () => { el("seek").onchange = null; play(Math.min(Number(el("seek").value), made.plan.seconds - 0.1)); };
  };
  el("film").onclick = () => work(el("film"), async (signal) => {
    const ready = await prepare(signal);
    halt();
    const blob = await save({
      plan: ready.plan, sound: ready.sound, stage: stage(), signal, draw: (pen, i) => paint(pen, ready, i),
      progress: (p) => say(p < 1 ? `Drawing the video, ${Math.round(100 * p)}%…` : "Joining picture and sound…"),
    });
    globalThis.comicFilm = blob;
    give(blob, `mimicast-${el("target").value}.mp4`);
    say(`Saved to your downloads. ${clock(ready.plan.seconds)} long, ${(blob.size / 1e6).toFixed(1)} MB.`);
  });

  // ---- projects ----

  async function pack() {
    const used = [...new Set(panels.map((p) => p.image))];
    const inline = (blob) => new Promise((done, bad) => { const r = new FileReader(); r.onload = () => done(r.result); r.onerror = () => bad(r.error); r.readAsDataURL(blob); });
    return JSON.stringify({
      mimicast: "comic", version: 1, source: el("source").value, target: el("target").value, rtl: el("rtl").checked, subtitles: el("subtitles").checked, shape: el("shape").value,
      people, voices, images: await Promise.all(used.map((i) => inline(images[i].blob))),
      panels: panels.map(({ image, rect, motion, seconds, focus, lines }) => ({ image: used.indexOf(image), rect, motion, seconds, focus, lines: lines.map(({ who, mood, text, words }) => ({ who, mood, text, words })) })),
    });
  }

  async function unpack(json) {
    let saved;
    try { saved = JSON.parse(json); } catch { throw new Error("That isn't a saved Mimicast comic."); }
    saved = check(saved);
    const before = images;
    images = [];
    try {
      for (const url of saved.images) {
        const [head, body] = url.split(",");
        await picture(new Blob([Uint8Array.from(atob(body), (c) => c.charCodeAt(0))], { type: head.slice(5, -7) }));
      }
    } catch (error) { images = before; throw error; }
    panels = saved.panels.map((p) => ({ ...p, id: `p${++serial}`, lines: p.lines.map((l) => ({ ...l, id: `l${++serial}`, mood: about.moods.includes(l.mood) ? l.mood : "neutral" })) }));
    ({ people } = saved);
    voices = { ...saved.voices };
    for (const id of ["source", "target", "shape"]) if ([...el(id).options].some((o) => o.value === saved[id])) el(id).value = saved[id];
    el("rtl").checked = saved.rtl;
    el("subtitles").checked = saved.subtitles;
    changed();
    dirty = false;
    list();
    await crew();
    say("Project opened.");
  }

  el("keep").onclick = async () => { give(new Blob([await pack()], { type: "application/json" }), "mimicast-comic.json"); dirty = false; say("Project saved to your downloads. It holds your pictures, so share it with care."); };
  el("open").onclick = () => el("saved").click();
  el("saved").onchange = async () => { const [file] = el("saved").files; el("saved").value = ""; if (file) await unpack(await file.text()).catch((error) => say(error.message, true)); };
  el("first").onclick = el("add").onclick = () => el("pages").click();
  el("pages").onchange = async () => { const files = [...el("pages").files]; el("pages").value = ""; if (files.length) await add(files).catch((error) => say(error.message, true)); };
  el("person").onclick = () => { let n = people.length + 1; while (people.includes(`Speaker ${n}`)) n++; people.push(`Speaker ${n}`); changed(); list(); crew().catch((error) => say(error.message, true)); };
  el("source").onchange = () => { changed(); list(); };
  el("target").onchange = () => { changed(); list(); crew().catch((error) => say(error.message, true)); };
  el("shape").onchange = el("subtitles").onchange = el("rtl").onchange = changed;
  el("done").onclick = () => el("page").close();
  el("setup").onsubmit = (e) => e.preventDefault();
  addEventListener("beforeunload", (e) => { if (dirty) e.preventDefault(); });

  globalThis.studioComic = { get plan() { return made?.plan; }, get made() { return made; }, get panels() { return panels; }, get people() { return people; }, pack, unpack };

  (async function begin() {
    about = await call("/api/comic");
    const names = (codes) => codes.filter((c, i, all) => all.indexOf(c) === i).map((c) => [c, NAMES.of(c)]);
    for (const [id, codes, chosen] of [["source", ["ja", "ko", "en", "hi", "zh", ...about.languages], "ja"], ["target", about.languages, "en"]]) {
      el(id).replaceChildren(...names(codes).map(([v, t]) => new Option(t, v, false, v === chosen)));
    }
    await crew();
    say(about.video ? "Ready." : "Ready to preview. Saving a video needs ffmpeg: brew install ffmpeg");
  })().catch((error) => say(error.message, true));
})();
