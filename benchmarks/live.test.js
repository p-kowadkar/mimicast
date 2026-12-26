const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {Recording, WINDOW, HOP, RATE, wav} = require("./live.js");

test("stop, pad and average only the real overlap, including exact block endings", async () => {
  for (const [length, expected] of [[0, 0], [101, 1], [WINDOW, 1], [WINDOW+1, 2],
    [WINDOW+HOP, 2], [WINDOW+HOP+105, 3], [2*WINDOW, 3]]) {
    let count = 0, running = false;
    const run = new Recording(12, async data => {
      assert.equal(running, false);
      running = true;
      await Promise.resolve();
      const end = Math.min(WINDOW, length - HOP * count);
      assert.equal(data[end - 1], .25);
      if (end < WINDOW) assert.equal(data[end], 0);
      const audio = new Float32Array(2 * WINDOW);
      audio.fill(++count, 0, WINDOW);
      audio.fill(-count, WINDOW);
      running = false;
      return {audio, seconds: 1};
    });
    for (let at = 0; at < length; at += 4096) run.append(new Float32Array(Math.min(4096, length-at)).fill(.25));
    const [original, speech, background] = await run.finish();
    assert.equal(count, expected);
    assert.equal(original.length, length);
    assert.equal(speech.length, length);
    if (length) {
      assert.equal(speech[0], 1);
      assert.equal(background.at(-1), -count);
      if (count >= 2) assert.equal(speech[HOP], 1.5);
      if (count >= 3) assert.equal(speech[WINDOW], 2.5);
    }
  }
});

test("the first window starts before capture ends and errors stop later requests", async () => {
  let calls = 0;
  const run = new Recording(9, async () => { calls++; throw Error("offline"); });
  assert.equal(run.append(new Float32Array(WINDOW)), false);
  await run.pending;
  assert.equal(calls, 1);
  assert.equal(run.append(new Float32Array(WINDOW)), true);
  await assert.rejects(run.finish(), /offline/);
  assert.equal(calls, 1);
});

test("audio worklet downmixes stereo, sends the final short chunk and never echoes", () => {
  let Processor;
  const messages = [];
  vm.runInNewContext(fs.readFileSync(__dirname + "/capture.js", "utf8"), {
    AudioWorkletProcessor: class { port = {postMessage: d => messages.push(structuredClone(d))}; },
    registerProcessor: (name, ctor) => { assert.equal(name, "tab-audio"); Processor = ctor; }
  });
  const node = new Processor();
  const output = new Float32Array(128);
  for (let i = 0; i < 33; i++) {
    node.process([[new Float32Array(128).fill(.75), new Float32Array(128).fill(.25)]], [[output]]);
  }
  node.port.onmessage();
  assert.equal(messages[0].length, 4096);
  assert.equal(messages[1].length, 128);
  assert.equal(messages[1][0], .5);
  assert.equal(messages[2], null);
  assert.equal(node.process([[]]), false);
  assert.ok(output.every(x => !x));
});

test("wave files have a valid mono header and clamp peaks", async () => {
  const data = new DataView(await wav(new Float32Array([-1.5, 0, 1.1])).arrayBuffer());
  assert.equal(data.getUint32(24, true), RATE);
  assert.equal(data.getUint32(40, true), 6);
  assert.equal(data.getInt16(44, true), -32767);
  assert.equal(data.getInt16(48, true), 32767);
});

test("the page requires a tab with audio, releases sharing and clears playback", async () => {
  const {JSDOM} = require("../tests/node_modules/jsdom");
  const dom = new JSDOM(fs.readFileSync(__dirname + "/index.html", "utf8"));
  const {window} = dom;
  const {document} = window;
  const el = id => document.getElementById(id);
  window.HTMLMediaElement.prototype.pause = window.HTMLMediaElement.prototype.load = () => {};
  let surface = "window", tracks = [], audio = true, ended = 0;
  const navigator = {mediaDevices: {async getDisplayMedia(options) {
    assert.equal(options.systemAudio, "exclude");
    tracks = [{getSettings: () => ({displaySurface: surface}), stop() { ended++; }}];
    if (audio) tracks.push({stop() { ended++; }});
    return {getVideoTracks: () => tracks.slice(0, 1), getAudioTracks: () => tracks.slice(1), getTracks: () => tracks};
  }}};
  const calls = [];
  const fetch = async (path, request) => {
    calls.push(path);
    assert.equal(ended, calls.length === 5 ? 7 : 5);
    if (path === "/window") return new Response(new Float32Array(WINDOW * 2));
    assert.equal(request.body.length, RATE);
    return Response.json({device: "cpu", turns: [{start: 0, end: 1, speaker: 0, character: null, language: "ko"}]});
  };
  class AudioContext {
    sampleRate = RATE;
    audioWorklet = {addModule: async path => assert.equal(path, "/capture.js")};
    async resume() {}
    close() {}
    createMediaStreamSource() { return {connect: node => node}; }
  }
  class AudioWorkletNode {
    port = {postMessage: () => this.port.onmessage({data: null})};
    connect() {
      assert.equal(tracks[0].enabled, false);
      this.port.onmessage({data: new Float32Array(RATE).fill(.01)});
      el("stop").click();
    }
    disconnect() {}
  }
  const context = vm.createContext({
    window, document, navigator, URL, Blob, setTimeout, clearTimeout, performance, fetch, AudioContext, AudioWorkletNode
  });
  for (const script of document.querySelectorAll("script[src]")) {
    vm.runInContext(fs.readFileSync(__dirname + script.getAttribute("src"), "utf8"), context);
  }
  await el("start").onclick();
  assert.match(el("state").textContent, /Share tab audio/);
  surface = "browser";
  audio = false;
  await el("start").onclick();
  assert.equal(ended, 3);
  assert.equal(calls.length, 0);
  audio = true;
  await el("start").onclick();
  assert.match(el("state").textContent, /Done/);
  assert.deepEqual(calls, ["/window", "/turns", "/turns"]);
  assert.equal(el("players").children.length, 3);
  assert.equal(el("turns").rows.length, 1);
  el("clear").click();
  assert.ok(el("results").hidden);
  assert.equal(el("players").children.length, 0);
  assert.equal(el("turns").rows.length, 0);
  el("rolling").checked = true;
  await el("start").onclick();
  assert.match(el("state").textContent, /Done/);
  assert.deepEqual(calls.slice(3), ["/turns", "/turns"]);
  assert.equal(el("players").children.length, 1);
  assert.equal(el("view").value, "original");
  assert.equal(el("deadlines").rows.length, 6);
  assert.equal(el("deadlines").rows[0].cells[4].textContent, "N/A");
  assert.equal(el("rolling").disabled, false);
  el("clear").click();
  assert.ok(el("timing").hidden);
  assert.equal(el("deadlines").rows.length, 0);
  window.close();
});
