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

let saved;
const languages = field("local_language");
languages.addEventListener("change", () => {
  const code = languages.value;
  listVoices({ local_voices: saved.local_languages[code],
    local_voice: code === saved.local_language ? saved.local_voice : saved.local_defaults?.[code] });
  say("Press Save to change the dub language.");
});

function fill(reply, done) {
  const known = reply.ok && PROVIDERS.includes(reply.data.provider);
  field("fields").disabled = !known;
  field("compare").hidden = !known || reply.data.provider !== "local";
  if (!reply.ok) return say(reply.error, true);
  const { data } = reply;
  const problem = MimicastHelper.problem(data);
  if (!known) return say(problem, true);
  show(data.provider);
  const sample = field("sample");
  if (sample.value === sample.defaultValue) {
    sample.value = sample.defaultValue = data.local_language === "hi"
      ? "रुको! तुम अपना बैग ट्रेन में भूल गए!" : "Wait! You left your bag on the train!";
  }
  saved = data;
  resetComparison();
  const names = new Intl.DisplayNames(["en"], { type: "language" });
  const codes = Object.keys(data.local_languages || {});
  languages.parentElement.hidden = !codes.length;
  const options = codes.map(code => new Option(names.of(code) || code, code));
  languages.replaceChildren(...options.sort((a, b) => a.text.localeCompare(b.text)));
  languages.value = data.local_language || "en";
  listVoices(data);
  field("model").value = data.model;
  field("speaker").value = data.speaker;
  field("language_code").value = data.sarvam_language_code;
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
    if (languages.value) changes.local_language = languages.value;
    const voice = field("local_voice").selectedOptions[0];
    if (voice && !voice.disabled) changes.local_voice = voice.value;
  }
  const reply = await MimicastHelper.call("/settings", changes);
  if (!reply.ok) return say(reply.error, true);
  if (chrome.tabs && (saved?.provider !== reply.data.provider || saved?.local_language !== reply.data.local_language)) {
    chrome.tabs.query({}).then(tabs => {
      for (const tab of tabs) if (tab.id) chrome.tabs.sendMessage(tab.id, { type: "settingsChanged" }).catch(() => {});
    });
  }
  fill(reply, "Saved. If a dub is playing, press Stop and Dub this again.");
});

chrome.storage.local.get("token").then(async ({ token }) => {
  if (!token) return say("Start the helper, then paste its token here.");
  field("token").value = token;
  fill(await MimicastHelper.call("/status"), "Connected.");
});

// Both trials use the same installed voice, text and local cache.
let trial, preview, sequence = 0;
function resetComparison() {
  sequence++;
  preview?.pause();
  trial = { plain: crypto.getRandomValues(new Uint8Array(1))[0] % 2, heard: new Set() };
  field("answer").textContent = "";
  field("reveal").disabled = true;
}
resetComparison();
for (const id of ["sample", "local_language", "local_voice", "local", "sarvam"]) field(id).addEventListener("input", resetComparison);
for (const [index, id] of ["sampleA", "sampleB"].entries()) {
  field(id).addEventListener("click", async () => {
    const turn = ++sequence;
    preview?.pause();
    const text = field("sample").value.trim();
    if (!text) return;
    field("answer").textContent = "Preparing…";
    const reply = await MimicastHelper.call("/clip", { provider: "local", text, line: 0, video: "preview", target: saved.local_language || "en",
      mood: index === trial.plain ? "neutral" : "auto" });
    if (sequence !== turn) return;
    if (!reply.ok) { field("answer").textContent = reply.error; return; }
    const url = URL.createObjectURL(new Blob([reply.bytes], { type: "audio/wav" }));
    preview = new Audio(url);
    preview.onpause = preview.onended = () => URL.revokeObjectURL(url);
    try {
      await preview.play();
      if (sequence !== turn) return;
      trial.heard.add(index);
      field("answer").textContent = "";
      field("reveal").disabled = trial.heard.size < 2;
    } catch {
      URL.revokeObjectURL(url);
      field("answer").textContent = "Could not play the sample.";
    }
  });
}
field("reveal").onclick = () => {
  field("answer").textContent = (trial.plain ? "A follows the captions. B is plain." : "A is plain. B follows the captions.")
    + " Neutral lines may sound identical.";
};

// Only a direct click in the popup may request access to the displayed host.
if (chrome.scripting && chrome.tabs) (async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const site = MimicastSites.scope(tab?.url);
  if (!site) return;
  const button = field("site");
  const label = field("site_status");
  let enabled = await MimicastSites.allowed(site);
  function showAccess() {
    button.textContent = (enabled ? "Disable on " : "Enable on ") + site.host;
    button.disabled = false;
    button.hidden = false;
  }
  showAccess();
  button.onclick = async () => {
    button.disabled = true;
    try {
      label.textContent = await (enabled ? MimicastSites.disable(site) : MimicastSites.enable(site, tab.id));
    } catch {
      label.textContent = "Could not change access. Check this site's extension permissions.";
    } finally {
      enabled = await MimicastSites.allowed(site);
      showAccess();
    }
  };
})();
