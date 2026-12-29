"use strict";
// One caption can hold more than one speaker. It's only split where the caption itself marks the change.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { parse, fromRows } = require("../extension/lib/captions.js");
const { StandIn } = require("./stand_in.js");
const { youtube, wait, until, ROOT } = require("./youtube.js");

const srt = (text) => `1\n00:00:01,000 --> 00:00:04,000\n${text}\n`;
const json3 = (...segs) => JSON.stringify({ events: [{ tStartMs: 1000, dDurationMs: 3000, segs: segs.map((s) => (typeof s === "string" ? { utf8: s } : s)) }] });
const one = (text) => parse(text)[0];
const parts = (line) => line.parts?.map((p) => (p.name ? `${p.name}| ${p.text}` : p.text));
const split = (text) => parts(one(srt(text)));

test("two names on different rows are two parts, in order, without their labels", () => {
  const line = one(srt("MIRA: Where is the boat?\nTOMAS: It left."));
  assert.deepEqual(parts(line), ["MIRA| Where is the boat?", "TOMAS| It left."]);
  assert.equal(line.text, "Where is the boat? It left.");
  assert.equal(line.raw, "MIRA: Where is the boat? TOMAS: It left.");
  assert.deepEqual([line.index, line.start, line.end], [0, 1, 4]);
  assert.deepEqual(split("Mira: Where is it?\nTomás: Gone."), ["Mira| Where is it?", "Tomás| Gone."]);
  assert.deepEqual(split("アカネ：どこ？\nトマス：あそこ。"), ["アカネ| どこ？", "トマス| あそこ。"]);
  assert.deepEqual(split("मीरा: नाव कहाँ है?\nतोमस: चली गई।"), ["मीरा| नाव कहाँ है?", "तोमस| चली गई।"]);
  assert.deepEqual(split("JEAN-LUC: Stop.\nWOMAN 2: Why?"), ["JEAN-LUC| Stop.", "WOMAN 2| Why?"]);
});

test("wrapped rows stay with whoever is talking, and someone can come back", () => {
  assert.deepEqual(split("MIRA: Where is\nthe boat?\nTOMAS: It left.\nMIRA: Oh."), ["MIRA| Where is the boat?", "TOMAS| It left.", "MIRA| Oh."]);
  assert.deepEqual(split("MIRA:\nWhere is it?\nTOMAS:\nGone."), ["MIRA| Where is it?", "TOMAS| Gone."]);
  assert.deepEqual(split("- Where were you\nlast night?\n- Home."), ["Where were you last night?", "Home."]);
});

test("WebVTT voice tags, wherever they are in the cue", () => {
  const vtt = (text) => one(`WEBVTT\n\n00:01.000 --> 00:04.000\n${text}\n`);
  assert.deepEqual(parts(vtt("<v Mira>Where is it?</v> <v.loud Tom &amp; Co>Gone.</v>")), ["Mira| Where is it?", "Tom & Co| Gone."]);
  assert.deepEqual(parts(vtt("<v Mira>Where\n<i>is</i> it?\n<v Tomas>Gone.")), ["Mira| Where is it?", "Tomas| Gone."]);
  assert.equal(vtt("<v Mira>Where is it?\n<v Tomas>Gone.").text, "Where is it? Gone.");
  for (const same of ["<v Mira>Where is it?</v>", "<v Mira>Where</v>\n<v Mira>is it?</v>", "<v Mira>Where is it?</v>\n<v Tomas>[sighs]</v>"]) {
    assert.equal(vtt(same).parts, undefined);
    assert.equal(vtt(same).text, "Where is it?");
  }
});

test("paired dashes on their own rows", () => {
  assert.deepEqual(split("- Is it late?\n- Very."), ["Is it late?", "Very."]);
  assert.deepEqual(split("–Really?\n–Yes"), ["Really?", "Yes"]);
  assert.equal(one(srt("- Really?\n- Yes")).text, "Really? Yes");
  assert.equal(one(srt("- Yes\n- Really?")).text, "Yes. Really?", "a stop between two people");
  assert.deepEqual(split("- MIRA: Is it late?\n- TOMAS: Very."), ["MIRA| Is it late?", "TOMAS| Very."]);
  assert.deepEqual(split("- 遅い？\n- うん"), ["遅い？", "うん"]);
});

