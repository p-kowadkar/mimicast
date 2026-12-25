// The only part that calls the helper for the page. YouTube's own scripts never see the token.
importScripts("lib/helper.js");

chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });

function toBase64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return false;
  const asks = {
    status: ["/status"],
    clip: ["/clip", message.body],
    cast: ["/cast", message.body],
    castState: [`/cast?video=${encodeURIComponent(message.video)}`],
    castEdit: ["/cast/edit", message.body],
  }[message.type];
  if (!asks) return false;
  MimicastHelper.call(...asks).then(({ bytes, ...reply }) => {
    respond(bytes ? { ...reply, audio: toBase64(bytes) } : reply);
  });
  return true; // the answer comes later
});
