"use strict";
// Draws original pages, turns them into a video through the real page, then decodes the file and measures it.
//   STUDIO_PYTHON=../benchmarks/.venv/bin/python node tests/comic_live.js <folder> [ja|ko|en] [dub languages, such as en,hi]
const fs = require("node:fs"), path = require("node:path"), { execFileSync } = require("node:child_process");
const { launch, serve, wait } = require("./browser.js");
const [folder, language = "ja", targets = "en,hi"] = process.argv.slice(2);

// Two invented people, five panels, seven lines. Two bubbles in a panel are read right to left in Japanese.
const STORY = {
  ja: [[["Aki", "駅の鍵はどこ？"]], [["Ren", "赤い箱の中だよ。"], ["Aki", "もう空っぽだった。"]], [["Ren", "そんなはずはない！"]], [["Aki", "誰かが先に来たんだ。"]], [["Ren", "急ごう。"], ["Aki", "最後の電車が出る。"]]],
  ko: [[["Aki", "역 열쇠는 어디에 있어?"]], [["Ren", "빨간 상자 안에 있어."], ["Aki", "벌써 비어 있었어."]], [["Ren", "그럴 리가 없어!"]], [["Aki", "누가 먼저 왔나 봐."]], [["Ren", "서두르자."], ["Aki", "마지막 기차가 떠나."]]],
  en: [[["Aki", "Where is the station key?"]], [["Ren", "Inside the red box."], ["Aki", "It was already empty."]], [["Ren", "That can't be right!"]], [["Aki", "Someone got here first."]], [["Ren", "Hurry."], ["Aki", "The last train is leaving."]]],
}[language];
const RTL = language === "ja";

