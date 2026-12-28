"use strict";
// Local and Sarvam on the watch page, against a stand-in for the helper. Runs in real time.
const test = require("node:test");
const assert = require("node:assert/strict");
const { StandIn, LOCAL, CLOUD } = require("./stand_in.js");
const { youtube, wait, until } = require("./youtube.js");

async function open(t, settings, options) {
  const helper = await new StandIn(settings).start();
  const page = youtube({ port: helper.port, token: helper.token, ...options });
  t.after(() => { page.close(); helper.stop(); });
  return { helper, page };
}
const dubbing = (page) => until(() => /[1-9]\d* ready ahead/.test(page.text()), 8000, `clips: ${page.text()}`);
const button = (page) => page.panel().querySelector("button.main").textContent;
const asks = (helper) => helper.asked.filter((a) => a.path !== "/status" && a.path !== "/settings");
const rows = (page) => [...page.panel().querySelectorAll(".who")];
function jump(page, to) {
  page.element.dispatchEvent(new page.window.Event("seeking"));
  page.element.currentTime = to;
  page.element.dispatchEvent(new page.window.Event("seeked"));
}

for (const key of [false, true]) {
  test(`Local dubs ${key ? "even when there's a Sarvam key" : "without a key"}, and every request says so`, async (t) => {
    const { helper, page } = await open(t, { key });
    page.press();
    await dubbing(page);
    assert.match(page.text(), /^Voices: Local, on this computer \| /);
    page.play();
    await wait(2500);
    assert.ok(page.sounds.length >= 1);
    assert.deepEqual([...new Set(asks(helper).map((a) => `${a.provider} ${a.status}`))], ["local 200"]);
    assert.ok(helper.to("/cast").length && helper.to("/clip").length);
    for (const { body } of helper.to("/clip")) assert.ok(!("provider" in body.trace), "the timing fields stay as they were");
    const copied = await page.timings();
    for (const secret of ["Someone", "Akane", "kosys", "Episode", "mac-", helper.token]) assert.ok(!copied.includes(secret), secret);
  });
}

test("says why a dub can't start, asks for no speech and never tries the other provider", async (t) => {
  const cases = [
    [{ voices: [], key: true }, /Install an English voice/],
    [{ local_voice: "mac-gone-us", key: true }, /saved local voice is missing/],
    [{ provider: "sarvam", key: false }, /Sarvam needs a key.*or choose Local/],
    [{ old: true, key: true }, /helper is older than the extension/],
    [{ provider: "somewhere", key: true }, /helper is older than the extension/],
  ];
  await Promise.all(cases.map(async ([settings, message]) => {
    const { helper, page } = await open(t, settings);
    page.press();
    await until(() => message.test(page.text()), 3000, `${message}: ${page.text()}`);
    await wait(300);
    assert.equal(button(page), "Dub this");
    assert.deepEqual(asks(helper), []);
    assert.equal(page.element.volume, 1);
  }));
});

test("when local speech breaks mid-watch the original plays on, and it stays local", async (t) => {
  const { helper, page } = await open(t, { key: true, failing: "Local speech failed. Choose another voice." });
  page.press();
  await until(() => /Local speech failed/.test(page.text()), 5000, page.text());
  page.play();
  await wait(2500);
  assert.equal(page.sounds.length, 0);
  assert.equal(Math.min(...page.levels), 1, "nothing was turned down");
  assert.ok(asks(helper).every((a) => a.provider === "local"));
  helper.failing = "";
  await until(() => /[1-9]\d* ready ahead/.test(page.text()) && !/failed/.test(page.text()), 9000, page.text());
});

test("a switch mid-watch stops the dub, and Dub this starts over with the new provider's cast", async (t) => {
  const { helper, page } = await open(t, { key: true });
  page.press();
  await dubbing(page);
  page.play();
  await until(() => page.levels.at(-1) === 0, 4000, "the original turned down");
  helper.provider = "sarvam";
  jump(page, 200); // somewhere with no clips yet
  await until(() => /voice source changed/.test(page.text()), 4000, page.text());
  assert.equal(button(page), "Dub this");
  assert.equal(page.element.volume, 1, "the original is back");
  const before = asks(helper).length;
  const sounds = page.sounds.length;
  await wait(1500);
  assert.equal(asks(helper).length, before, "nothing more is asked for");
  assert.equal(page.sounds.length, sounds);
  assert.match(page.text(), /voice source changed/, "a late reply doesn't wipe the message");

  const loads = page.state.requests.length;
  page.press();
  await until(() => /Voices: Sarvam, online/.test(page.text()), 3000, page.text());
  await dubbing(page);
  assert.equal(page.state.requests.length, loads, "the captions are kept");
  const { body } = helper.to("/cast").findLast((a) => a.method === "POST");
  assert.equal(body.provider, "sarvam");
  assert.equal(rows(page)[0].querySelector("select").value, CLOUD[0].id);
  assert.ok(helper.asked.filter((a) => a.active === "sarvam" && a.status === 200 && a.path === "/clip").every((a) => a.provider === "sarvam"));

  // And back again.
  page.press();
  helper.provider = "local";
  page.press();
  await dubbing(page);
  assert.equal(rows(page)[0].querySelector("select").value, LOCAL[0].id);
});

