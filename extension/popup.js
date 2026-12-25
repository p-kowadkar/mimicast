"use strict";
const field = (id) => document.getElementById(id);
const VOICE = ["model", "speaker", "language_code"];

function say(text, bad) {
  field("status").textContent = text;
  field("status").className = bad ? "bad" : "";
}

function fill(reply, done) {
  field("fields").disabled = !reply.ok;
  if (!reply.ok) return say(reply.error, true);
  for (const name of VOICE) field(name).value = reply.data[name];
  if (!reply.data.key) return say("Connected, but the helper has no Sarvam key. Put it in helper/.env and restart it.", true);
  say(`${done} ${reply.data.made} lines voiced since the helper started, about Rs ${reply.data.rupees} at the price in its settings.`);
}

field("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  await chrome.storage.local.set({ token: field("token").value.trim() });
  fill(await MimicastHelper.call("/status"), "Connected.");
});

field("voice").addEventListener("submit", async (event) => {
  event.preventDefault();
  const changes = Object.fromEntries(VOICE.map((name) => [name, field(name).value.trim()]));
  const reply = await MimicastHelper.call("/settings", changes);
  if (!reply.ok) return say(reply.error, true);
  fill(reply, "Saved. To hear it, press Stop and Dub this again.");
});

chrome.storage.local.get("token").then(async ({ token }) => {
  if (!token) return say("Start the helper, then paste its token here.");
  field("token").value = token;
  fill(await MimicastHelper.call("/status"), "Connected.");
});