test("chevrons mark a change, even in the middle of a row", () => {
  assert.deepEqual(split(">> Is it late?\n>> Very."), ["Is it late?", "Very."]);
  assert.deepEqual(split("Is it late? &gt;&gt; Very."), ["Is it late?", "Very."]);
  for (const single of [">> Is it late?", "Shift it: 8 >> 2 is 2.", ">>> Good evening."]) assert.equal(split(single), undefined, single);
});

test("the same marks in YouTube's formats and off the page", () => {
  const want = ["MIRA| Where is it?", "TOMAS| Gone."];
  const rows = "MIRA: Where is it?\nTOMAS: Gone.";
  const segment = { simpleText: rows, timestamp: "0:01" };
  assert.deepEqual(parts(one(json3("MIRA: Where", " is it?", "\n", "TOMAS: Gone."))), want);
  assert.deepEqual(parts(one('<timedtext format="3"><body><p t="1000" d="3000">MIRA: Where is it?<br/>TOMAS: Gone.</p></body></timedtext>')), want);
  assert.deepEqual(parts(one('<timedtext format="3"><body><p t="1000" d="3000">MIRA: Where is it?\nTOMAS: Gone.</p></body></timedtext>')), want);
  assert.deepEqual(parts(one(`<transcript><text start="1" dur="3">${rows}</text></transcript>`)), want);
  assert.deepEqual(parts(one(JSON.stringify({ a: [{ transcriptSegmentViewModel: segment }] }))), want);
  assert.deepEqual(parts(one(JSON.stringify({ a: [{ transcriptSegmentRenderer: { startMs: "1000", endMs: "4000", snippet: { runs: [{ text: "MIRA: Where is it?\n" }, { text: "TOMAS: Gone." }] } } }] }))), want);
  assert.deepEqual(parts(fromRows([{ time: "0:01", text: "MIRA: Where is it?TOMAS: Gone.", rows }])[0]), want);
});

test("a part has a time only where the captions give one", () => {
  const starts = (line) => line.parts.map((p) => p.start);
  assert.deepEqual(starts(one(json3({ utf8: "- Late?" }, { utf8: "\n" }, { utf8: "- Very.", tOffsetMs: 1400 }))), [1, 2.4]);
  assert.deepEqual(starts(one(json3({ utf8: "Late?" }, { utf8: " >>", tOffsetMs: 900 }, { utf8: " Very.", tOffsetMs: 1100 }))), [1, 1.9]);
  assert.deepEqual(starts(one('<timedtext format="3"><body><p t="1000" d="3000"><s>- Late?\n</s><s t="1400">- Very.</s></p></body></timedtext>')), [1, 2.4]);
  assert.deepEqual(parts(one(json3({ utf8: "<v Mira>Late? <v" }, { utf8: " Tomas>Very.", tOffsetMs: 1400 }))), ["Mira| Late?", "Tomas| Very."], "and it never shows");
  assert.deepEqual(starts(one(json3("- Late?\n- Very."))), [undefined, undefined]);
  assert.deepEqual(starts(one(json3({ utf8: "- Late?\n- Very", tOffsetMs: 0 }, { utf8: " late.", tOffsetMs: 1400 }))), [1, undefined], "a time in the middle of a part isn't its start");
  assert.deepEqual(starts(one(json3({ utf8: "- Late?\n" }, { utf8: "- Very.", tOffsetMs: 9000 }))), [1, undefined], "nor one outside the caption");
});

