// Pages into panels, and words into bubbles, in reading order. Geometry only. The viewer has the last word.
(function (root) {
  "use strict";

  // Cuts along straight gutters. Rows come first, then columns, so a tall panel beside two small ones stays in order.
  // `page` is RGBA pixels. Returns [{ x, y, w, h }] as fractions of the page.
  function split({ data, width, height }, rtl = true) {
    const whole = [{ x: 0, y: 0, w: 1, h: 1 }];
    const grey = new Uint8Array(width * height);
    for (let i = 0; i < grey.length; i++) grey[i] = (data[4 * i] * 3 + data[4 * i + 1] * 6 + data[4 * i + 2]) / 10;
    const rim = [];
    for (let x = 0; x < width; x++) rim.push(grey[x], grey[(height - 1) * width + x]);
    for (let y = 0; y < height; y++) rim.push(grey[y * width], grey[y * width + width - 1]);
    const paper = rim.sort((a, b) => a - b)[rim.length >> 1];
    if (paper > 40 && paper < 215) return whole;
    const blank = (at) => Math.abs(grey[at] - paper) < 28;
    const row = (y, a, b) => { for (let x = a; x < b; x++) if (!blank(y * width + x)) return false; return true; };
    const column = (x, a, b) => { for (let y = a; y < b; y++) if (!blank(y * width + x)) return false; return true; };
    const thin = Math.max(2, Math.round(0.006 * Math.min(width, height)));
    // Filled stretches of from..to, where blank runs shorter than a gutter don't count.
    const runs = (from, to, empty) => {
      const found = [];
      let last = -Infinity;
      for (let i = from; i < to; i++) {
        if (empty(i)) continue;
        if (found.length && i - last <= thin) found.at(-1)[1] = i + 1; else found.push([i, i + 1]);
        last = i;
      }
      return found;
    };
    const leaves = [];
    (function cut(x0, y0, x1, y1, settled) {
      const rows = runs(y0, y1, (y) => row(y, x0, x1));
      if (rows.length > 1) return rows.forEach(([a, b]) => cut(x0, a, x1, b, 0));
      if (!rows.length) return;
      [y0, y1] = rows[0];
      const columns = runs(x0, x1, (x) => column(x, y0, y1));
      if (columns.length > 1) return (rtl ? columns.reverse() : columns).forEach(([a, b]) => cut(a, y0, b, y1, 0));
      [x0, x1] = columns[0];
      if (settled < 1) return cut(x0, y0, x1, y1, settled + 1);
      leaves.push({ x: x0 / width, y: y0 / height, w: (x1 - x0) / width, h: (y1 - y0) / height });
    })(0, 0, width, height, 0);
    const short = Math.min(width, height);
    const panels = leaves.filter((r) => r.w * width > 0.08 * short && r.h * height > 0.08 * short); // not a page number
    return panels.length ? panels : whole;
  }

  // Top to bottom, and across within a row.
  function order(boxes, rtl = true) {
    const rows = [];
    for (const box of [...boxes].sort((a, b) => a.y - b.y)) {
      const row = rows.find((r) => r.some((o) => Math.min(o.y + o.h, box.y + box.h) - Math.max(o.y, box.y) > 0.5 * Math.min(o.h, box.h)));
      if (row) row.push(box); else rows.push([box]);
    }
    const middle = (b) => b.x + b.w / 2;
    return rows.flatMap((row) => row.sort((a, b) => (rtl ? middle(b) - middle(a) : middle(a) - middle(b))));
  }

  // Lines of text that sit together are one bubble. `aspect` is the panel's width over its height.
  function bubbles(words, rtl = true, aspect = 1) {
    const groups = [];
    for (const word of words) {
      const reach = 0.7 * Math.min(word.w * aspect, word.h);
      const near = (o) => word.x - reach / aspect < o.x + o.w && o.x < word.x + word.w + reach / aspect && word.y - reach < o.y + o.h && o.y < word.y + word.h + reach;
      const touching = groups.filter((g) => g.some(near));
      for (const g of touching) groups.splice(groups.indexOf(g), 1);
      groups.push([word, ...touching.flat()]);
    }
    return order(groups.map((g) => {
      const upright = g.filter((w) => w.h > 1.5 * w.w * aspect && w.text.length > 1).length * 2 > g.length;
      const lines = [...g].sort((a, b) => (upright ? b.x - a.x : a.y - b.y));
      const x = Math.min(...g.map((w) => w.x)), y = Math.min(...g.map((w) => w.y));
      const text = lines.map((w) => w.text.trim()).join(" ").replace(/(?<=[぀-ヿ㐀-鿿、。！？…ー]) (?=[぀-ヿ㐀-鿿、。！？…ー])/g, "");
      return { x, y, w: Math.max(...g.map((w) => w.x + w.w)) - x, h: Math.max(...g.map((w) => w.y + w.h)) - y, text };
    }), rtl).filter((b) => /[\p{L}\p{N}]/u.test(b.text));
  }

  const MOTIONS = ["auto", "still", "in", "out", "across", "down"], SHAPES = ["wide", "tall", "square"];
  const code = (v, other) => (typeof v === "string" && /^[a-z]{2,3}$/.test(v) ? v : other);
  const words = (v, limit) => (typeof v === "string" ? v.slice(0, limit) : "");
  const share = (v, other) => (Number.isFinite(v) && v >= 0 && v <= 1 ? v : other);

  // A saved project could come from anywhere. Only known fields with sensible values are taken from it.
  function check(saved) {
    if (saved?.mimicast !== "comic" || saved.version !== 1 || !Array.isArray(saved.panels) || !Array.isArray(saved.images)) throw new Error("That isn't a saved Mimicast comic.");
    if (saved.panels.length > 500 || saved.images.length > 200) throw new Error("That project has too many panels.");
    const images = saved.images.map((image) => {
      if (typeof image !== "string" || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(image)) throw new Error("A picture in that project can't be used.");
      return image;
    });
    const people = [...new Set((Array.isArray(saved.people) ? saved.people : []).map((p) => words(p, 60).trim()).filter(Boolean))].slice(0, 60);
    const voices = Object.create(null);
    for (const [language, chosen] of Object.entries(saved.voices || {})) {
      if (!code(language) || !chosen || typeof chosen !== "object") continue;
      voices[language] = Object.fromEntries(Object.entries(chosen).filter(([who, voice]) => people.includes(who) && typeof voice === "string" && voice.length < 100));
    }
    const panels = saved.panels.map((p) => {
      const { x, y, w, h } = p?.rect || {};
      if (!Number.isInteger(p?.image) || !images[p.image] || ![x, y, w, h].every((v) => share(v, null) !== null) || w < 0.005 || h < 0.005 || x + w > 1.001 || y + h > 1.001) throw new Error("A panel in that project can't be used.");
      return {
        image: p.image, rect: { x, y, w, h }, motion: MOTIONS.includes(p.motion) ? p.motion : "auto",
        seconds: Number.isFinite(p.seconds) && p.seconds > 0 && p.seconds <= 60 ? p.seconds : null,
        focus: { x: share(p.focus?.x, 0.5), y: share(p.focus?.y, 0.5) },
        lines: (Array.isArray(p.lines) ? p.lines : []).slice(0, 40).map((l) => ({
          who: people.includes(l?.who) ? l.who : "", mood: words(l?.mood, 20) || "neutral", text: words(l?.text, 500),
          words: Object.fromEntries(Object.entries(l?.words || {}).filter(([c, t]) => code(c) && t && typeof t === "object").map(([c, t]) => [c, { text: words(t.text, 500), of: words(t.of, 500) }])),
        })),
      };
    });
    return { images, panels, people, voices, rtl: saved.rtl !== false, subtitles: saved.subtitles !== false, shape: SHAPES.includes(saved.shape) ? saved.shape : "wide", source: code(saved.source, "ja"), target: code(saved.target, "en") };
  }

  const api = { split, order, bubbles, check, MOTIONS, SHAPES };
  if (typeof module !== "undefined") module.exports = api;
  else root.StudioPanels = api;
})(globalThis);
