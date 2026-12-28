"use strict";
// Telling the panel who speaks: one line at a time, with lines at the same moment and slow answers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { StandIn, LOCAL } = require("./stand_in.js");
const { youtube, wait, until } = require("./youtube.js");

const clock = (s) => `00:00:${String(Math.floor(s)).padStart(2, "0")},${String(Math.round((s % 1) * 1000)).padStart(3, "0")}`;
const srt = (rows) => rows.map(([start, end, text], i) => `${i + 1}\n${clock(start)} --> ${clock(end)}\n${text}\n`).join("\n");
const PAIR = [[1, 3, "The boat is late."], [1, 3, "It always is."], [5, 7, "Bring the lamp."], [9, 11, "Which lamp?"]];

test("in the panel", { concurrency: true }, async (t) => {
  const tests = [];
  const check = (name, work, settings) => tests.push(t.test(name, async (t) => {
    const helper = await new StandIn({ labels: true, ...settings }).start();
    const page = youtube({ port: helper.port, token: helper.token });
    t.after(() => { page.close(); helper.stop(); });
    const $ = (selector) => [...page.panel().querySelectorAll(selector)];
    const seat = (name) => $(".who").find((row) => row.children[1].textContent.startsWith(name));
    await work({
      helper, page, seat, $,
      start: async (rows) => { page.choose("script.srt", srt(rows)); await until(() => /[1-9]\d* ready ahead/.test(page.text()), 8000, page.text()); await wait(150); },
      to: async (time) => { page.element.dispatchEvent(new page.window.Event("seeking")); page.element.currentTime = time; page.element.dispatchEvent(new page.window.Event("seeked")); await wait(120); },
      seats: () => $(".who").map((row) => row.children[1].textContent),
      now: () => $(".on button").map((b) => [...b.children].map((c) => c.textContent).join(" / ")),
      chosen: () => $(".on button").filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => Number(b.dataset.line)),
      line: (index) => $(".on button").find((b) => b.dataset.line === String(index)),
      says: (name) => seat(name).children[1].click(),
      key: (digit) => page.window.dispatchEvent(new page.window.KeyboardEvent("keydown", { code: `Digit${digit}`, altKey: true, cancelable: true })),
      edits: () => helper.to("/cast/edit").map(({ body }) => body),
      clips: () => helper.to("/clip").map((a) => `${a.speaker}: ${a.body.text}`),
      title: () => $("summary")[0].textContent,
      pressed: (label) => $("button").find((b) => b.textContent === label),
    });
  }));

  check("unassigned, named and empty places look different, and no names are made up", async (p) => {
    await p.start([[1, 3, "MIRA: The boat is late."], [5, 7, "It always is."], [9, 11, "Bring the lamp."]]);
    assert.deepEqual(p.seats(), ["No speaker yet (2)", "MIRA (1)", "Speaker 3 (new)"]);
    assert.equal(p.title(), "Cast: 1 known, 2 lines without a speaker");
    assert.deepEqual(p.now(), []);
    await p.to(1.5);
    assert.deepEqual(p.now(), ["MIRA / The boat is late."]);
    assert.equal(p.title(), "Now: MIRA");
    await p.to(5.5);
    assert.equal(p.title(), "Now: No speaker yet");
  });

  check("one click gives the line on now to someone new, by its own number", async (p) => {
    await p.start(PAIR);
    await p.to(5.5);
    p.says("Speaker 2");
    await until(() => p.seats()[1] === "Speaker 2 (1)", 3000, p.seats().join());
    assert.deepEqual(p.edits(), [{ provider: "local", video: "kosys", line: 2, who: "u1" }]);
    assert.deepEqual(p.now(), ["Speaker 2 / Bring the lamp."]);
    assert.equal(p.seats()[2], "Speaker 3 (new)");
    p.says("Speaker 2"); // already theirs
    await wait(150);
    assert.equal(p.edits().length, 1);
  });

  for (const which of [0, 1]) check(`of two lines at the same moment, line ${which + 1} is corrected alone and both replay apart`, async (p) => {
    await p.start(PAIR);
    assert.ok(p.clips().includes(`${LOCAL[0].id}: The boat is late. It always is.`), "one clip to begin with");
    await p.to(1.4);
    assert.deepEqual(p.now(), ["No speaker yet / The boat is late.", "No speaker yet / It always is."]);
    assert.deepEqual(p.chosen(), [1]);
    p.line(which).click();
    assert.deepEqual(p.chosen(), [which]);
    p.says("Speaker 2");
    await until(() => p.seats()[1] === "Speaker 2 (1)", 3000, p.seats().join());
    assert.equal(p.edits()[0].line, which);
    await p.to(0);
    const voice = (i) => LOCAL[i === which ? 1 : 0].id;
    await until(() => [0, 1].every((i) => p.clips().includes(`${voice(i)}: ${PAIR[i][2]}`)), 3000, p.clips().join());
    const before = p.page.sounds.length;
    p.page.play();
    await until(() => p.page.element.currentTime > 1.5, 4000, "the replay");
    assert.equal(p.page.sounds.length - before, 2);
    const { summary } = JSON.parse(await p.page.timings());
    assert.equal(summary.cues.stale_starts, 0);
    assert.equal(p.clips().filter((c) => c.includes("Bring the lamp")).length, 1, "nobody else is asked for again");
  });

  check("A, B, and A again after a long gap: A keeps the voice, and correcting B leaves A alone", async (p) => {
    await p.start([[1, 2, "MIRA: The boat is late."], [3, 4, "TOMAS: It always is."], [20, 21, "MIRA: Bring the lamp."], [23, 24, "Which lamp?"]]);
    await until(() => p.clips().length === 2, 3000, "the first two clips");
    await p.to(8); // the rest is voiced once it's close
    await until(() => p.clips().length === 4, 3000, "all clips");
    const voices = Object.fromEntries(p.clips().map((c) => c.split(": ").reverse()));
    assert.equal(voices["The boat is late."], voices["Bring the lamp."]);
    assert.notEqual(voices["The boat is late."], voices["It always is."]);
    await p.to(23.5);
    p.says("TOMAS");
    await until(() => p.clips().length === 5, 3000, "one new clip");
    assert.equal(p.clips()[4], `${voices["It always is."]}: Which lamp?`);
  });

  check("a held line stays the one to correct while the video goes on", async (p) => {
    await p.start(PAIR);
    p.page.play();
    await p.to(5.2);
    p.line(2).click();
    assert.match(p.now()[0], /^Held: No speaker yet/);
    await p.to(9.5);
    assert.deepEqual(p.now(), ["Held: No speaker yet / Bring the lamp.", "No speaker yet / Which lamp?"]);
    p.key(2);
    await until(() => p.edits().length, 3000, "the edit");
    assert.equal(p.edits()[0].line, 2);
    await wait(150);
    assert.deepEqual(p.chosen(), [3], "then it's let go");
    p.line(3).click();
    await p.to(50);
    assert.deepEqual(p.now(), [], "and it doesn't stay for ever");
    p.key(2);
    await wait(100);
    assert.equal(p.edits().length, 1);
  });

  check("a click counts for the line that was on when it began", async (p) => {
    await p.start(PAIR);
    await p.to(5.5);
    const button = p.seat("Speaker 2").children[1];
    button.dispatchEvent(new p.page.window.Event("pointerdown", { bubbles: true }));
    await p.to(9.5);
    button.dispatchEvent(new p.page.window.MouseEvent("click", { bubbles: true, detail: 1 }));
    await until(() => p.edits().length, 3000, "the edit");
    assert.equal(p.edits()[0].line, 2);
  });

  check("a click that began before Stop, or on another video, changes nothing", async (p) => {
    const errors = [];
    p.page.window.addEventListener("error", (event) => errors.push(event.message));
    const press = () => p.seat("Speaker 2").children[1].dispatchEvent(new p.page.window.Event("pointerdown", { bubbles: true }));
    const release = () => p.seat("Speaker 2").children[1].dispatchEvent(new p.page.window.MouseEvent("click", { bubbles: true, detail: 1 }));
    await p.start(PAIR);
    await p.to(5.5);
    press();
    p.page.press(); // Stop
    release();
    p.page.press();
    await until(() => /ready ahead/.test(p.page.text()), 4000, p.page.text());
    press();
    p.page.go("next");
    await wait(200);
    await p.start(PAIR);
    await p.to(9.5);
    release();
    await until(() => p.edits().length, 1500, "the edit").catch(() => {});
    assert.deepEqual(errors, []);
    assert.deepEqual(p.edits().filter((e) => e.line === 2), []);
  });

  check("works from the keyboard, keeps its place, and leaves plain keys to YouTube", async (p) => {
    await p.start(PAIR);
    await p.to(5.5);
    const button = p.seat("Speaker 2").children[1];
    button.focus();
    button.click();
    await until(() => p.seats()[1] === "Speaker 2 (1)", 3000, p.seats().join());
    assert.equal(p.page.panel().activeElement, p.seat("Speaker 2").children[1]);
    const plain = new p.page.window.KeyboardEvent("keydown", { code: "Digit2", cancelable: true });
    p.page.window.dispatchEvent(plain);
    assert.equal(plain.defaultPrevented, false);
    await wait(100);
    assert.equal(p.edits().length, 1);
  });

  check("changing your mind fast: the last choice wins, however the answers arrive", async (p) => {
    p.helper.editDelays = [500, 0, 0];
    await p.start([...PAIR, [13, 14, "MIRA: This one."]]);
    await p.to(5.5);
    p.key(2); p.key(3); p.key(1); p.key(3);
    await until(() => p.edits().length === 2, 3000, "two requests");
    await wait(300);
    assert.deepEqual(p.edits().map((e) => e.who), ["1", "u2"], "the ones in between are never sent");
    assert.match(p.now()[0], /^Speaker 3/);
    await until(() => p.clips().at(-1) === `${LOCAL[2].id}: Bring the lamp.`, 3000, p.clips().at(-1));
  });

  check("a choice taken back before its answer comes is taken back", async (p) => {
    p.helper.editDelays = [400];
    await p.start(PAIR);
    await p.to(5.5);
    p.key(2);
    await wait(60);
    p.key(1);
    await until(() => p.edits().length === 2, 3000, "both");
    await wait(200);
    assert.match(p.now()[0], /^No speaker yet/);
  });

  check("a slow answer survives Stop, and Dub this starts with it", async (p) => {
    p.helper.editDelays = [500];
    await p.start(PAIR);
    await p.to(5.5);
    p.says("Speaker 2");
    p.page.press();
    p.page.press();
    await until(() => /ready ahead/.test(p.page.text()), 4000, p.page.text());
    await wait(100);
    assert.match(p.now()[0], /^Speaker 2/);
    assert.equal(p.helper.to("/clip").at(-1).body.line >= 2, true);
  });

  check("Cast again warns about corrected lines and cost only on Sarvam", async (p) => {
    await p.start(PAIR);
    const button = p.pressed("Cast again");
    const warning = button.previousElementSibling;
    assert.match(warning.textContent, /Sarvam.*corrected lines.*credit/i);
    assert.equal(warning.hidden, false);
    assert.equal(button.getAttribute("aria-describedby"), warning.id);
  }, { provider: "sarvam", key: true, labels: false });

  check("Cast again waits for a correction on its way, and keeps it", async (p) => {
    p.helper.editDelays = [500];
    await p.start(PAIR);
    assert.doesNotMatch(p.page.text(), /Sarvam.*corrected lines/i);
    await p.to(5.5);
    p.says("Speaker 2");
    p.pressed("Cast again").click();
    await until(() => p.helper.to("/cast").length === 2, 4000, "the second cast");
    const order = p.helper.asked.filter((a) => a.path.startsWith("/cast")).map((a) => a.path);
    assert.deepEqual(order, ["/cast", "/cast/edit", "/cast"]);
    await until(() => /^Speaker 2/.test(p.now()[0]), 4000, p.now().join());
  });

  check("another caption file isn't given the last one's answer", async (p) => {
    p.helper.editDelays = [500];
    await p.start(PAIR);
    await p.to(5.5);
    p.says("Speaker 2");
    p.helper.casts.get("local kosys").old = true;
    const begin = p.helper.read.bind(p.helper);
    p.helper.read = (body) => { p.helper.casts.clear(); return begin(body); }; // other captions, other cast
    p.page.choose("other.srt", srt([[5, 7, "OTTO: Something else."]]));
    await until(() => /1 lines read \(other\.srt\)/.test(p.page.text()) && p.seats()[0] === "OTTO (1)", 4000, p.seats().join());
    await wait(600);
    assert.deepEqual(p.now(), ["OTTO / Something else."]);
  });

  check("moving to another video leaves its panel alone", async (p) => {
    p.helper.editDelays = [400];
    await p.start(PAIR);
    await p.to(5.5);
    p.says("Speaker 2");
    p.page.go("next");
    await wait(700);
    assert.equal(p.page.text(), "");
    assert.deepEqual([p.seats(), p.now()], [[], []]);
  });

  check("a change that isn't saved says so and shows what's true", async (p) => {
    p.helper.editError = "I don't know that character.";
    await p.start(PAIR);
    await p.to(5.5);
    p.says("Speaker 2");
    const voice = p.seat("Speaker 2").querySelector("select");
    voice.value = LOCAL[2].id;
    voice.dispatchEvent(new p.page.window.Event("change"));
    await until(() => /That change wasn't saved: I don't know that character/.test(p.page.text()), 3000, p.page.text());
    assert.match(p.now()[0], /^No speaker yet/);
    assert.equal(p.seat("Speaker 2").querySelector("select").value, LOCAL[1].id);
  });

  check("a voice change reaches all of that speaker's lines and nobody else's", async (p) => {
    await p.start([[1, 2, "MIRA: The boat is late."], [3, 4, "TOMAS: It always is."], [5, 6, "MIRA: Bring the lamp."]]);
    await until(() => p.clips().length === 3, 3000, "all clips");
    const voice = p.seat("TOMAS").querySelector("select");
    voice.value = LOCAL[0].id;
    voice.dispatchEvent(new p.page.window.Event("change"));
    await until(() => p.clips().length === 4, 3000, "one new clip");
    await wait(200);
    assert.deepEqual(p.clips().slice(3), [`${LOCAL[0].id}: It always is.`]);
  });

  check("nothing said or anyone's name gets into the timings", async (p) => {
    await p.start([[1, 3, "MIRA: The boat is late."], [1, 3, "It always is."]]);
    await p.to(1.4);
    p.says("Speaker 3");
    await until(() => p.edits().length, 3000, "the edit");
    await wait(150);
    const copied = await p.page.timings();
    assert.ok(copied.includes('"corrected"'));
    for (const secret of ["MIRA", "Speaker", "boat", "always", "kosys", "mac-", p.helper.token]) assert.ok(!copied.includes(secret), secret);
  });
  await Promise.allSettled(tests);
});