test("ordinary captions are never split", () => {
  for (const text of [
    "I told you to leave\nthe lamp on.", "Where is it?\nIt's gone.", "He left.\nShe stayed.\nWe waited.",
    "- Is it late?", "I was going to\n- wait.", "Is it late?\n- Very.", "It was late --\n-- very late.", "—and then\n—he left.",
    "Buy these:\n- Milk.\n- Eggs.", "- Milk\n- Eggs\n- Bread", "- two cups.\n- one spoon.", "1. Mix.\n2. Pour.", "-5 degrees.\n-10 degrees.",
    "10:30: The train.\n11:15: The boat.", "It's 10:30.\nWe left at 9:15.", "Mary-\nJane is here.", "Jean-Luc: Wait\nfor Mary-Jane.",
    "MIRA: Where is it?\nMIRA: Tell me.", "Mira: Where is it?\nMIRA: Tell me.", "MIRA: Where is it?\nIt was here.",
    "He said: go.\nShe said: no.", "Listen: it's gone.\nLook: the boat.", "Breakfast: Eggs.\nLunch: Soup.", "Monday: Closed.\nTuesday: Open.",
    "STEP 1: Mix.\nSTEP 2: Pour.", "TIME: 10:30.\nPLACE: The pier.", "NOTE: Wet paint.\nWARNING: No swimming.", "Flour: two cups\nSugar: one cup",
    "Music: Slow piano.\nLaughter: Far away.", "[MIRA] Wait.\n[door slams]", "[door slams]\nWait.", "(sighs)\nFine.",
    "- [door slams]\n- Wait.", "MIRA: Wait.\nMUSIC: Slow piano.", "MIRA: Wait.\nTOMAS: [sighs]", "♪ la la ♪\n♪ la la la ♪", "- ♪ la la ♪\n- Wait.",
    "https://a.example\nhttp://b.example", "What?! No...\nYes; no: maybe.",
  ]) assert.equal(split(text), undefined, text);
});

test("labels inside a caption aren't read out, and dialogue isn't lost", () => {
  const text = (rows) => one(srt(rows)).text;
  assert.equal(text("MIRA: Where is it?\nMIRA: Tell me."), "Where is it? Tell me.");
  assert.equal(text("MIRA: Wait.\nTOMAS: [sighs]"), "Wait.");
  assert.equal(text("MIRA: [sighs]\nTOMAS: Wait."), "Wait.");
  assert.equal(text("- Listen: it's gone.\n- What?"), "Listen: it's gone. What?");
  assert.equal(text("Breakfast: Eggs.\nLunch: Soup."), "Breakfast: Eggs. Lunch: Soup.");
  assert.equal(text("Is it late?\n- Very."), "Is it late? Very.");
});

const TWO = "MIRA: Where is it?\nTOMAS: Gone.";
const file = (...rows) => rows.map((text, i) => `${i + 1}\n00:00:0${1 + i * 4},000 --> 00:00:0${3 + i * 4},000\n${text}\n`).join("\n");

test("in the panel", { concurrency: true }, async (t) => {
  const tests = [];
  const check = (name, work, settings = {}) => tests.push(t.test(name, async (t) => {
    const helper = await new StandIn({ labels: true, ...settings }).start();
    const page = youtube({ port: helper.port, token: helper.token });
    t.after(() => { page.close(); helper.stop(); });
    const $ = (selector) => [...page.panel().querySelectorAll(selector)];
    await work({ helper, page, $,
      start: async (text) => { page.choose("script.srt", text); await until(() => /[1-9]\d* ready ahead/.test(page.text()), 8000, page.text()); await wait(150); },
      to: async (time) => { page.element.dispatchEvent(new page.window.Event("seeking")); page.element.currentTime = time; page.element.dispatchEvent(new page.window.Event("seeked")); await wait(120); },
      now: () => $(".on button").map((b) => [...b.children].map((c) => c.textContent).join(" / ")),
      note: () => $(".on .shared").map((p) => p.textContent).join(),
      says: (name) => $(".who").find((row) => row.children[1].textContent.startsWith(name)).children[1].click(),
      clips: () => helper.to("/clip").map((a) => `${a.speaker}: ${a.body.text}`),
    });
  }));

  check("shows the parts of a shared caption and that a choice is for all of it", async (p) => {
    await p.start(file(TWO, "TOMAS: I looked."));
    assert.match(p.page.text(), /2 lines read \(script\.srt\), 1 with more than one speaker/);
    await p.to(1.5);
    assert.deepEqual(p.now(), ["MIRA, whole caption / MIRA: Where is it? / TOMAS: Gone."]);
    assert.match(p.note(), /your choice changes all of it/);
    assert.deepEqual(p.helper.to("/cast")[0].body.lines[0], { index: 0, start: 1, end: 3, text: "MIRA: Where is it? TOMAS: Gone." });
    await p.to(5.5);
    assert.deepEqual([p.now(), p.note()], [["TOMAS / I looked."], ""]);
  });

  check("a held shared caption is corrected whole, once, and replays as one clip", async (p) => {
    await p.start(file(TWO, "TOMAS: I looked."));
    await p.to(1.5);
    p.$(".on button")[0].click();
    await p.to(5.5);
    assert.match(p.now()[0], /^Held: MIRA, whole caption/);
    assert.match(p.note(), /all of it/);
    p.says("TOMAS");
    await until(() => p.helper.to("/cast/edit").length, 3000, "the edit");
    assert.deepEqual(p.helper.to("/cast/edit")[0].body, { provider: "local", video: "kosys", line: 0, who: "2" });
    await wait(150);
    const before = p.page.sounds.length;
    await p.to(0);
    await until(() => p.clips().length === 3, 3000, p.clips().join());
    assert.equal(p.clips()[2], `${p.clips()[1].split(": ")[0]}: Where is it? Gone.`, "in the voice of TOMAS");
    p.page.play();
    await until(() => p.page.element.currentTime > 2, 4000, "the replay");
    assert.equal(p.page.sounds.length - before, 1);
    const copied = await p.page.timings();
    for (const secret of ["MIRA", "TOMAS", "Where", "Gone"]) assert.ok(!copied.includes(secret), secret);
  });

  check("the same on the online voices", async (p) => {
    p.page.choose("script.srt", file(TWO, "TOMAS: I looked."));
    await until(() => /ready ahead/.test(p.page.text()), 8000, p.page.text());
    await p.to(1.5);
    assert.deepEqual(p.now(), ["Akane, whole caption / MIRA: Where is it? / TOMAS: Gone."]);
  }, { labels: false, provider: "sarvam", key: true });

  await Promise.allSettled(tests);
});