const DRAW = `(async (story, rtl) => {
  const people = { Aki: ["#d0453a", "#ffd9c2"], Ren: ["#2f5fb3", "#e9c6a4"] };
  function person(pen, who, x, y, s) {
    const [hair, skin] = people[who];
    pen.fillStyle = hair; pen.beginPath(); pen.arc(x, y, s * 1.15, 0, 7); pen.fill();
    pen.fillStyle = skin; pen.beginPath(); pen.arc(x, y + s * .2, s * .9, 0, 7); pen.fill();
    pen.fillStyle = "#222"; for (const k of [-1, 1]) { pen.beginPath(); pen.arc(x + k * s * .35, y + s * .15, s * .1, 0, 7); pen.fill(); }
    pen.fillStyle = hair; pen.fillRect(x - s, y + s * 1.2, 2 * s, s * 1.6);
  }
  // Lettering as most manga has it: down each column, columns from the right.
  function upright(pen, text, x, y) {
    const columns = text.match(/.{1,5}[。！？]?/gu), size = 34, h = Math.max(...columns.map((c) => c.length)) * size;
    pen.fillStyle = "#fff"; pen.strokeStyle = "#111"; pen.lineWidth = 4;
    pen.beginPath(); pen.ellipse(x, y, columns.length * 34 + 30, h * .5 + 44, 0, 0, 7); pen.fill(); pen.stroke();
    Object.assign(pen, { fillStyle: "#111", font: size + "px 'Hiragino Sans'", textAlign: "center", textBaseline: "middle" });
    columns.forEach((c, i) => [...c].forEach((letter, k) => { const end = letter === "。"; pen.fillText(letter, x + ((columns.length - 1) / 2 - i) * 46 + (end ? 20 : 0), y - h / 2 + (k + .5) * size - (end ? 18 : 0)); }));
  }
  function bubble(pen, text, x, y, most) {
    pen.font = "34px 'Hiragino Sans', 'Apple SD Gothic Neo', sans-serif";
    const rows = [""];
    for (const { segment } of new Intl.Segmenter("${language}", { granularity: "word" }).segment(text)) { if (pen.measureText(rows.at(-1) + segment).width > most) rows.push(""); rows[rows.length - 1] += segment; }
    const w = Math.max(...rows.map((r) => pen.measureText(r).width)) + 70, h = rows.length * 46 + 50;
    pen.fillStyle = "#fff"; pen.strokeStyle = "#111"; pen.lineWidth = 4;
    pen.beginPath(); pen.ellipse(x, y, w * .62, h * .7, 0, 0, 7); pen.fill(); pen.stroke();
    pen.fillStyle = "#111"; pen.textAlign = "center"; pen.textBaseline = "middle";
    rows.forEach((r, i) => pen.fillText(r, x, y + (i - (rows.length - 1) / 2) * 46));
  }
  const pages = [];
  const spots = [[[40, 40, 1120, 480, "#f7e3a1"], [rtl ? 620 : 40, 560, 540, 560, "#bfe3c0"], [rtl ? 40 : 620, 560, 540, 560, "#f3b6b0"]], [[40, 40, 1120, 360, "#b9d3f2"], [40, 440, 1120, 1500, "#d9c3ea"]]];
  let n = 0;
  for (const [i, list] of spots.entries()) {
    const canvas = new OffscreenCanvas(1200, i ? 1980 : 1160), pen = canvas.getContext("2d");
    pen.fillStyle = "#fff"; pen.fillRect(0, 0, 1200, canvas.height);
    for (const [x, y, w, h, colour] of list) {
      pen.save(); pen.beginPath(); pen.rect(x, y, w, h); pen.clip();
      pen.fillStyle = colour; pen.fillRect(x, y, w, h);
      const lines = story[n++];
      lines.forEach(([who, text], k) => {
        const two = lines.length > 1, side = two ? (rtl ? 1 - k : k) : 0, high = h > 1000;
        person(pen, who, x + w * (two ? .27 + .46 * side : .3), y + h * (high ? .3 + .45 * k : .72), high ? 120 : 60);
        if (rtl && high) return upright(pen, text, x + w * .5, y + h * (.14 + .45 * k));
        bubble(pen, text, x + w * (high ? .5 : two ? .27 + .46 * side : w > 900 ? .66 : .5), y + h * (high ? .12 + .45 * k : two ? .2 + .22 * k : .26), high ? 700 : two ? 190 : 380);
      });
      pen.restore();
      pen.strokeStyle = "#111"; pen.lineWidth = 6; pen.strokeRect(x, y, w, h);
    }
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
    let text = ""; for (const b of bytes) text += String.fromCharCode(b);
    pages.push(btoa(text));
  }
  return pages;
})(${JSON.stringify(STORY)}, ${RTL})`;

const decode = (file, ...args) => execFileSync("ffmpeg", ["-v", "error", "-i", file, ...args, "pipe:1"], { maxBuffer: 1 << 30 });

// Cuts are where a frame differs most from the one before. Voices start where the sound does.
function measure(file, plan) {
  const small = 32 * 18 * 3, picture = decode(file, "-map", "0:v", "-vf", "scale=32:18", "-pix_fmt", "rgb24", "-f", "rawvideo"), frames = picture.length / small, change = [0];
  for (let f = 1; f < frames; f++) { let d = 0; for (let i = 0; i < small; i++) d += Math.abs(picture[f * small + i] - picture[(f - 1) * small + i]); change.push(d / small); }
  const cuts = plan.shots.slice(1).map((s) => { let best = s.first - 10; for (let f = best; f < s.first + 10; f++) if (change[f] > change[best]) best = f; return best - s.first; });
  const raw = decode(file, "-map", "0:a", "-ar", "48000", "-ac", "1", "-f", "s16le"), sound = new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length - raw.length % 2));
  const loud = (t) => { let peak = 0; for (let i = Math.round(t * 48000); i < Math.round((t + 0.005) * 48000); i++) peak = Math.max(peak, Math.abs(sound[i] || 0)); return peak > 330; };
  const voices = plan.shots.flatMap((s) => s.lines).map((l) => { for (let t = l.start - 0.2; t < l.start + 0.6; t += 0.005) if (loud(t)) return Math.round(1000 * (t - l.start)); return null; });
  const info = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height,duration,r_frame_rate", "-of", "json", file])).streams;
  return { frames, planned: plan.frames, cut_error_frames: cuts, voice_onset_ms: voices, sound_seconds: +(sound.length / 48000).toFixed(3), seconds: +plan.seconds.toFixed(3), streams: info.map((s) => [s.codec_name, s.width, s.height, s.duration].filter(Boolean).join(" ")) };
}

