const test = require("node:test");
const assert = require("node:assert/strict");
const {Rolling, compareWindows} = require("./rolling.js");

test("busy inference drops backlog, bounds context and flushes the partial tail", async () => {
  let now = 0;
  const sizes = [];
  const run = new Rolling(16, 10, async samples => {
    sizes.push(samples.length);
    return {turns: [{start: 0, end: 1, speaker: 1}]};
  }, () => now);
  run.append(new Float32Array(10));
  run.append(new Float32Array(120));
  now = 13000;
  await run.pending;
  run.append(new Float32Array(15));
  await run.pending;
  now = 15000;
  const [original] = await run.finish();
  assert.deepEqual(sizes, [10, 120, 120]);
  assert.equal(original.length, 145);
  assert.equal(run.skipped, 12);
  assert.equal(run.windows[0].available, 13);
  assert.equal(run.windows.at(-1).turns[0].start, 2.5);
});

test("deadlines use response time, and swapped IDs do not imply a correction", () => {
  const spans = [{start: 0, end: .7, voice: 0}, {start: 1, end: 2, voice: 1}];
  const turns = (a, b) => spans.map((s, i) => ({...s, speaker: i ? b : a}));
  const windows = [{end: 2, available: 2.1, turns: turns(4, 4)},
                   {end: 3, available: 3.1, turns: turns(9, 2)}];
  const result = ms => compareWindows(windows, turns(2, 9), spans, "speaker", ms);
  assert.equal(result(1000).available, 0);
  assert.equal(result(1100).revised, 1);
  assert.equal(result(1500).correct, 0);
  assert.equal(result(3000).correct, 1);
  assert.equal(result(3000).revised, 0);
  assert.equal(result(3000).firstDecision.p50, 1100);
  assert.equal(compareWindows(windows, [], spans, "character", 3000).available, 0);
});

test("a missing reply cannot become a prediction", async () => {
  const run = new Rolling(4, 10, async () => { throw Error("offline"); });
  run.append(new Float32Array(15));
  await assert.rejects(run.finish(), /offline/);
  assert.equal(run.windows.length, 0);
});

test("no truth labels on a live tab, ambiguous or very short matches abstain", () => {
  const spans = [{start: 0, end: 1}, {start: 1, end: 2}];
  const final = spans.map((s, i) => ({...s, speaker: i}));
  const windows = [
    {end: 1.1, available: 1.2, turns: [final[0], {...final[1], end: 1.1}]},
    {end: 2, available: 2, turns: [...final, {...final[1], speaker: 0}]},
    {end: 2.1, available: 2.2, turns: final}
  ];
  const early = compareWindows(windows, final, spans, "speaker", 1000);
  assert.equal(early.available, 0);
  assert.equal(early.firstDecision.p50, 1200);
  const later = compareWindows(windows, final, spans, "speaker", 1500);
  assert.equal(later.available, 1);
  assert.equal(later.revised, 0);
  assert.equal(later.correct, null);
});
