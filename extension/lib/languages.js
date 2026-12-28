// Edit keys always refer to the original captions, even when the dub language changes.
(function (root) {
  "use strict";
  const base = code => (code || "").toLowerCase().split(/[-_]/)[0];

  function track(tracks, target, local, choose) {
    const direct = choose(tracks, target);
    if (direct || !local) return direct;
    return tracks.find(t => t.kind === "asr" && t.languageCode)
      || choose(tracks, "en") || tracks.find(t => t.languageCode);
  }

  async function detect(lines) {
    const sample = lines.slice(0, 100).map(l => l.text).join(" ").slice(0, 5000);
    const result = await Promise.resolve(chrome.i18n?.detectLanguage?.(sample)).catch(() => null);
    const code = result?.isReliable && base(result.languages[0]?.language);
    if (code && code !== "und") return code;
    if (/\p{Script=Hangul}/u.test(sample)) return "ko";
    if (/[ぁ-ヿ]/u.test(sample)) return "ja";
    return "";
  }

  // One bounded cache per video. Coalesce concurrent requests, including split dialogue.
  async function translate(mine, line, ask) {
    const { sourceCode: source, target, lines } = mine;
    const cache = mine.translations ||= new Map();
    const key = text => JSON.stringify([source, target, text]);
    const entry = cache.get(key(line.text));
    if (entry) return (await entry.batch)[entry.index];
    const texts = new Set([line.text]);
    for (let i = (line.parent ?? line.index) + 1; i < lines.length && texts.size < 8; i++) {
      if (lines[i].start > line.start + 15) break;
      for (const { text } of lines[i].parts || [lines[i]]) {
        if (text && text.length <= 1000 && !cache.has(key(text))) texts.add(text);
        if (texts.size === 8) break;
      }
    }
    const batch = ask({ type: "translate", body: { provider: "local", texts: [...texts], source, target } })
      .then(reply => {
        if (!reply?.ok) throw new Error(reply?.error || "Local translation failed.");
        const values = reply.data?.texts;
        if (!Array.isArray(values) || values.length !== texts.size || values.some(v => typeof v !== "string" || !v.trim())) {
          throw new Error("Local translation lost a line.");
        }
        return values;
      });
    let index = 0;
    for (const text of texts) cache.set(key(text), { batch, index: index++ });
    while (cache.size > 512) cache.delete(cache.keys().next().value);
    try { return (await batch)[0]; }
    catch (problem) {
      for (const text of texts) if (cache.get(key(text))?.batch === batch) cache.delete(key(text));
      throw problem;
    }
  }
  const api = { base, track, detect, translate };
  if (typeof module !== "undefined") module.exports = api;
  else root.MimicastLanguages = api;
})(globalThis);