(async () => {
  fs.mkdirSync(folder, { recursive: true });
  const server = await serve(), browser = await launch();
  let page;
  try {
    page = await browser.tab(server.link.replace("/#", "/comic#"));
    await page.until("/^Ready/.test(document.getElementById('state').textContent)", 15000, "page");
    const files = (await page.run(DRAW)).map((data, i) => { const file = path.join(folder, `page-${i + 1}.png`); fs.writeFileSync(file, Buffer.from(data, "base64")); return file; });
    const set = (id, value) => page.run(`(() => { const e = document.getElementById(${JSON.stringify(id)}); if (e.type === "checkbox") e.checked = ${JSON.stringify(value)}; else e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("change")); })()`);
    const status = () => page.run("document.getElementById('state').textContent");
    await set("source", language);
    await set("rtl", RTL);
    for (let i = 0; i < 2; i++) await page.run("document.getElementById('person').click()");
    await page.until("document.querySelectorAll('#people input').length === 2", 5000, "speakers");
    for (const [i, name] of ["Aki", "Ren"].entries()) { await page.run(`(() => { const e = document.querySelectorAll('#people input')[${i}]; e.value = ${JSON.stringify(name)}; e.dispatchEvent(new Event("change")); })()`); await page.until(`[...document.querySelectorAll('#people input')].some((e) => e.value === ${JSON.stringify(name)})`, 5000, "name"); }
    await page.files("#pages", files);
    await page.until("/Check the order/.test(document.getElementById('state').textContent) || document.getElementById('state').classList.contains('bad')", 60000, "reading");
    const out = { status: await status() };
    out.panels = await page.run("studioComic.panels.map((p) => [p.image, ...['x','y','w','h'].map((k) => +p.rect[k].toFixed(2))].join(' '))");
    out.read = await page.run("studioComic.panels.map((p) => p.lines.map((l) => l.text))");
    // The review: put right what was misread and say who speaks, with the page's own controls.
    out.corrected = await page.run(`((story) => {
      let fixed = 0;
      const change = (e, value, kind) => { e.value = value; e.dispatchEvent(new Event(kind, { bubbles: true })); };
      story.forEach((lines, p) => {
        const row = () => document.querySelectorAll("#panels > li")[p];
        for (const extra = () => row().querySelectorAll(".line").length; extra() < lines.length;) [...row().querySelectorAll("button")].at(-1).click();
        while (row().querySelectorAll(".line").length > lines.length) [...row().querySelectorAll(".line")].at(-1).querySelector("[title^='Remove line']").click();
        lines.forEach(([who, text], i) => {
          const line = row().querySelectorAll(".line")[i];
          if (line.querySelector("textarea").value !== text) { fixed++; change(line.querySelector("textarea"), text, "input"); }
          change(line.querySelector("select"), who, "change");
        });
      });
      return fixed;
    })(${JSON.stringify(STORY)})`);
    // A missed panel, drawn by hand with the mouse on the second page, then taken out again.
    await page.run("[...document.querySelectorAll('#panels > li')[4].querySelectorAll('button')].find((b) => b.textContent === 'Page').click()");
    const area = await page.run("(() => { const r = document.getElementById('sheet').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()");
    const mouse = (type, x, y) => page.send("Input.dispatchMouseEvent", { type, x: area[0] + x * area[2], y: area[1] + y * area[3], button: "left", buttons: 1, clickCount: 1 });
    await mouse("mousePressed", 0.05, 0.25); await mouse("mouseMoved", 0.5, 0.5); await mouse("mouseReleased", 0.9, 0.55);
    out.drawn = await page.run("studioComic.panels.map((p) => [p.image, +p.rect.y.toFixed(2), +p.rect.h.toFixed(2)].join(' '))");
    await page.until("/Check the order/.test(document.getElementById('state').textContent) && studioComic.panels.some((p) => p.rect.h < 0.32 && p.rect.h > 0.28 && p.lines.length)", 15000, "drawn panel read");
    await page.run("document.getElementById('done').click(); studioComic.panels.findIndex((p) => p.rect.h < 0.32 && p.rect.h > 0.28)").then((i) => page.run(`document.querySelectorAll('#panels > li')[${i}].querySelector("[title='Remove this panel']").click()`));
    out.left = await page.run("document.getElementById('count').textContent");
    out.films = {};
    const clicks = Date.now();
    for (const [i, target] of targets.split(",").entries()) {
      await set("target", target);
      if (i) await set("shape", "tall");
      if (!i) {
        await page.run("document.getElementById('play').click()");
        await page.until("globalThis.comicPlayer?.now > 0 || document.getElementById('state').classList.contains('bad')", 60000, "preview");
        out.preview_ready_s = (Date.now() - clicks) / 1000;
        // Which panel is on screen at each moment the sound clock gives.
        out.preview = await page.run(`new Promise((done) => {
          const p = comicPlayer, plan = studioComic.plan, rows = [], until = plan.shots[2].first / 30 + 0.5;
          (function look() {
            const heard = p.context.currentTime - (p.context.outputLatency || 0) - p.zero;
            if (p.now) rows.push([heard, studioComic.panels.indexOf(p.panel)]);
            if (heard < until) return requestAnimationFrame(look);
            done(plan.shots.slice(1, 3).map((s, i) => Math.round(1000 * (rows.find((r) => r[1] === i + 1)[0] - s.first / 30))));
          })();
        })`);
        await page.shot(path.join(folder, "comic.png"));
        await page.run("document.getElementById('play').click()");
      }
      const began = Date.now();
      await page.run("globalThis.comicFilm = null; document.getElementById('film').click()");
      await page.until("globalThis.comicFilm || document.getElementById('state').classList.contains('bad')", 180000, "video");
      if (await page.run("!globalThis.comicFilm")) throw new Error(await status());
      const file = path.join(folder, `film-${target}.mp4`);
      fs.writeFileSync(file, Buffer.from(await page.run("new Promise((d) => { const r = new FileReader(); r.onload = () => d(r.result.split(',')[1]); r.readAsDataURL(comicFilm); })"), "base64"));
      const plan = await page.run("studioComic.plan");
      out.films[target] = { made_in_s: (Date.now() - began) / 1000, ...measure(file, plan), motions: plan.shots.map((s) => s.motion),
        says: await page.run("studioComic.panels.flatMap((p) => p.lines.map((l) => [l.who, studioComic.made.voices[l.id], studioComic.made.says.get(l.id)].join(' | ')))") };
    }
    // Cancel, then save and open the project.
    await page.run("(() => { const e = document.querySelector('#panels textarea'); e.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('film').click(); })()");
    await page.until("/Drawing/.test(document.getElementById('state').textContent)", 30000, "drawing");
    await page.run("document.getElementById('film').click()");
    await page.until("document.getElementById('state').textContent === 'Stopped.'", 5000, "cancel");
    out.reopened = await page.run("(async () => { const a = await studioComic.pack(); await studioComic.unpack(a); return a === await studioComic.pack() && studioComic.panels.length; })()");
    out.outside = page.requests.filter((u) => !/^(blob|data):/.test(u) && new URL(u).host !== new URL(server.link).host);
    out.errors = page.errors;
    out.server = server.log().split("\n").filter((l) => /fail|error/i.test(l));
    console.log(JSON.stringify(out, null, 1).replace(/\n\s+(?=[-\d\]n])/g, " "));
  } catch (error) {
    console.log("FAILED", error.message, page?.errors, server.log().slice(-600));
    await page?.shot(path.join(folder, "failed.png")).catch(() => {});
    process.exitCode = 1;
  } finally { await browser.close(); server.stop(); await wait(100); }
})();
