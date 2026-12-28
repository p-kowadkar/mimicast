"use strict";
// What the real page does when a source can't or mustn't be used.
//   STUDIO_PYTHON=../benchmarks/.venv/bin/python node tests/refuse.js <folder made by fixture.py>
const assert = require("node:assert/strict"), http = require("node:http"), path = require("node:path");
const { launch, serve, wait } = require("./browser.js");
const folder = process.argv[2];

// A stream that looks like a shared tab, with one thing changed.
const share = (change) => `navigator.mediaDevices.getDisplayMedia = async () => {
  const canvas = document.createElement("canvas"); canvas.getContext("2d");
  const stream = canvas.captureStream(5), [video] = stream.getVideoTracks();
  const sound = new AudioContext(), out = sound.createMediaStreamDestination();
  stream.addTrack(out.stream.getAudioTracks()[0]);
  video.getSettings = () => ({ displaySurface: "browser" });
  ${change}
  globalThis.offered = stream.getTracks();
  return stream;
}; document.getElementById("tab").click()`;
const text = "document.getElementById('state').textContent";

(async () => {
  const quiet = http.createServer((_, reply) => { reply.setHeader("Content-Type", "text/html"); reply.end("<title>Studio fixture</title><h1>Nothing plays here</h1>"); }).listen(0, "127.0.0.1");
  await new Promise((r) => quiet.on("listening", r));
  const server = await serve(), browser = await launch(["--auto-select-tab-capture-source-by-title=Studio fixture"]);
  try {
    await browser.tab(`http://127.0.0.1:${quiet.address().port}/`);
    const page = await browser.tab(server.link);
    await page.send("Page.bringToFront");
    const ready = () => page.until("!document.getElementById('tab').disabled", 40000, "ready");
    await ready();
    for (const [change, words] of [
      ["video.getSettings = () => ({ displaySurface: 'monitor' });", /browser tab, not a window/],
      ["stream.removeTrack(stream.getAudioTracks()[0]);", /came without sound/],
      ["video.getCaptureHandle = () => ({ handle: 'mimicast-studio' });", /studio itself/],
      ["throw new DOMException('no', 'NotAllowedError');", /No tab was shared/],
    ]) {
      await page.run(share(change));
      await ready();
      assert.match(await page.run(text), words);
      assert.ok(await page.run("globalThis.studioShow == null && (globalThis.offered || []).every((t) => t.readyState === 'ended')"));
      console.log("refused:", words.source);
    }
    // Back to Chrome's own sharing, with a tab that makes no sound.
    await page.run("delete navigator.mediaDevices.getDisplayMedia; document.getElementById('tab').click()");
    await page.until(`/No sound is arriving/.test(${text})`, 25000, "silence notice");
    console.log("noticed: a silent tab");
    const second = await browser.tab(server.link);
    await second.until("!document.getElementById('tab').disabled", 10000, "second page");
    await second.files("#video", [path.join(folder, "scene.webm")]);
    await second.until(`/already playing in another tab/.test(${text})`, 10000, "second page refused");
    console.log("refused: a second studio page");
    await page.send("Page.bringToFront");
    await page.run("document.getElementById('stop').click()");
    await ready();
    await page.files("#video", [path.join(folder, "scene.webm")]);
    await page.until("studioShow?.deck.edge > 0", 20000, "file");
    server.stop();
    await page.until(`/server has stopped/.test(${text}) && !globalThis.studioShow`, 10000, "server loss");
    await wait(200);
    console.log("stopped cleanly: the server went away");
    assert.deepEqual(page.errors.filter((e) => !/Permissions policy|ERR_|Failed to load/.test(e)), []);
  } catch (error) { console.log("FAILED", error.message); process.exitCode = 1; }
  finally { await browser.close(); server.stop(); quiet.close(); }
})();
