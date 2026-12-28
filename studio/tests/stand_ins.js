"use strict";
// A sound system whose clock only moves when told to.
class Param {
  constructor(value = 1) { this.value = value; this.plan = []; }
  cancelScheduledValues(at) { this.plan = this.plan.filter((p) => p.at < at); }
  setValueAtTime(value, at) { this.plan.push({ value, at }); }
  linearRampToValueAtTime(value, at) { this.plan.push({ value, at, ramp: true }); }
  at(time) {
    const sorted = [...this.plan].sort((a, b) => a.at - b.at);
    let value = this.value, before = -Infinity;
    for (const p of sorted) {
      if (p.at <= time) { value = p.value; before = p.at; }
      else { if (p.ramp && before > -Infinity) value += (p.value - value) * (time - before) / (p.at - before); break; }
    }
    return value;
  }
}

class Sound {
  constructor() { this.currentTime = 0; this.nodes = []; this.destination = {}; }
  createGain() { return { gain: new Param(), connect() {} }; }
  createBufferSource() {
    const node = { connect: (to) => { node.to = to; }, disconnect() {},
      start: (at, offset = 0) => { node.at = at; node.offset = offset; node.placed = this.currentTime; }, stop: () => { node.stopped = this.currentTime; } };
    this.nodes.push(node);
    return node;
  }
  // What can be heard right now: [{ name, into }], `into` being the place inside each buffer.
  get heard() {
    return this.nodes.filter((n) => n.at <= this.currentTime && (n.stopped === undefined || n.stopped > this.currentTime))
      .map((n) => ({ name: n.buffer.name, into: n.offset + this.currentTime - n.at, length: n.buffer.seconds }))
      .filter((n) => n.into < n.length);
  }
}

module.exports = { Sound, Param };