test("a late reply from the stopped dub can't stop or mark the next one", async (t) => {
  const { helper, page } = await open(t, { key: true, delay: 1500 });
  page.press();
  await until(() => helper.to("/clip").length === 4, 5000, "clips on their way");
  page.press(); // Stop
  Object.assign(helper, { provider: "sarvam", delay: 30 });
  page.press();
  await dubbing(page);
  await wait(1600);
  assert.equal(button(page), "Stop");
  const voiced = Number(page.text().match(/(\d+) voiced/)[1]);
  assert.equal(voiced, helper.to("/clip").filter((a) => a.provider === "sarvam" && a.status === 200).length);
});

test("a switch while casting ends in the same message, not in one voice", async (t) => {
  const { helper, page } = await open(t, { provider: "sarvam", key: true });
  page.press();
  await until(() => helper.to("/cast").length, 5000, "casting");
  helper.provider = "local";
  await until(() => /voice source changed/.test(page.text()), 4000, page.text());
  assert.ok(!/One voice for now/.test(page.text()));
  assert.equal(helper.to("/clip").length, 0);
  assert.equal(button(page), "Dub this");
});

test("an edit after a switch stops the dub and leaves the cast alone", async (t) => {
  const { helper, page } = await open(t, { key: true });
  page.press();
  await dubbing(page);
  // Paused with everything ahead in hand, so the edit is the only request that can meet the switch.
  for (let count = -1; count !== helper.asked.length; await wait(400)) count = helper.asked.length;
  helper.provider = "sarvam";
  const select = rows(page)[0].querySelector("select");
  select.value = LOCAL[2].id;
  select.dispatchEvent(new page.window.Event("change"));
  await until(() => /voice source changed/.test(page.text()), 3000, page.text());
  assert.deepEqual(helper.asked.filter((a) => a.status === 409).map((a) => a.path), ["/cast/edit"]);
});

test("local voices without a sex can be picked, and a corrected line plays again after a rewind", async (t) => {
  const { helper, page } = await open(t);
  page.press();
  await dubbing(page);
  const select = () => rows(page)[0].querySelector("select");
  assert.deepEqual([...select().options].map((o) => o.textContent), LOCAL.map((v) => v.name));
  assert.equal(select().querySelectorAll("optgroup").length, 0);
  page.play();
  await until(() => page.element.currentTime > 2.2, 5000, "the first line to play");
  page.window.dispatchEvent(new page.window.KeyboardEvent("keydown", { code: "Digit2", altKey: true }));
  await until(() => helper.to("/cast/edit").length, 3000, "the corrected line");
  assert.deepEqual([helper.to("/cast/edit")[0].body.provider, helper.to("/cast/edit")[0].body.line, helper.to("/cast/edit")[0].body.who], ["local", 0, "2"]);
  await wait(200);
  jump(page, 0);
  await until(() => page.element.currentTime > 2, 5000, "the replay");
  assert.equal(helper.to("/clip").findLast((a) => a.body.line === 0).speaker, LOCAL[1].id);
  const { summary, events } = JSON.parse(await page.timings());
  assert.equal(events.filter((e) => e.event === "started" && e.cue_id === "0").length, 2);
  assert.equal(summary.cues.stale_starts, 0);
});

test("a character whose voice was uninstalled still shows it", async (t) => {
  const { helper, page } = await open(t);
  page.press();
  await dubbing(page);
  helper.voices = LOCAL.slice(0, 2);
  helper.casts.values().next().value.people[1].voice = LOCAL[2].id;
  [...page.panel().querySelectorAll("details button")].find((b) => b.textContent === "Cast again").click();
  await until(() => rows(page)[1]?.querySelector("select").value === LOCAL[2].id, 4000, "the new cast");
  assert.equal(rows(page)[1].querySelector("select").selectedOptions[0].textContent, `${LOCAL[2].id} (not installed)`);
});
