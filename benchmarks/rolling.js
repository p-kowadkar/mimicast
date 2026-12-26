"use strict";

// Sample the unmodified source once per second. Allow one inference at a time.
// When the listener is slow skip obsolete windows instead of building up a backlog.
class Rolling {
  constructor(limit, rate, analyze, clock = () => performance.now()) {
    this.rate = rate;
    this.analyze = analyze;
    this.clock = clock;
    this.original = new Float32Array(limit * rate);
    this.windows = [];
    this.n = this.sent = this.skipped = 0;
    this.pending = Promise.resolve();
    this.started = clock();
  }

  append(data) {
    const count = Math.min(data.length, this.original.length - this.n);
    this.original.set(data.subarray(0, count), this.n);
    this.n += count;
    const end = Math.floor(this.n / this.rate) * this.rate;
    if (end > this.sent && !this.busy && !this.error) this.dispatch(end);
    return this.n === this.original.length;
  }

  dispatch(end) {
    this.busy = true;
    const start = Math.max(0, end - this.rate * 12);
    this.skipped += Math.max(0, Math.floor((end - this.sent) / this.rate) - 1);
    this.sent = end;
    this.pending = (async () => {
      try {
        const report = await this.analyze(this.original.slice(start, end));
        const offset = start / this.rate;
        this.windows.push({
          end: end / this.rate,
          available: Math.max(end / this.rate, (this.clock() - this.started) / 1000),
          turns: report.turns.map(t => ({start: t.start + offset, end: t.end + offset,
            speaker: t.speaker, character: t.character}))
        });
      } catch (error) {
        this.error = error;
      } finally {
        this.busy = false;
      }
    })();
  }

  async finish() {
    await this.pending;
    if (this.error) throw this.error;
    if (this.n && (!this.sent || this.n - this.sent >= .15 * this.rate)) await this.dispatchFinal();
    return [this.original.subarray(0, this.n)];
  }

  async dispatchFinal() {
    this.dispatch(this.n);
    await this.pending;
    if (this.error) throw this.error;
  }
}

function voiceAt(turns, span, field) {
  const overlap = new Map();
  for (const t of turns) {
    const seconds = Math.min(span.end, t.end) - Math.max(span.start, t.start);
    if (seconds > 0 && t[field] != null) overlap.set(t[field], (overlap.get(t[field]) || 0) + seconds);
  }
  const best = [...overlap.entries()].sort((a, b) => b[1] - a[1]);
  if (!best.length || best[0][1] < .15 || (best[1] && best[0][1] - best[1][1] < .01)) return null;
  return best[0][0];
}

// Anonymous cluster numbers can change between windows. Compare the relationship
// of two adjacent voices *within* each window, never IDs across different passes.
function decision(turns, previous, current, field) {
  const a = voiceAt(turns, previous, field);
  const b = voiceAt(turns, current, field);
  if (a == null || b == null) return null;
  return a === b ? "same" : "change";
}

function compareWindows(windows, finalTurns, spans, field, bufferMs) {
  const rows = [];
  for (let i = 1; i < spans.length; i++) {
    const previous = spans[i - 1], current = spans[i];
    const deadline = current.start + bufferMs / 1000;
    const final = decision(finalTurns, previous, current, field);
    let firstMs = null, atDeadline = null;
    for (const snapshot of windows) {
      if (snapshot.end <= current.start) continue;
      const vote = decision(snapshot.turns, previous, current, field);
      if (vote == null) continue;
      if (firstMs == null) firstMs = Math.round(1000 * (snapshot.available - current.start));
      if (snapshot.available <= deadline) atDeadline = vote;
    }
    const truth = current.voice == null || previous.voice == null ? null :
      (previous.voice === current.voice ? "same" : "change");
    rows.push({cue: i + 1, firstMs, atDeadline, final, truth});
  }
  const known = rows.filter(r => r.atDeadline != null);
  const comparable = known.filter(r => r.final != null);
  const delays = rows.map(r => r.firstMs).filter(v => v != null).sort((a, b) => a - b);
  return {
    bufferMs, boundaries: rows.length, available: known.length, comparable: comparable.length,
    revised: comparable.filter(r => r.final !== r.atDeadline).length,
    correct: rows.some(r => r.truth != null) ? known.filter(r => r.atDeadline === r.truth).length : null,
    firstDecision: {n: delays.length, p50: delays[Math.ceil(delays.length * .5) - 1] ?? null,
      p95: delays[Math.ceil(delays.length * .95) - 1] ?? null}, rows
  };
}

if (typeof module !== "undefined") module.exports = {Rolling, compareWindows};
