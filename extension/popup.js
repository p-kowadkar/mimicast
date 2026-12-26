"use strict";
const field = (id) => document.getElementById(id);
const { PROVIDERS } = MimicastHelper;

function say(text, bad) {
  field("status").textContent = text;
  field("status").className = bad ? "bad" : "";
}

// Only the chosen provider's fields show. The hidden ones are disabled too, so they can't block Save.
function show(provider) {
  for (const name of PROVIDERS) {
    field(name).checked = name === provider;
    field(`${name}_fields`).hidden = field(`${name}_fields`).disabled = name !== provider;
  }
}

function listVoices({ local_voices: voices = [], local_voice: chosen }) {
  const options = voices.map(({ id, name }) => new Option(name || id, id));
  if (chosen && !voices.some((v) => v.id === chosen)) {
    options.unshift(Object.assign(new Option(`${chosen} (not installed)`, chosen), { disabled: true }));
  }
  field("local_voice").replaceChildren(...options);
  field("local_voice").value = chosen || voices[0]?.id || "";
}

function fill(reply, done) {
  const known = reply.ok && PROVIDERS.includes(reply.data.provider);
  field("fields").disabled = !known;
  if (!reply.ok) return say(reply.error, true);
  const { data } = reply;
  const problem = MimicastHelper.problem(data);
  if (!known) return say(problem, true);
  show(data.provider);
  listVoices(data);
  field("model").value = data.model;
  field("speaker").value = data.speaker;
  field("language_code").value = data.sarvam_language_code; // language_code is what's in use, English for Local
  if (problem) return say(problem, true);
  if (data.provider === "local") return say(`${done} Using local voices.`);
  say(`${done} About Rs ${data.rupees_today} spent today, at the prices in the helper's settings.`);
}

field("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  await chrome.storage.local.set({ token: field("token").value.trim() });
  fill(await MimicastHelper.call("/status"), "Connected.");
});

for (const name of PROVIDERS) {
  field(name).addEventListener("change", () => {
    show(name);
    say("Press Save to switch.");
  });
}

field("voice").addEventListener("submit", async (event) => {
  event.preventDefault();
  const changes = { provider: PROVIDERS.find((name) => field(name).checked) };
  if (changes.provider === "sarvam") {
    for (const name of ["model", "speaker", "language_code"]) changes[name] = field(name).value.trim();
  } else {
    const voice = field("local_voice").selectedOptions[0];
    if (voice && !voice.disabled) changes.local_voice = voice.value;
  }
  const reply = await MimicastHelper.call("/settings", changes);
  if (!reply.ok) return say(reply.error, true);
  fill(reply, "Saved. If a dub is playing, press Stop and Dub this again.");
});

chrome.storage.local.get("token").then(async ({ token }) => {
  if (!token) return say("Start the helper, then paste its token here.");
  field("token").value = token;
  fill(await MimicastHelper.call("/status"), "Connected.");
});
