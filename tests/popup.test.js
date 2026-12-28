"use strict";
// The settings popup, against a stand-in for the helper.
const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const { StandIn, LOCAL } = require("./stand_in.js");
const { read, toPort, until } = require("./youtube.js");

async function open(t, settings, stored) {
  const helper = await new StandIn(settings).start();
  const saved = stored || { token: helper.token };
  const { window } = new JSDOM(read("popup.html"), { runScripts: "outside-only", url: "https://popup.test/" });
  window.fetch = toPort(helper.port);
  window.chrome = { storage: { local: { get: async () => saved, set: async (changes) => Object.assign(saved, changes) } } };
  window.eval(read("lib/helper.js"));
  window.eval(read("popup.js"));
  t.after(() => { window.close(); helper.stop(); });
  const field = (id) => window.document.getElementById(id);
  const popup = {
    helper, field, saved,
    status: () => field("status").textContent,
    says: (pattern) => until(() => pattern.test(popup.status()), 3000, `${pattern}: ${popup.status()}`),
    pick: (name) => field(name).click(),
    save: () => field("voice").querySelector("button").click(),
    visible: () => ["local", "sarvam"].filter((name) => !field(`${name}_fields`).hidden),
    sent: () => helper.to("/settings").map((a) => a.body),
  };
  return popup;
}

test("Local language changes list only that language's voices, and wait for Save", async t => {
  const popup = await open(t, { local_language: "en", local_languages: { en: LOCAL, hi: [{id: "lekha", name: "Lekha"}] } });
  await popup.says(/Connected/);
  const language = popup.field("local_language");
  language.value = "hi";
  language.dispatchEvent(new language.ownerDocument.defaultView.Event("change"));
  assert.equal(popup.field("local_voice").value, "lekha");
  assert.deepEqual(popup.sent(), []);
  popup.save();
  await until(() => popup.sent().length, 2000);
  assert.deepEqual(popup.sent(), [{provider: "local", local_language: "hi", local_voice: "lekha"}]);
});

test("starts on Local, ready without a key", async (t) => {
  const popup = await open(t);
  await popup.says(/Connected\. Using local voices/);
  assert.ok(popup.field("local").checked);
  assert.deepEqual(popup.visible(), ["local"]);
  assert.deepEqual([...popup.field("local_voice").options].map((o) => o.textContent), LOCAL.map((v) => v.name));
  assert.ok(!/Rs|key/.test(popup.status()));
});

test("choosing Sarvam says what it does, and changes nothing until Save", async (t) => {
  const popup = await open(t, { key: true });
  await popup.says(/Connected/);
  popup.pick("sarvam");
  assert.deepEqual(popup.visible(), ["sarvam"]);
  assert.match(popup.field("sarvam_fields").textContent, /Sends the captions and dialogue to Sarvam.*charge/);
  assert.equal(popup.field("language_code").value, "en-IN", "the stored language, not the one Local uses");
  assert.equal(popup.helper.provider, "local");
  popup.save();
  await popup.says(/Saved.*Rs 1\.5/);
  assert.deepEqual(popup.sent(), [{ provider: "sarvam", model: "cloud-model", speaker: "shreya_en_calm", language_code: "en-IN" }]);
});

test("saving Local sends only local settings, even with the Sarvam fields empty", async (t) => {
  const popup = await open(t, { provider: "sarvam", key: true });
  await popup.says(/Connected/);
  popup.field("model").value = "";
  popup.pick("local");
  popup.field("local_voice").value = LOCAL[1].id;
  popup.save();
  await popup.says(/Saved.*Using local voices/);
  assert.deepEqual(popup.sent(), [{ provider: "local", local_voice: LOCAL[1].id }]);
});

test("Sarvam without a key can be saved, and says what's missing", async (t) => {
  const popup = await open(t);
  await popup.says(/Connected/);
  popup.pick("sarvam");
  popup.save();
  await popup.says(/Sarvam needs a key/);
  assert.equal(popup.helper.provider, "sarvam");
  popup.pick("local");
  popup.save();
  await popup.says(/Using local voices/);
});

test("shows a missing local voice, and doesn't save it again", async (t) => {
  const popup = await open(t, { local_voice: "mac-gone-us", key: true });
  await popup.says(/saved local voice is missing/);
  assert.equal(popup.field("local_voice").selectedOptions[0].textContent, "mac-gone-us (not installed)");
  popup.save();
  await until(() => popup.sent().length === 1, 3000, "the save");
  assert.deepEqual(popup.sent()[0], { provider: "local" });
  popup.field("local_voice").value = LOCAL[0].id;
  popup.save();
  await popup.says(/Using local voices/);
});

test("no voices at all, an old helper and a wrong token each say so", async (t) => {
  const none = await open(t, { voices: [], local_voice: "" });
  const old = await open(t, { old: true, key: true });
  const wrong = await open(t, {}, { token: "nope" });
  const empty = await open(t, {}, {});
  await none.says(/Install an English voice/);
  assert.equal(none.field("fields").disabled, false, "Sarvam can still be chosen");
  await old.says(/older than the extension/);
  assert.equal(old.field("fields").disabled, true);
  await wrong.says(/doesn't match/);
  await empty.says(/paste its token/);
  empty.field("token").value = empty.helper.token;
  empty.field("connect").querySelector("button").click();
  await empty.says(/Connected/);
});
