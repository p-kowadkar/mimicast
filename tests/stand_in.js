"use strict";
// Stands in for the helper, on a free port. It speaks the agreed interface and remembers what it was asked.
// Casting takes turns between two people, or with `labels` goes by "NAME: " in the captions like Local does:
// "0" is for lines without a name, and there's always one empty place to put someone new. A clip is a tone, about as long as the words would take.
const http = require("node:http");

const LOCAL = [{ id: "mac-samantha-us", name: "Samantha (US)" }, { id: "mac-daniel-gb", name: "Daniel (GB)" }, { id: "mac-rishi-in", name: "Rishi (IN)" }];
const CLOUD = [{ id: "shreya_en_calm", sex: "F" }, { id: "ashwin_en_bold", sex: "M" }, { id: "rustom_en_suspense", sex: "M" }];

function tone(seconds, rate = 24000) {
  const size = Math.round(seconds * rate);
  const wav = Buffer.alloc(44 + size * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + size * 2, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(size * 2, 40);
  for (let i = 0; i < size; i++) wav.writeInt16LE(Math.round(9000 * Math.sin(i / 17)), 44 + i * 2);
  return wav;
}

class StandIn {
  constructor(settings = {}) {
    Object.assign(this, {
      token: "stand-in-token", provider: "local", key: false, voices: LOCAL, local_voice: LOCAL[0].id, localError: "",
      model: "cloud-model", speaker: "shreya_en_calm", sarvam_language_code: "en-IN",
      delay: 30, failing: "", old: false, labels: false, editDelays: [], editError: "", asked: [], casts: new Map(), clips: new Set(),
    }, settings);
  }

  async start() {
    this.server = http.createServer((request, reply) => this.serve(request, reply));
    await new Promise((done) => this.server.listen(0, "127.0.0.1", done));
    this.port = this.server.address().port;
    return this;
  }

  stop() { this.server.closeAllConnections(); this.server.close(); }

  // What reached the helper, by route. `provider` is what the request said, `active` what the helper was set to.
  to(path) { return this.asked.filter((a) => a.path === path); }

  status() {
    const missing = !this.voices.some((v) => v.id === this.local_voice);
    const error = this.localError || (!this.voices.length ? "Install an English voice in your system's speech settings." : missing ? "The saved local voice is missing. Choose another." : "");
    const all = {
      app: "mimicast-helper", version: "0.3.0", key: this.key, made: 0, reused: 0, chars: 0, rupees_today: 1.5,
      model: this.model, speaker: this.speaker, language_code: this.provider === "local" ? "en-US" : this.sarvam_language_code,
      provider: this.provider, local_available: !error, local_error: error, local_voices: this.voices, local_voice: this.local_voice,
      sarvam_language_code: this.sarvam_language_code,
    };
    if (this.local_languages) {
      all.local_languages = this.local_languages;
      all.local_language = this.local_language;
      if (this.provider === "local") all.language_code = this.local_language;
    }
    if (this.old) for (const name of ["provider", "local_available", "local_error", "local_voices", "local_voice", "sarvam_language_code"]) delete all[name];
    return all;
  }

  cast(video) {
    const cast = this.casts.get(`${this.provider} ${video}`);
    if (!cast) return { state: "none" };
    if (this.labels && cast.people.every((p) => Object.values(cast.lines).some(([who]) => who === p.id))) {
      const n = cast.people.length;
      cast.people.push({ id: `u${n}`, name: `Speaker ${n + 1}`, voice: LOCAL[n % 3].id });
    }
    if (Date.now() < cast.ready) return { state: "working", step: "Working out who speaks" };
    const lines = Object.values(cast.lines).filter(([, mood]) => mood !== "sound");
    return { state: "done", series: "The Show", rupees: 0, voices: this.provider === "local" ? this.voices : CLOUD, lines: cast.lines,
      characters: cast.people.map((p) => ({ ...p, lines: lines.filter(([who]) => who === p.id).length })) };
  }

  read(body) {
    const [one, two] = this.provider === "local" ? [LOCAL[0].id, LOCAL[1].id] : [CLOUD[0].id, CLOUD[1].id];
    const place = `${this.provider} ${body.video}`;
    if (!this.casts.has(place) && this.labels) {
      const names = body.lines.map((l) => l.text.match(/^([A-Z]+): /)?.[1] || "");
      const known = [...new Set(names)].sort((a, b) => !!a - !!b);
      if (!known.includes("")) known.unshift("");
      const people = known.map((name, i) => ({ id: String(i), name: name || "Unlabelled", voice: LOCAL[i % 3].id }));
      this.casts.set(place, { ready: 0, people: people.filter((p, i) => names.includes(known[i])),
        lines: Object.fromEntries(body.lines.map((l, i) => [l.index, [String(known.indexOf(names[i])), "neutral"]])) });
    }
    if (!this.casts.has(place)) this.casts.set(place, {
      ready: this.provider === "local" ? 0 : Date.now() + 600, // online casting takes a while, local is done at once
      people: [{ id: "1", name: "Akane", voice: one }, { id: "2", name: "Uyagawa", voice: two }, { id: "3", name: "Extra", voice: one }],
      lines: Object.fromEntries(body.lines.map((l) => [l.index, [l.index % 2 ? "2" : "1", l.text.includes("Aaargh") ? "sound" : l.index % 3 === 2 ? "angry" : "neutral"]])),
    });
    return this.cast(body.video);
  }

  async serve(request, reply) {
    const url = new URL(request.url, "http://helper");
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = text ? JSON.parse(text) : {};
    const said = request.method === "GET" ? url.searchParams.get("provider") : body.provider;
    const asked = { path: url.pathname, method: request.method, provider: said, active: this.provider, body };
    this.asked.push(asked);
    reply.on("close", () => { asked.hungUp = !reply.writableFinished; }); // the extension called it off
    const send = (status, data, type = "application/json", extra = {}) => {
      asked.status = status;
      reply.writeHead(status, { "Content-Type": type, ...extra });
      reply.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    };
    if (request.headers["x-mimicast-token"] !== this.token) return send(401, { error: "The token doesn't match. Copy it again from the helper's window." });
    if (url.pathname === "/status") return send(200, this.status());
    if (url.pathname === "/settings") {
      const { language_code, ...rest } = body;
      Object.assign(this, rest, language_code && { sarvam_language_code: language_code });
      return send(200, this.status());
    }
    if (!said) return send(400, { error: "The request didn't name a provider." });
    if (said !== this.provider) return send(409, { error: "The helper is set to another provider." });
    if (url.pathname === "/translate" && this.translate) {
      const result = await this.translate(body);
      return result.error ? send(422, result) : send(200, result);
    }
    if (url.pathname === "/cast") return send(200, request.method === "POST" ? this.read(body) : this.cast(url.searchParams.get("video")));
    if (url.pathname === "/cast/edit") {
      const cast = this.casts.get(`${this.provider} ${body.video}`);
      if (this.editError) return send(400, { error: this.editError });
      if ("voice" in body) cast.people.find((p) => p.id === body.who).voice = body.voice;
      else cast.lines[body.line][0] = body.who;
      const answer = structuredClone(this.cast(body.video)); // as it was then, however late it arrives
      await new Promise((done) => setTimeout(done, this.editDelays.shift() || 0));
      return send(200, answer);
    }
    if (url.pathname !== "/clip") return send(404, { error: "No such page." });
    const { people = [] } = this.casts.get(`${this.provider} ${body.video}`) || {};
    asked.speaker = people.find((p) => p.id === body.who)?.voice || (this.provider === "local" ? this.local_voice : this.speaker);
    const { failing, delay } = this;
    await new Promise((done) => setTimeout(done, delay));
    if (failing) return send(503, { error: failing });
    const clip = [said, asked.speaker, body.text].join("|");
    const saved = this.clips.has(clip);
    this.clips.add(clip);
    send(200, tone(0.3 + body.text.length / 15), "audio/wav", { "X-Mimicast-Saved": saved ? "1" : "0" });
  }
}

module.exports = { StandIn, LOCAL, CLOUD };
