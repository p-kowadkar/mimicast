// Talks to the helper on this computer. Used by the background script and the settings popup.
(function (root) {
  "use strict";

  const OFFLINE = "Can't reach the helper. Check its window is still open, or start it with: python3 helper/helper.py";
  const OLD = "This helper is older than the extension. Stop it with Ctrl+C, update it and start it again.";
  const NO_KEY = "Sarvam needs a key. Put it in helper/.env and restart the helper, or choose Local.";
  const NO_VOICES = "No local voice is ready. Check the helper's window.";
  const PROVIDERS = ["local", "sarvam"];

  // Why a dub can't start with these settings, or "". It never suggests going online by itself.
  function problem({ provider, key, local_available, local_error }) {
    if (!PROVIDERS.includes(provider)) return OLD;
    if (provider === "local") return local_available ? "" : local_error || NO_VOICES;
    return key ? "" : NO_KEY;
  }

  async function call(path, body, signal) {
    const { token = "" } = await chrome.storage.local.get("token");
    if (!token) return { ok: false, status: 0, error: "No token yet. Click the Mimicast button in the toolbar and paste it." };
    let reply;
    try {
      reply = await fetch(`http://127.0.0.1:8765${path}`, {
        method: body ? "POST" : "GET",
        headers: { "X-Mimicast-Token": token, ...(body && { "Content-Type": "application/json" }) },
        body: body && JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        signal,
      });
      if ((reply.headers.get("content-type") || "").startsWith("audio/")) {
        return { ok: true, saved: reply.headers.get("x-mimicast-saved") === "1", bytes: new Uint8Array(await reply.arrayBuffer()) };
      }
    } catch {
      return { ok: false, status: 0, error: OFFLINE };
    }
    const data = await reply.json().catch(() => ({}));
    return reply.ok ? { ok: true, data } : { ok: false, status: reply.status, error: data.error || `The helper answered ${reply.status}.` };
  }

  root.MimicastHelper = { call, problem, PROVIDERS };
})(globalThis);
