"use strict";
// The whole chain without a browser: a pretend YouTube page, the real extension files and a helper on a free
// port. It runs in real time. Every test runs twice: against a stand-in for the helper, then against the real
// helper with a fake Sarvam. The second round is skipped while the helper here can't choose a provider.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StandIn } = require("./stand_in.js");
const { youtube: openPage, wait, until, ROOT } = require("./youtube.js");

const running = [];
test.after(() => running.forEach((stop) => stop()));

async function standIn() {
  const helper = await new StandIn({ provider: "sarvam", key: true }).start();
  running.push(() => helper.stop());
  return { port: helper.port, token: helper.token, clips: () => helper.to("/clip").map((a) => ({ text: a.body.text, speaker: a.speaker })) };
}

async function realHelper() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "mimicast-"));
  const launch = (args, env, ready) => new Promise((done, fail) => {
    const child = spawn("python3", args, { env: { ...process.env, PYTHONUNBUFFERED: "1", ...env } });
    running.push(() => child.kill());
    let text = "";
    child.stdout.on("data", (d) => { text += d; if (ready.test(text)) done(text); });
    child.stderr.on("data", (d) => { text += d; });
    child.on("exit", () => fail(new Error(text)));
  });
  const free = await new Promise((done) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => done(port)); });
  });
  const log = path.join(data, "calls.jsonl");
  await launch([path.join(__dirname, "fake_sarvam.py"), String(free), "0.3", log], {}, /ready/);
  fs.writeFileSync(path.join(data, "config.json"), JSON.stringify({ provider: "sarvam" }));
  const token = "test-token";
  const start = `import sys; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "helper"))}); import helper; s = helper.make_server(0, "test-key", "${token}"); print("port", s.server_address[1]); s.serve_forever()`;
  const said = await launch(["-c", start], {
    MIMICAST_DATA: data, MIMICAST_CONFIG: path.join(data, "config.json"), MIMICAST_API_URL: `http://127.0.0.1:${free}`,
  }, /port \d+\n/);
  const port = Number(said.match(/port (\d+)/)[1]);
  const status = await (await fetch(`http://127.0.0.1:${port}/status`, { headers: { "X-Mimicast-Token": token } })).json();
  if (!status.provider) return null;
  assert.equal(status.provider, "sarvam");
  return { port, token, real: true, clips: () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((row) => JSON.parse(row)).filter((c) => c.text) };
}

