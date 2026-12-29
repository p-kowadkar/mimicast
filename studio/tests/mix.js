"use strict";
// Render the production mix with Chrome's audio engine. No tab capture, server or audio device.
const fs = require("node:fs"), assert = require("node:assert/strict");
const { launch } = require("./browser.js");

async function render() {
  const rate = 48000;
  const context = new OfflineAudioContext(1, rate * 2.5, rate);
  const deck = new StudioDeck.Deck({ context });
  const flat = (length, value) => {
    const b = context.createBuffer(1, Math.round(length * rate), rate);
    b.getChannelData(0).fill(value);
    return b;
  };
  deck.add({ at: 0, seconds: 1.6, dialogue: flat(1.6, 0.25), background: flat(1.6, 0.125) });
  deck.line({ id: "first", start: 0.2, end: 1.3, length: 0.3, buffer: flat(0.3, 0.0625) });
  deck.line({ id: "last", start: 1.4, end: 1.6, length: 0.7, buffer: flat(0.7, 0.0625) });
  deck.finish();
  deck.tick();
  const pauses = [0.8, 1.76, 2.33].map((at) => context.suspend(at));
  const rendered = context.startRendering();
  for (const [index, pause] of pauses.entries()) {
    await pause;
    deck.tick();
    if (!index) { deck.pause(); deck.resume(); }
    await context.resume();
  }
  const mix = (await rendered).getChannelData(0);
  return [0.1, 0.32, 0.98, 1.56, 1.96, 2.37].map((at) => mix[Math.round(at * rate)]);
}

(async () => {
  const browser = await launch();
  try {
    const page = await browser.tab("about:blank");
    await page.run(fs.readFileSync(require.resolve("../web/deck.js"), "utf8"));
    const samples = await page.run("(" + render.toString() + ")()");
    console.log("Mix samples", samples);
    assert.deepEqual(samples, [0.375, 0.1875, 0.125, 0.1875, 0.0625, 0]);
    assert.deepEqual(page.errors, []);
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