test("line breaks in the transcript panel's own rows mark parts too, and what's sent stays the same", async (t) => {
  const helper = await new StandIn().start();
  const rows = [{ time: "0:01", ms: 1000, text: "MIRA: Where is it?<br>TOMAS: Gone." }, { time: "0:05", ms: 5000, text: "I looked." }];
  const page = youtube({ port: helper.port, token: helper.token, empty: true, transcript: { layout: "new", open: true, data: false, rows } });
  t.after(() => { page.close(); helper.stop(); });
  page.press();
  await until(() => /ready ahead/.test(page.text()), 40000, page.text());
  assert.match(page.text(), /1 with more than one speaker/);
  assert.equal(helper.to("/cast")[0].body.lines[0].text, "MIRA: Where is it?TOMAS: Gone.");
});

// Real helper, independent page instances and synthetic waveforms on a free port.
test("part edits, playback and compatibility on a real helper", async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "mimicast-"));
  const start = `import sys; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "helper"))}); import helper
sys.path.insert(0, ${JSON.stringify(__dirname)})
import fake_sarvam
class Voices:
    voices = {"one": {}, "two": {}}
    def require(self, voice): return voice
    def request(self, text, voice): return {"text": text, "speaker": voice, "model": "test", "language_code": "en-US"}
    def speak(self, body, gone=None): return fake_sarvam.tone(.35, 16000)
    def status(self, default): return {"local_available": True, "local_voices": [{"id": "one", "name": "One"}, {"id": "two", "name": "Two"}]}
s = helper.make_server(0, "", "parts-test", local=Voices()); print("port", s.server_address[1]); s.serve_forever()`;
  const child = spawn("python3", ["-B", "-c", start], { env: { ...process.env, PYTHONUNBUFFERED: "1", MIMICAST_DATA: data, MIMICAST_CONFIG: path.join(data, "config.json"), MIMICAST_API_URL: "http://127.0.0.1:9" } });
  t.after(() => { child.kill(); fs.rmSync(data, { recursive: true, force: true }); });
  const port = await new Promise((done, fail) => {
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => { text += d; const found = text.match(/port (\d+)\n/); if (found) done(Number(found[1])); });
    child.on("exit", () => fail(new Error(text)));
  });
  fs.writeFileSync(path.join(data, "config.json"), JSON.stringify({ provider: "local", local_voice: "one" }));
  const ask = async (route, body) => {
    const reply = await fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: { "X-Mimicast-Token": "parts-test", "Content-Type": "application/json" }, body: JSON.stringify({ provider: "local", video: "show", ...body }) });
    return { status: reply.status, data: await reply.json() };
  };
  const lines = parse(file(TWO, "I looked.")).map(({ index, start, end, raw }) => ({ index, start, end, text: raw }));
  const cast = () => ask("/cast", { title: "Show", channel: "Us", lines, original: [] });

  assert.deepEqual((await cast()).data.lines, { 0: ["1", "neutral"], 1: ["0", "neutral"] }, "one speaker for the whole caption");
  await ask("/cast/edit", { line: 0, who: "0" });
  assert.deepEqual((await cast()).data.lines["0"], ["0", "neutral"], "a correction made on the whole caption is still there");

  const turn = await ask("/cast/edit", { who: "1", turn: { line: 0, text: "Gone." } });
  assert.equal(turn.status, 400, "a request of its own kind is refused");
  assert.deepEqual((await cast()).data.lines["0"], ["0", "neutral"], "and changes nothing");

  const hazard = await ask("/cast/edit", { line: 0, part: 1, who: "1" });
  assert.equal(hazard.status, 400, "mixed scopes must not change the whole caption");
  assert.deepEqual((await cast()).data.lines["0"], ["0", "neutral"]);

  const startPage = async (video, input) => {
    const p = youtube({ port, token: "parts-test", video });
    t.after(() => p.close());
    p.choose("script.json3", input);
    await until(() => /[1-9]\d* ready ahead/.test(p.text()), 6000, "fresh audio");
    p.element.currentTime = 1.1;
    await until(() => p.panel().querySelectorAll(".on button[data-turn]").length === 2, 1200, "independent buttons");
    return p;
  };
  const clips = (page) => page.sent.filter((m) => m.type === "clip").map((m) => [m.body.line, m.body.who, m.body.text]);
  const buttons = (page) => [...page.panel().querySelectorAll(".on button[data-turn]")];
  const assign = async (page, selector, who) => {
    page.panel().querySelector(selector).click();
    const sent = page.sent.length;
    page.panel().querySelector('.who[data-who="' + who + '"] button').click();
    const m = await until(() => page.sent.slice(sent).find((m) => m.type === "castEdit"), 1500, "edit");
    await wait(170);
    return m.body;
  };
  const solo = youtube({ port, token: "parts-test", video: "solo" });
  t.after(() => solo.close());
  solo.choose("solo.vtt", "WEBVTT\n\n00:01.000 --> 00:03.000\n<v Mira>Ready?</v>\n\n00:03.000 --> 00:05.000\n<v.loud Jo>Yes!\n\n00:05.000 --> 00:07.000\n<v Mira>Go.");
  await until(() => clips(solo).length === 3, 3000, "three single speakers");
  assert.deepEqual(clips(solo).sort(), [[0, "1", "Ready?"], [1, "2", "Yes!"], [2, "1", "Go."]]);

  const directed = await startPage("directions", json3("<v Mira>[whispering] Wait.</v>\n<v Jo>[shouting] Here.</v>"));
  const asked = directed.sent.filter((m) => m.type === "clip").map((m) => [m.body.text, m.body.hint]);
  assert.deepEqual(asked, [["Wait.", "[whispering]"], ["Here.", "[shouting]"]]);

  const input = file(TWO, "MIRA: Later.");
  const p = await startPage("untimed", input);
  const initial = clips(p);
  assert.ok(initial.some(([i, id, text]) => i === 0 && id === "1" && text === "Where is it?"));
  assert.ok(initial.some(([i, id, text]) => i === 0 && id === "2" && text === "Gone."));
  const body = await assign(p, ".on [data-turn='1']", "1");
  assert.equal(body.turn.line, 0);
  assert.equal(body.line, undefined);
  assert.ok(body.turn.key);
  assert.match(buttons(p)[1].textContent, /MIRA/);
  const q = await startPage("untimed", input);
  assert.match(buttons(q)[1].textContent, /MIRA/, "edit survives reload");
  const normal = await assign(q, ".on [data-default]", "2");
  assert.equal(normal.line, 0);
  assert.match(buttons(q)[0].textContent, /TOMAS/);
  assert.match(buttons(q)[1].textContent, /MIRA/, "default leaves individual edits alone");
  const all = await assign(q, ".on [data-all]", "2");
  assert.deepEqual({ ...all.turn }, { line: 0, all: true });
  assert.ok(buttons(q).every((b) => b.textContent.includes("TOMAS")));
  const r = await startPage("untimed", input);
  assert.ok(buttons(r).every((b) => b.textContent.includes("TOMAS")), "apply to all survives reload");
  const timed = await startPage("timed", json3({ utf8: "<v Mira>Late? <v" }, { utf8: " Tomas>Very.", tOffsetMs: 1400 }));
  assert.deepEqual(clips(timed), [[0, "1", "Late?"], [0, "2", "Very."]]);
  timed.element.currentTime = 0;
  timed.play();
  await until(() => timed.sounds.length === 2, 3000, "second timestamp");
  assert.ok(Math.abs(timed.sounds[0] - 1) < .06);
  assert.ok(Math.abs(timed.sounds[1] - 2.4) < .06);
  const trace = await timed.timings();
  assert.doesNotMatch(trace, /Mira|Tomas|Late\?|Very\./);
  assert.ok(!trace.includes(body.turn.key));
});

