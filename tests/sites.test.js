"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const sites = require("../extension/lib/sites.js");
const { identity } = require("../extension/lib/html5.js");
const manifest = require("../extension/manifest.json");
const { StandIn } = require("./stand_in.js");
const { youtube, until, wait } = require("./youtube.js");

test("only requests the selected host, supports denial, persistence and revocation", async t => {
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
  assert.ok(manifest.content_scripts.every(s => s.matches.every(m => m === "https://www.youtube.com/*")));
  for (const url of ["file:///a", "chrome://extensions", "http://127.0.0.1:8765", "https://www.youtube.com/watch", "invalid"]) {
    assert.equal(sites.scope(url), null);
  }
  const url = "https://media.example:8000/play?signature=private";
  const site = sites.scope(url);
  assert.equal(site.pattern, "https://media.example/*");
  let scripts = [], consent = false, injected = 0, removed = 0;
  const check = x => assert.deepEqual(x.origins, [site.pattern]);
  global.chrome = {
    permissions: {
      request: async x => { check(x); return consent; },
      contains: async x => { check(x); return consent; },
      remove: async x => { check(x); consent = false; }
    },
    tabs: { get: async () => ({url}), query: async () => [{id:1}],
      sendMessage: async (id, message) => { assert.equal(message.pattern, site.pattern); removed++; } },
    runtime: { getManifest: () => manifest },
    scripting: {
      getRegisteredContentScripts: async () => scripts,
      registerContentScripts: async items => { scripts = items; },
      unregisterContentScripts: async () => { scripts = []; },
      executeScript: async options => { assert.equal(options.target.tabId, 1); injected++; }
    }
  };
  t.after(() => { delete global.chrome; });
  await sites.enable(site, 1);
  assert.equal(scripts.length + injected, 0);
  consent = true;
  await sites.enable(site, 1);
  assert.ok(await sites.allowed(site));
  assert.equal(injected, 1);
  assert.equal(scripts[0].persistAcrossSessions, true);
  assert.deepEqual(scripts[0].matches, [site.pattern]);
  assert.ok(!scripts[0].js.includes("page.js"));
  consent = false;
  await sites.reconcile();
  assert.equal(scripts.length, 0);
  consent = true;
  await sites.enable(site, 1);
  await sites.disable(site);
  assert.equal(removed, 2);
  assert.equal(scripts.length, 0);
  assert.equal(consent, false);
});

test("media identity is versioned, stable across rotating URLs and scoped to the page and media", () => {
  const a = identity("https://video.test/a?k=private", "/v1?sig=1", 180);
  assert.match(a, /^html5-v1-[0-9a-f]+$/);
  assert.equal(a, identity("https://video.test/a", "/v1?sig=2", 180));
  assert.notEqual(a, identity("https://video.test/a", "/v2", 180));
  assert.notEqual(a, identity("https://other.test/a", "/v1", 180));
});

async function open(t, options = {}) {
  const helper = await new StandIn().start();
  const track = {kind:"subtitles", language:"en", mode:"disabled", cues: Array.from({length: 80}, (_,i) =>
    ({startTime: i * 2 + 0.8, endTime: i * 2 + 2, text: "<v Mina>Test " + i + "</v>"}))};
  const page = youtube({port:helper.port, token:helper.token, html5:{tracks:[track], ...options}});
  t.after(() => { page.close(); helper.stop(); });
  if (options.approved !== false) await until(() => page.panel()?.querySelector(".main"), 2000, "HTML5 panel");
  return { page, helper, track };
}

test("an accessible embedded player is discovered, and an inaccessible frame supplies no media", () => {
  const { mainVideo } = require("../extension/lib/html5.js");
  const video = {paused: false, hidden: false, closest: () => null, clientWidth: 400, clientHeight: 200};
  const frame = {contentDocument: { querySelectorAll: kind => kind === "video" ? [video] : [] }};
  const page = {querySelectorAll: kind => kind === "iframe" ? [frame] : []};
  assert.equal(mainVideo(page), video);
  frame.contentDocument = null;
  assert.equal(mainVideo(page), null);
});

test("a refused host receives no panel and sends nothing to the helper", async t => {
  const {page,helper} = await open(t, {approved:false});
  await wait(150);
  assert.equal(page.panel(), undefined);
  assert.equal(helper.asked.length, 0);
});

test("native captions preserve voice tags, and turning the site off stops playback", async t => {
  const {page,helper,track} = await open(t);
  page.press();
  await until(() => helper.to("/clip").length, 2000, "native speech");
  const cast = helper.to("/cast")[0].body;
  assert.equal(track.mode, "disabled");
  assert.ok(!JSON.stringify(helper.asked).includes("private"));
  assert.equal(cast.lines[0].text, "<v Mina>Test 0</v>");
  assert.equal(helper.to("/clip")[0].body.text, "Test 0");
  page.play();
  await until(() => page.element.volume === 0, 2600, "dub starts");
  page.notify({type:"detachSite", pattern:"https://other.example/*"});
  assert.ok(page.panel().host.isConnected);
  page.notify({type:"detachSite", pattern:"https://videos.example/*"});
  assert.equal(page.element.volume, 1);
  assert.equal(page.panel().host.isConnected, false);
  const count = helper.asked.length;
  await wait(250);
  assert.equal(helper.asked.length, count);
});

test("no native track allows a supplied caption file, and replacing the video stops the dub", async t => {
  const { page, helper } = await open(t, {tracks:[]});
  page.press();
  await until(() => /caption file/.test(page.text()), 2000, "file fallback");
  page.choose("sample.srt", "1\n00:00:01,000 --> 00:00:03,000\nHello.");
  await until(() => helper.to("/clip").length, 2000, "file speech");
  page.element.replaceWith(page.element.cloneNode());
  await until(() => !/lines read/.test(page.text()), 2000, "replacement");
  assert.equal(page.element.volume, 1);
  assert.equal(page.panel().querySelector(".main").textContent, "Dub this");
});

test("protected players never load speech, even with a file", async t => {
  const {page,helper} = await open(t);
  Object.defineProperty(page.element, "mediaKeys", {value:{}});
  page.choose("demo.srt", "1\n00:00:01,000 --> 00:00:03,000\nHello.");
  await until(() => /protected/.test(page.text()), 2000, "restricted source");
  assert.equal(helper.asked.length, 0);
});

test("native loading restores hidden state after navigation, and leaves user-enabled tracks alone", async t => {
  const {page,track,helper} = await open(t);
  track.cues = [];
  page.press();
  await until(() => track.mode === "hidden", 1000, "waiting for player");
  page.element.setAttribute("src", "next.mp4");
  await until(() => track.mode === "disabled", 1000, "stale load");
  assert.equal(helper.to("/cast").length, 0);
  track.mode = "showing";
  track.cues = [{startTime:1,endTime:2,text:"Hi"}];
  page.press();
  await until(() => helper.to("/clip").length, 2000, "new media");
  assert.equal(track.mode, "showing");
});