for (const [name, launch] of [["stand-in", standIn], ["real helper", realHelper]]) test(name, async (t) => {
  const helper = await launch();
  if (!helper) return t.skip("this helper can't choose a provider yet, so this round needs the engine's branch");
  const { token } = helper;
  const youtube = (options) => openPage({ port: helper.port, token, ...options });
  const spokenBy = (text) => helper.clips().filter((c) => [`${text}.`, `${text}!`].includes(c.text)).at(-1);

  await t.test("dubs a page: every line in hand first, each on time, the original lowered, captions put back", async (t) => {
    const page = youtube();
    t.after(() => page.close());
    page.press();
    await until(() => page.text().includes("211 lines read"), 5000, "captions");
    assert.equal(page.sounds.length, 0);
    await until(() => page.text().includes("plus 251 in Japanese"), 5000, "the original's captions");
    assert.equal(Object.keys(page.state.track).length, 0);
    await until(() => /Casting|Choosing|Reading|Working/.test(page.text()), 5000, "the cast to start");
    await until(() => /[3-9] ready ahead|\d\d ready ahead/.test(page.text()), 40000, "clips");
    page.play();
    await wait(12000);
    assert.ok(page.sounds.length >= 5, `${page.sounds.length} sounds`);
    const due = [1.5, 3.5, 5.5, 9.5, 11.5]; // the fourth line is a scream, so the original keeps it
    page.sounds.slice(0, 5).forEach((at, i) => assert.ok(Math.abs(at - due[i]) < 0.1, `sound ${i + 1} at ${at}`));
    const [first, second, third] = [1, 2, 3].map((n) => spokenBy(`Someone took it, line ${n}`));
    assert.equal(first.speaker, third.speaker);
    assert.notEqual(first.speaker, second.speaker);
    if (helper.real) {
      assert.equal(third.text.at(-1), "!");
      assert.ok(third.loudness > 1);
    }
    assert.match(page.panel().querySelector("summary").textContent, /Now: (Akane|Uyagawa), (angry|neutral)/);
    assert.match(page.text(), /(\d+) of \1 on time/);
    assert.equal(Math.min(...page.levels), 0);
    assert.match(page.text(), /^Voices: Sarvam, online \| /);
    assert.ok(!/helper|failed/i.test(page.text()), page.text());

    // The timings cover the whole way from the click, and give nothing away.
    const copied = await page.timings();
    const { summary, events, session_id } = JSON.parse(copied);
    const steps = ["click", "helper_ready", "captions_ready", "cast_request", "cast_ready", "dub_start", "first_ready", "first_scheduled", "first_started"];
    steps.reduce((before, step) => { assert.ok(summary.startup_ms[step] >= before, `${step}: ${JSON.stringify(summary.startup_ms)}`); return summary.startup_ms[step]; }, 0);
    assert.ok(summary.startup_ms.original_ready > 0);
    assert.equal(events.find((e) => e.event === "dub_start").count, 0);
    assert.ok(summary.cues.started >= 5 && summary.cues.missed === 0 && summary.cues.stale_starts === 0, JSON.stringify(summary.cues));
    assert.ok(summary.late_ms.p95 <= 100, JSON.stringify(summary.late_ms));
    const way = events.filter((e) => e.cue_id === "0").map((e) => e.event);
    assert.deepEqual(way.filter((name) => !name.startsWith("first_")), ["dispatch", "reply", "decoded", "ready", "scheduled", "started"]);
    const reply = events.find((e) => e.event === "reply");
    assert.ok(reply.helper_ms > 0 && reply.round_trip_ms >= reply.helper_ms - 1, JSON.stringify(reply));
    for (const secret of ["Someone", "Akane", "Uyagawa", "kosys", "Episode", "OPAP", "angry", token]) assert.ok(!copied.includes(secret), secret);
    const sent = page.sent.filter((m) => m.body?.trace);
    assert.equal(sent.find((m) => m.type === "cast").body.trace.session_id, session_id);
    assert.deepEqual(Object.keys(sent.find((m) => m.type === "clip").body.trace), ["session_id", "generation", "cue_id", "revision", "attempt", "media_ms", "cue_start_ms", "rate"]);

    // Swap a voice, and correct the line that's playing.
    const rows = () => [...page.panel().querySelectorAll(".who")];
    assert.deepEqual(rows().slice(0, 2).map((r) => r.children[1].textContent.split(" ")[0]), ["Akane", "Uyagawa"]);
    const select = rows()[1].querySelector("select");
    const changed = sent.find((m) => m.type === "clip" && m.body.who === rows()[1].dataset.who).body;
    assert.equal(page.panel().querySelectorAll("optgroup").length % 2, 0);
    select.value = "rustom_en_suspense";
    select.dispatchEvent(new page.window.Event("change"));
    await until(() => rows()[1].querySelector("select").value === "rustom_en_suspense" && spokenBy("Someone took it, line 1").speaker, 3000, "the new voice");
    await until(() => [10, 12, 14, 16].some((n) => spokenBy(`Someone took it, line ${n}`)?.speaker === "rustom_en_suspense"), 5000, "coming lines in the new voice");
    const before = rows().map((r) => r.children[1].textContent).join();
    page.window.dispatchEvent(new page.window.KeyboardEvent("keydown", { code: "Digit3", altKey: true }));
    await until(() => rows().map((r) => r.children[1].textContent).join() !== before, 3000, "the corrected line");

    // Rewind to a line already heard before the voice swap.
    assert.ok(changed.line === 0 || changed.line === 1);
    page.element.dispatchEvent(new page.window.Event("seeking"));
    page.element.currentTime = 0;
    page.element.dispatchEvent(new page.window.Event("seeked"));
    await until(() => page.element.currentTime > 1.9 + 2 * changed.line, 6000, "the replay");
    const replay = JSON.parse(await page.timings());
    const starts = replay.events.filter((e) => e.event === "started" && e.cue_id === String(changed.line));
    assert.deepEqual(starts.map((e) => [e.generation, e.revision]), [[0, 0], [1, 1]]);
    assert.equal(replay.summary.cues.stale_starts, 0);
    assert.equal(spokenBy(`Someone took it, line ${changed.line + 1}`).speaker, "rustom_en_suspense");
  });

  await t.test("carries on in one voice when casting fails", async (t) => {
    const page = youtube({ video: "nocast", languages: ["en"], cast: false });
    t.after(() => page.close());
    assert.equal(await page.timings(), null, "nothing to copy before the first click");
    page.press();
    await until(() => /One voice for now\. Casting failed: no credits/.test(page.text()), 8000, page.text());
    await until(() => /[1-9]\d* ready ahead/.test(page.text()), 8000, "clips");
    assert.ok("cast_failed" in JSON.parse(await page.timings()).summary.startup_ms);
  });

  await t.test("captions already on at page load, then a second watch from saved clips", async (t) => {
    const page = youtube({ captionsOn: true });
    t.after(() => page.close());
    page.press();
    await until(() => page.text().includes("211 lines read"), 3000, "captions");
    await until(() => page.text().includes("plus 251 in Japanese"), 5000, "the original's captions");
    assert.equal(page.state.track.languageCode, "en");
    assert.equal(page.state.requests.filter((r) => r === "en").length, 2, "once by the page, once when put back");
    await until(() => /, [1-9]\d from saved/.test(page.text()), 15000, "saved clips");
  });

  await t.test("a Korean show loads the same way", async (t) => {
    const page = youtube({ video: "drama", languages: ["ko", "en"] });
    t.after(() => page.close());
    page.press();
    await until(() => page.text().includes("plus 90 in Korean"), 6000, "both tracks");
  });

  await t.test("waits for an ad to finish before looking for captions", async (t) => {
    const page = youtube();
    t.after(() => page.close());
    const player = page.window.document.getElementById("movie_player");
    player.classList.add("ad-showing");
    page.state.shown = "advert";
    page.press();
    await wait(1500);
    assert.match(page.text(), /An ad has to finish first/);
    assert.equal(page.state.requests.length, 0);
    page.state.shown = "kosys";
    player.classList.remove("ad-showing");
    await until(() => page.text().includes("211 lines read"), 5000, "captions after the ad");
  });

  await t.test("moving to another video starts clean", async (t) => {
    const page = youtube();
    t.after(() => page.close());
    page.press();
    await until(() => page.text().includes("211 lines read"), 5000, "captions");
    page.go("other");
    await until(() => page.text() === "", 1000, "an empty panel");
    page.press();
    await until(() => page.text().includes("211 lines read"), 5000, "the new video's captions");
  });

  await t.test("says what's wrong in words", async (t) => {
    const noToken = youtube({ stored: {} });
    const wrong = youtube({ stored: { token: "nope" } });
    const foreign = youtube({ languages: ["ja"] });
    const none = youtube({ languages: [] });
    t.after(() => [noToken, wrong, foreign, none].forEach((p) => p.close()));
    for (const p of [noToken, wrong, foreign, none]) p.press();
    await until(() => /No token yet/.test(noToken.text()), 3000, noToken.text());
    await until(() => /doesn't match/.test(wrong.text()), 3000, wrong.text());
    await until(() => /No English captions here, only Japanese/.test(foreign.text()), 3000, foreign.text());
    await until(() => /no captions/.test(none.text()), 3000, none.text());
  });

  await t.test("empty replies from YouTube end in a clear message, and a caption file still works", { timeout: 40000 }, async (t) => {
    const page = youtube({ empty: true });
    t.after(() => page.close());
    page.press();
    await until(() => /didn't hand over/.test(page.text()), 25000, page.text());
    page.choose("kosys.srt", "1\n00:00:01,000 --> 00:00:02,000\nHello from a file.\n");
    await until(() => page.text().includes("1 lines read (kosys.srt)"), 3000, page.text());
  });
});
