"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { split, order, bubbles, check } = require("../web/panels.js");
const { FPS, STAGES, choose, camera, plan, at } = require("../web/motion.js");

// Framed, white-filled panels, the hardest kind: only their outline separates them from the paper.
function page(width, height, rects, paper = 255) {
  const data = new Uint8ClampedArray(width * height * 4).fill(paper);
  const dot = (x, y) => data.fill(255 - paper, 4 * (y * width + x), 4 * (y * width + x) + 3);
  for (const [x, y, w, h] of rects) for (let k = 0; k < 2; k++) {
    for (let i = x; i < x + w; i++) { dot(i, y + k); dot(i, y + h - 1 - k); }
    for (let i = y; i < y + h; i++) { dot(x + k, i); dot(x + w - 1 - k, i); }
  }
  return { data, width, height };
}
const near = (found, [x, y, w, h], width, height) => [[found.x * width, x], [found.y * height, y], [found.w * width, w], [found.h * height, h]].forEach(([a, b]) => assert.ok(Math.abs(a - b) < 1.5, `${a} is not ${b}`));

test("panels come out in reading order for either direction, on white or black paper", () => {
  const top = [10, 10, 280, 80], left = [10, 100, 130, 90], right = [150, 100, 140, 90], number = [148, 206, 6, 6];
  for (const paper of [255, 0]) for (const rtl of [true, false]) {
    const found = split(page(300, 220, [top, left, right, number], paper), rtl);
    assert.equal(found.length, 3);
    [top, ...(rtl ? [right, left] : [left, right])].forEach((r, i) => near(found[i], r, 300, 220));
  }
});

test("a tall panel beside two small ones keeps its place", () => {
  const tall = [10, 10, 130, 200], upper = [150, 10, 140, 90], lower = [150, 110, 140, 100];
  split(page(300, 220, [tall, upper, lower]), true).forEach((f, i) => near(f, [upper, lower, tall][i], 300, 220));
  split(page(300, 220, [tall, upper, lower]), false).forEach((f, i) => near(f, [tall, upper, lower][i], 300, 220));
});

test("a page without clear gutters stays whole", () => {
  assert.deepEqual(split(page(50, 50, [])), [{ x: 0, y: 0, w: 1, h: 1 }]);
  assert.equal(split({ data: new Uint8ClampedArray(50 * 50 * 4).fill(128), width: 50, height: 50 }).length, 1);
});

test("lines of text join into bubbles, upright Japanese from the right", () => {
  const level = [{ text: "It was", x: .1, y: .1, w: .3, h: .05 }, { text: "empty.", x: .1, y: .16, w: .3, h: .05 }, { text: "No!", x: .7, y: .12, w: .1, h: .05 }];
  assert.deepEqual(bubbles(level, false).map((b) => b.text), ["It was empty.", "No!"]);
  assert.deepEqual(bubbles(level, true).map((b) => b.text), ["No!", "It was empty."]);
  const upright = [{ text: "空っぽだった", x: .5, y: .1, w: .04, h: .3 }, { text: "箱はもう", x: .55, y: .1, w: .04, h: .2 }];
  assert.deepEqual(bubbles(upright, true).map((b) => b.text), ["箱はもう空っぽだった"]);
  assert.deepEqual(bubbles([{ text: "…", x: 0, y: 0, w: .1, h: .1 }]), []);
  assert.deepEqual(order([{ x: 0, y: .5, w: .4, h: .1 }, { x: 0, y: 0, w: .4, h: .1 }, { x: .5, y: .02, w: .4, h: .1 }]).map((b) => b.x + b.y), [.52, 0, .5]);
});

const panel = (id, w, h, lines = [], more = {}) => ({ id, w, h, motion: "auto", lines: lines.map((seconds, i) => ({ id: `${id}${i}`, seconds })), ...more });
const timed = (panels, stage = STAGES.wide) => plan(panels, stage, (l) => l.seconds);