// Voice-marked captions share the parent ID at the helper, but not a booking.
const { Dubber, group } = require("../extension/lib/dubber.js");
const { sequence } = require("../extension/lib/audio.js");
const { Trace } = require("../extension/lib/trace.js");
const voiceLine = (second, start) => ({ index: 0, start: 1, end: 4, text: "Yes. No.", turns: [
  { text: "Yes.", who: "1" }, { text: "No.", who: second, start },
] });

test("untimed replies retain their order and pitch across sample rates", () => {
  const a = { samples: new Float32Array(800).fill(.25), rate: 8000 };
  const b = { samples: new Float32Array(3200).fill(-.5), rate: 16000 };
  const joined = sequence([a, b], .04);
  assert.equal(joined.rate, 16000);
  assert.equal(joined.samples.length, 5440);
  assert.ok(joined.samples.subarray(0, 1600).every((v) => v === .25));
  assert.ok(joined.samples.subarray(1600, 2240).every((v) => v === 0));
  assert.ok(joined.samples.subarray(2240).every((v) => v === -.5));
});

test("timed replies constrain long speech and survive coincident, unrelated cues", () => {
  const lines = [voiceLine("1", 1.12), { index: 1, start: 1, end: 2, who: "1", text: "Hello." }];
  const units = group(lines);
  assert.deepEqual(units.map((u) => u.index), ["0.0", 1, "0.1"]);
  const player = new Dubber({ lines });
  const first = player.units[0];
  player.clips.set(first, { samples: new Float32Array(16000), rate: 16000 });
  const plan = player.plan(first);
  assert.ok(plan.cut > .5);
  assert.ok(plan.lasts > 0 && plan.lasts < .12);
  assert.equal(group([voiceLine("2", 1)]).length, 1, "coarse equal times stay sequential");
});

test("untimed replies ignore a superseded voice even if its audio arrives last", async () => {
  const trace = new Trace({ session: "late" });
  const requests = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const dubber = new Dubber({
    lines: [voiceLine("2")], video: { currentTime: 0, playbackRate: 1 }, context: { currentTime: 0 }, trace,
    getClip: async ({ who }) => {
      requests.push(who);
      if (who === "2") await blocked;
      return { samples: new Float32Array(800).fill(Number(who) / 4), rate: 8000, saved: false };
    },
  });
  dubber.running = true;
  const old = dubber.units[0];
  const stale = dubber.fetch(old, 0);
  await wait(0);
  dubber.assign([voiceLine("3")]);
  const current = dubber.units[0];
  assert.notEqual(old, current);
  await dubber.fetch(current, 0);
  release();
  await stale;
  assert.deepEqual(requests, ["1", "2", "1", "3"]);
  assert.equal(dubber.clips.has(old), false);
  assert.equal(dubber.clips.get(current).samples.at(-1), .75);
  assert.equal(dubber.loading.size, 0);
  assert.equal(trace.summary().cues.stale_starts, 0);
  assert.equal(trace.summary().letters.voiced, 14, "include new speech discarded before playback");
});
