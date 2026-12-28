"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { Picture } = require("../web/picture.js");

function setup() {
  const drawn = [], open = new Set(), decoded = [];
  class Frame {
    constructor(from, init) { Object.assign(this, { displayWidth: from.displayWidth, displayHeight: from.displayHeight, timestamp: init?.timestamp ?? 0 }); open.add(this); }
    close() { assert.ok(open.delete(this), "closed twice"); }
  }
  class Encoder {
    constructor(on) { this.on = on; this.state = "configured"; this.encodeQueueSize = 0; }
    configure(c) { this.size = [c.width, c.height]; }
    encode(frame, { keyFrame }) { this.on.output({ type: keyFrame ? "key" : "delta", timestamp: frame.timestamp, byteLength: 10, copyTo() {} }); }
    close() { this.state = "closed"; }
  }
  class Decoder {
    constructor(on) { this.on = on; this.state = "configured"; this.decodeQueueSize = 0; this.started = false; }
    configure() {}
    decode(chunk) {
      assert.ok(this.started || chunk.type === "key", "decoding has to start at a complete frame");
      this.started = true;
      decoded.push(chunk.timestamp / 1e6);
      this.on.output(new Frame({ displayWidth: 2, displayHeight: 2 }, chunk));
    }
    close() { this.state = "closed"; }
  }
  class Chunk { constructor(init) { Object.assign(this, init); } }
  const picture = new Picture({ draw: (f) => drawn.push(f.timestamp / 1e6), Encoder, Decoder, Chunk, Frame });
  const film = (from, to) => { for (let i = Math.round(from * 10); i < to * 10; i++) picture.add(new Frame({ displayWidth: 1920, displayHeight: 1080 }), i / 10); };
  return { picture, film, drawn, open, decoded };
}

test("draws the frame that belongs to the sound", () => {
  const { picture, film, drawn } = setup();
  film(0, 5);
  assert.deepEqual(picture.encoder.size, [1280, 720]);
  for (let t = 2; t < 3; t += 0.05) picture.show(t, 0);
  assert.ok(Math.abs(picture.shown - 2.95) < 0.11);
  assert.ok(drawn.every((t, i) => !i || t >= drawn[i - 1]));
});

test("jumps land on the right frame in both directions", () => {
  const { picture, film } = setup();
  film(0, 9);
  for (const at of [7.55, 1.25, 4]) {
    picture.seek(at);
    for (let i = 0; i < 4; i++) picture.show(at, 0);
    assert.ok(at - picture.shown < 0.11 && picture.shown <= at, `${picture.shown} at ${at}`);
  }
});

test("old pictures are dropped at a complete frame, and nothing leaks", () => {
  const { picture, film, open } = setup();
  film(0, 20);
  for (let t = 0; t < 18; t += 0.1) picture.show(t, t - 5);
  assert.ok(picture.saved[0].key && picture.saved[0].at > 10);
  assert.equal(picture.bytes, 10 * picture.saved.length);
  picture.clear();
  assert.equal(open.size, 0);
  assert.equal(picture.saved.length, 0);
});