test("shots hold every voice, never overlap and last whole frames", () => {
  const made = timed([panel("a", 1600, 900, [1.234, 2.5]), panel("b", 1600, 900), panel("c", 1600, 900, [4.01], { seconds: 1 }), panel("d", 1600, 900, [1], { seconds: 6 })]);
  let end = 0;
  for (const shot of made.shots) {
    assert.equal(shot.first, end);
    assert.ok(Number.isInteger(shot.frames));
    end += shot.frames;
    let last = shot.first / FPS;
    for (const line of shot.lines) { assert.ok(line.start > last && line.end < end / FPS); last = line.end; }
  }
  assert.equal(made.frames, end);
  assert.deepEqual(made.shots.map((s) => s.stretched), [false, false, true, false]);
  assert.equal(made.shots[1].frames, 60);
  assert.equal(made.shots[3].frames, 180);
  assert.deepEqual([at(made, 0).index, at(made, made.shots[1].first).index, at(made, made.frames)], [0, 1, null]);
  assert.equal(at(made, Math.round(FPS * (made.shots[0].lines[1].start + 0.5))).line.id, "a1");
});

test("a silent line takes no time and a long strip gets time to be read", () => {
  assert.equal(timed([panel("a", 1600, 900, [0])]).seconds, 2);
  assert.ok(timed([panel("a", 800, 6000)]).seconds > 15);
});

test("the camera suits the panel and shows all of it", () => {
  for (const [name, stage] of Object.entries(STAGES)) for (const [w, h] of [[1600, 900], [1200, 400], [500, 1500], [3000, 300]]) {
    const p = panel("a", w, h), motion = choose(p, stage, 0), views = [0, .25, .5, .75, 1].map((t) => camera(p, stage, motion, t));
    // Some moment shows each corner, and nothing jumps outside the screen entirely.
    for (const [x, y] of [[0, 0], [w, 0], [0, h], [w, h]]) if (motion !== "across" && motion !== "down") {
      assert.ok(views.some((v) => v.x + x * v.scale > -1 && v.x + x * v.scale < stage[0] + 1 && v.y + y * v.scale > -1 && v.y + y * v.scale < stage[1] + 1), `${name} ${w}x${h}`);
    }
    if (motion === "across") { assert.ok(Math.abs(views[0].x + w * views[0].scale - stage[0]) < 1); assert.ok(Math.abs(views[4].x) < 1); }
    if (motion === "down") { assert.ok(Math.abs(views[0].y) < 1); assert.ok(Math.abs(views[4].y + h * views[4].scale - stage[1]) < 1); }
  }
  assert.ok(Math.abs(camera(panel("a", 1200, 400), STAGES.wide, "across", 0, false).x) < 1);
  assert.equal(choose(panel("a", 3000, 300), STAGES.tall, 0), "in");
});

test("moving in keeps the chosen point where it was", () => {
  const p = { ...panel("a", 1600, 900), focus: { x: .2, y: .7 } };
  const [a, b] = [0, 1].map((t) => camera(p, STAGES.wide, "in", t)), spot = (v) => [v.x + 320 * v.scale, v.y + 630 * v.scale].map(Math.round);
  assert.deepEqual(spot(a), spot(b));
  assert.ok(b.scale > a.scale);
});

test("a saved project is only trusted for what it should hold", () => {
  const good = { mimicast: "comic", version: 1, images: ["data:image/png;base64,AAAA"], people: ["Aki", "Aki", ""], voices: { en: { Aki: "a", Nobody: "b" }, "../x": {} },
    panels: [{ image: 0, rect: { x: 0, y: 0, w: 1, h: 1 }, motion: "spin", seconds: 1e9, lines: [{ who: "Nobody", text: "x".repeat(900), words: { en: { text: "Hi", of: "x" }, bad: 3 } }] }] };
  const read = check(good);
  assert.deepEqual([read.people, read.voices.en, read.panels[0].motion, read.panels[0].seconds], [["Aki"], { Aki: "a" }, "auto", null]);
  assert.deepEqual([read.panels[0].lines[0].who, read.panels[0].lines[0].text.length, Object.keys(read.panels[0].lines[0].words)], ["", 500, ["en"]]);
  for (const bad of [null, {}, { ...good, images: ["https://example.com/a.png"] }, { ...good, images: ["data:image/svg+xml;base64,AAAA"] }, { ...good, panels: [{ image: 4, rect: good.panels[0].rect }] }, { ...good, panels: [{ image: 0, rect: { x: 0, y: 0, w: 9, h: 1 } }] }]) assert.throws(() => check(bad));
});
