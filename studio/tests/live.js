"use strict";
// Plays an original scene through the real page, models and voices, and measures what comes out.
//   python tests/fixture.py <folder> ja
//   STUDIO_PYTHON=../benchmarks/.venv/bin/python node tests/live.js <folder> tab|file [captions language]
const fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const { launch, serve, wait } = require("./browser.js");
const [folder, kind = "tab", language = "ja", ...extra] = process.argv.slice(2);
const spare = (rows, by = 1) => rows.map((x) => +(x * by).toFixed(1));

// Records the finished mix and the picture against the same clock.
const RECORD = `(() => {
  const show = studioShow, node = new AudioWorkletNode(show.context, "capture");
  const out = globalThis.recorded = { flashes: [], beeps: [], behind: [], loud: [] };
  let last = -9, white = false;
  node.port.onmessage = ({ data: { frame, mid } }) => {
    // The sync mark is the only thing at 3 kHz.
    for (let i = 0; i + 256 <= mid.length; i += 256) {
      let re = 0, im = 0;
      for (let j = 0; j < 256; j++) { const w = 2 * Math.PI * 3000 * j / 44100; re += mid[i + j] * Math.cos(w); im += mid[i + j] * Math.sin(w); }
      const t = (frame + i) / 44100;
      if (Math.hypot(re, im) / 128 > 0.12) { if (t - last > 1) out.beeps.push(t); last = t; }
    }
  };
  show.deck.volume.connect(node); node.connect(show.context.destination);
  const pen = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  (function look() {
    if (studioShow !== show) return;
    pen.drawImage(document.getElementById("screen"), 0, 0, 4, 4);
    const level = pen.getImageData(1, 1, 1, 1).data[0], on = level > 200;
    if (on && !white) out.flashes.push(show.context.currentTime - (show.context.outputLatency || 0));
    white = on;
    if (show.deck.playing) out.behind.push(show.head - show.deck.now);
    requestAnimationFrame(look);
  })();
})()`;

const REPORT = `(() => {
  const s = studioShow, r = recorded, d = s.deck.stats;
  const gaps = r.beeps.map((b) => { const f = r.flashes.find((x) => Math.abs(x - b) < 0.5); return f === undefined ? null : (f - b) * 1000; });
  return { state: s.deck.state, now: s.deck.now, first_ready_s: s.first / 1000, started: d.started, missed: d.missed, waits: d.waits, cuts: s.cuts || 0, stale: s.lines.stale,
    late_ms: d.late.map((x) => x * 1000), lead_s: d.lead, picture_minus_sound_ms: gaps, device_delay_ms: Math.round(1000 * s.context.outputLatency), windows_ms: s.feed.waits,
    behind: [r.behind[0], r.behind.at(-1)], lines: [...s.lines.lines.values()].map((l) => [+l.start.toFixed(2), l.who, l.mood, l.text]), status: document.getElementById("state").textContent };
})()`;

(async () => {
  const page = http.createServer((ask, reply) => {
    if (ask.url === "/scene.webm") { reply.setHeader("Content-Type", "video/webm"); return reply.end(fs.readFileSync(path.join(folder, "scene.webm"))); }
    reply.setHeader("Content-Type", "text/html");
    reply.end("<title>Studio fixture</title><body style='margin:0;background:#000'><video id=v src=/scene.webm style='width:100vw;height:100vh' preload=auto></video>");
  }).listen(0, "127.0.0.1");
  await new Promise((r) => page.on("listening", r));
  const seconds = JSON.parse(fs.readFileSync(path.join(folder, "scene.json"))).seconds;
  const server = await serve(), browser = await launch(["--auto-select-tab-capture-source-by-title=Studio fixture"]);
  let studio;
  try {
    const source = kind === "tab" && await browser.tab(`http://127.0.0.1:${page.address().port}/`);
    studio = await browser.tab(server.link);
    await studio.until("!document.getElementById('tab').disabled", 40000, "models");
    const captions = !extra.includes("none");
    await studio.run(`document.getElementById('source').value=${JSON.stringify(captions ? language : "")};document.getElementById('target').value=${JSON.stringify(process.env.TARGET || "en")};
      document.getElementById('delay').value=${JSON.stringify(process.env.DELAY || "14")}`);
    if (captions) { await studio.files("#captions", [path.join(folder, "scene.vtt")]); await studio.until("/captions ready/.test(document.getElementById('state').textContent)", 3000, "captions"); }
    if (source) {
      await studio.run("document.getElementById('tab').click()");
      await studio.until("globalThis.studioShow?.open", 15000, "capture");
      await studio.send("Page.bringToFront");
      await source.run("document.getElementById('v').play()");
      if (captions) {
        const at = await source.run("new Promise((r) => setTimeout(() => r(document.getElementById('v').currentTime), 400))");
        await studio.run(`document.getElementById('at').value='${at}';document.getElementById('set').click()`);
      }
    } else {
      await studio.files("#video", [path.join(folder, "scene.webm")]);
      await studio.until("globalThis.studioShow?.open", 15000, "file");
    }
    await studio.run(RECORD);
    const out = {};
    if (extra.includes("moves")) {
      if (kind === "file") {
        await studio.until("studioShow.deck.now > 2", 40000, "playback");
        await studio.run("(() => { const s = document.getElementById('seek'); s.value = 21; s.dispatchEvent(new Event('change')); })()");
        await studio.until("studioShow.deck.playing && studioShow.generation === 1", 40000, "jump");
        out.jump = await studio.run("({ now: studioShow.deck.now, generation: studioShow.generation, picture: studioShow.picture.shown, wait_s: (performance.now() - studioShow.jumped) / 1000 })");
      }
      await studio.until(`studioShow.deck.now > ${kind === "file" ? 24 : 9}`, 40000, "playback");
      const before = await studio.run("(document.getElementById('play').click(), studioShow.deck.now)");
      await wait(4000);
      out.pause = [before, await studio.run("studioShow.deck.now"), await studio.run("(document.getElementById('play').click(), 1)")].slice(0, 2);
      await wait(2500);
      out.back = await studio.run("(() => { const a = studioShow.deck.now; document.getElementById('back').click(); return [a, studioShow.deck.now]; })()");
      await wait(1500);
    } else if (extra.includes("shot")) { await studio.until("studioShow.deck.now > 8", 40000, "playback"); await studio.shot(path.join(folder, "watch.png")); }
    if (source) { await source.until("document.getElementById('v').ended", seconds * 1000 + 20000, "end"); await wait(300); await studio.run("studioShow.end()"); }
    await studio.until("studioShow.deck.state === 'ended'", seconds * 1000 + 60000, "finish");
    Object.assign(out, await studio.run(REPORT));
    for (const k of ["late_ms", "picture_minus_sound_ms", "windows_ms"]) out[k] = out[k].map((x) => x === null ? null : Math.round(x));
    for (const k of ["lead_s", "behind"]) out[k] = spare(out[k]);
    await studio.run("document.getElementById('stop').click()");
    out.cleared = await studio.run("globalThis.studioShow === null");
    out.outside = studio.requests.filter((u) => !u.startsWith("blob:") && !u.startsWith("data:") && new URL(u).host !== new URL(server.link).host);
    out.errors = studio.errors;
    out.server = server.log().split("\n").filter((l) => /fail|error/i.test(l));
    console.log(JSON.stringify(out, null, 1).replace(/\n\s+(?=[-\d"\]n])/g, " "));
  } catch (error) {
    console.log("FAILED", error.message, studio?.errors, server.log().slice(-600));
    process.exitCode = 1;
  } finally { await browser.close(); server.stop(); page.close(); }
})();
