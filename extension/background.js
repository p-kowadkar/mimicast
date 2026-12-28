// Only the extension calls the helper. The page never sees the pairing token.
importScripts("lib/helper.js");
importScripts("lib/sites.js");
if (chrome.scripting) {
  chrome.permissions.onRemoved.addListener(() => MimicastSites.reconcile());
  chrome.runtime.onStartup.addListener(() => MimicastSites.reconcile());
}

chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });

function toBase64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

const running = new Map(); // ticket -> a clip request that can still be called off

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (message.type === "checkSite") {
    const site = MimicastSites.scope(sender.url);
    if (!site || sender.frameId !== 0 || message.pattern !== site.pattern) return false;
    MimicastSites.allowed(site).then(respond, () => respond(false));
    return true;
  }
  if (message.type === "clipCancel") {
    running.get(message.ticket)?.abort(); // closes the connection, which is how the helper finds out
    return false;
  }
  const asks = {
    status: ["/status", undefined],
    clip: ["/clip", message.body],
    translate: ["/translate", message.body],
    cast: ["/cast", message.body],
    castState: [`/cast?video=${encodeURIComponent(message.video)}&provider=${encodeURIComponent(message.provider)}`, undefined],
    castEdit: ["/cast/edit", message.body],
  }[message.type];
  if (!asks) return false;
  const began = performance.now();
  const stop = message.ticket && new AbortController();
  if (stop) running.set(message.ticket, stop);
  MimicastHelper.call(...asks, stop?.signal).finally(() => running.delete(message.ticket)).then(({ bytes, ...answer }) => {
    const problem = message.type === "status" && answer.ok && MimicastHelper.problem(answer.data);
    if (problem) answer = { ok: false, status: 0, error: problem };
    const reply = { ...answer, helper_ms: performance.now() - began }; // for the timings, on this script's own clock
    respond(bytes ? { ...reply, audio: toBase64(bytes) } : reply);
  });
  return true; // the answer comes later
});
