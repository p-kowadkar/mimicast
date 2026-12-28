"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { StandIn, LOCAL } = require("./stand_in.js");
const { youtube, until, wait } = require("./youtube.js");
const { translate } = require("../extension/lib/languages.js");

async function open(t, language, translate, options = {}) {
  const helper = await new StandIn({ local_language: "hi", local_languages: { hi: LOCAL, en: LOCAL }, translate }).start();
  const page = youtube({ port: helper.port, token: helper.token, languages: [language], ...options });
  t.after(() => { page.close(); helper.stop(); });
  page.press();
  return { helper, page };
}

for (const source of ["ja", "ko"]) {
  test(source + " captions without English keep the same cast input when switching to and from Hindi", async t => {
    const { page, helper } = await open(t, source, ({ texts, target }) => ({ texts: texts.map(s => target + s) }));
    for (const target of ["hi", "en", "hi"]) {
      const num = helper.to("/clip").length;
      if (helper.to("/cast").length) {
        page.press();
        helper.local_language = target;
        page.press();
      }
      await until(() => helper.to("/clip").length > num, 5000, "translated speech");
      assert.equal(helper.to("/clip").at(-1).body.target, target);
      assert.ok(helper.to("/clip").at(-1).body.text.startsWith(target));
      assert.ok(helper.to("/translate").every(a => a.body.source === source && a.body.texts.length <= 8));
      assert.ok(page.text().includes(target === "hi" ? "Hindi" : "English"));
    }
    assert.equal(page.state.requests.length, 1);
    const casts = helper.to("/cast").map(a => a.body.lines);
    assert.equal(casts.length, 3);
    assert.deepEqual(casts[0], casts[1]);
    assert.deepEqual(casts[1], casts[2]);
    assert.equal(helper.to("/translate").filter(a => a.body.target === "hi").length, 1);
  });
}

test("changing the caption language reads the actual new track and cancels pending audio", async t => {
  const helper = await new StandIn({local_language:"en", local_languages:{en:LOCAL},
    translate: ({texts}) => ({texts:texts.map(() => "Translated.")})}).start();
  const page = youtube({port:helper.port, token:helper.token, languages:["en", "ja"]});
  t.after(() => {page.close(); helper.stop();});
  page.press();
  await until(() => helper.to("/clip").length, 3000, "English speech");
  const source = page.panel().querySelector("#mimicast-source");
  source.value = "ja";
  source.dispatchEvent(new page.window.Event("change"));
  await until(() => helper.to("/clip").some(a => a.body.text === "Translated."), 4000, "Japanese track");
  assert.match(helper.to("/cast").at(-1).body.lines[0].text, /だれか/);
  assert.equal(helper.to("/translate")[0].body.source, "ja");
  page.notify({type:"settingsChanged"});
  assert.equal(page.panel().querySelector(".main").textContent, "Dub this");
  assert.equal(page.element.volume, 1);
});

test("a Japanese direction reaches Local without being spoken or translated", async t => {
  const helper = await new StandIn({local_language:"en", local_languages:{en:LOCAL},
    translate: ({texts}) => ({texts:texts.map(() => "Here.")})}).start();
  const page = youtube({port:helper.port, token:helper.token});
  t.after(() => { page.close(); helper.stop(); });
  page.choose("line.vtt", "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n（小声）ここだよ。");
  await until(() => helper.to("/clip").length, 3000, "quiet line");
  assert.deepEqual(helper.to("/translate")[0].body.texts, ["ここだよ。"]);
  assert.equal(helper.to("/clip")[0].body.hint, "（小声）");
  assert.equal(helper.to("/clip")[0].body.text, "Here.");
});

test("a missing language stops the dub without sending the source to a mismatched voice", async t => {
  const { page, helper } = await open(t, "ko", () => ({error: "Install offline languages"}));
  await until(() => /Install offline/.test(page.text()), 4000);
  assert.equal(helper.to("/clip").length, 0);
  assert.equal(page.element.volume, 1);
  assert.equal(page.panel().querySelector(".main").textContent, "Dub this");
});

test("stopped translations cannot play after navigation", async t => {
  const { page, helper } = await open(t, "ja", async ({ texts }) => { await wait(400); return { texts }; });
  await until(() => helper.to("/translate").length, 4000);
  page.go("another");
  await wait(600);
  assert.equal(helper.to("/clip").length, 0);
});

test("coalesces nearby speech, rejects missing rows and retries on demand", async () => {
  const lines = ["A", "B", "A", "C"].map((text, index) => ({ text, index, start: index === 3 ? 40 : index }));
  const mine = { lines, sourceCode: "ko", target: "hi" };
  await assert.rejects(translate(mine, lines[0], async () => ({ok:true, data:{texts:["a"]}})), /lost/);
  let calls = 0;
  const ask = async ({body}) => {
    calls++;
    assert.deepEqual(body.texts, ["A", "B"]);
    return {ok:true, data:{texts:["a", "b"]}};
  };
  assert.deepEqual(await Promise.all(lines.slice(0,3).map(l => translate(mine,l,ask))), ["a","b","a"]);
  assert.equal(calls, 1);
});
