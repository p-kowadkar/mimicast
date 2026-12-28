"use strict";
// When YouTube's caption replies come back empty, the lines come from its transcript panel instead.
const test = require("node:test");
const assert = require("node:assert/strict");
const { StandIn } = require("./stand_in.js");
const { youtube, wait, until } = require("./youtube.js");
const { parse, fromRows, transcriptLanguage } = require("../extension/lib/captions.js");

const ROWS = [
  { time: "0:01", ms: 1200, text: "MIRA: The kettle is on the roof again." },
  { time: "0:03", ms: 3400, text: "TOMAS: Then who is making the tea?" },
  { time: "0:03", ms: 3900, text: "MIRA: Not me." },
  { time: "0:06", ms: 6000, text: "[door slams]" },
  { time: "0:09", ms: 9000, text: "Meet me at 10:30, by the 2 lamps." },
  { time: "1:00:05", ms: 3605000, text: "TOMAS: That took an hour." },
];
const STARTS = [1, 3, 3, 6, 9, 3605];
const SPANISH = ["La tetera está otra vez en el tejado.", "¿Entonces quién prepara el té?"].map((text, i) => ({ time: `0:0${i + 1}`, ms: i * 1000, text }));
const JAPANESE = ["やかんがまた屋根にある。", "では誰がお茶を？"].map((text, i) => ({ time: `0:0${i + 1}`, ms: i * 1000, text }));
const detect = (language, isReliable = true) => () => ({ isReliable, languages: [{ language, percentage: 97 }] });

test("reads the rows of both kinds of panel data", () => {
  const segment = (row) => ({ item: { contentItems: [{ transcriptSegmentViewModel: row }] } });
  const lines = parse(JSON.stringify({ content: ROWS.map(({ time, text }) => segment({ simpleText: text, timestamp: time, timestampA11yLabel: "9 seconds" })) }));
  assert.deepEqual(lines.map((l) => l.start), STARTS);
  assert.deepEqual(lines.map((l) => l.raw), ROWS.map((r) => r.text));
  assert.equal(lines[3].text, "");
  assert.deepEqual(parse(JSON.stringify({ content: [segment({ simpleText: "No time" }), segment({ timestamp: "0:04" })] })), []);
});

test("lines that share a second both last until the next one", () => {
  assert.deepEqual(fromRows(ROWS).slice(0, 5).map((l) => l.end), [3, 6, 6, 9, 3605]);
});

test("finds the chosen language in the panel's menu, when there is one", () => {
  const menu = (items) => JSON.stringify({ footer: { languageMenu: { sortFilterSubMenuRenderer: { subMenuItems: items } } } });
  assert.equal(transcriptLanguage(menu([{ title: "English" }, { title: "Spanish", selected: true }])), "Spanish");
  for (const nothing of [menu([]), "{}", "", null, "{broken"]) assert.equal(transcriptLanguage(nothing), "");
});

// The rest runs in real time on pretend pages, all at once. Each first waits for YouTube's empty replies.
test("on the page", { concurrency: true }, async (t) => {
  const helper = await new StandIn().start();
  t.after(() => helper.stop());
  const open = (t, transcript, options = {}) => {
    const page = youtube({ port: helper.port, token: helper.token, empty: true, video: `v${Math.random()}`, transcript, ...options });
    if (page.shelf) page.shelf.video = transcript.video || page.state.shown;
    t.after(() => page.close());
    return page;
  };
  const sent = (page) => helper.to("/cast").find((a) => a.method === "POST" && a.body.video === page.state.shown)?.body.lines;
  const settled = (page) => until(() => page.panel().querySelector("button.main").textContent === "Stop" || page.panel().querySelector("p.problem").textContent, 40000, page.text());
  const read = async (page) => { page.press(); await settled(page); assert.match(page.text(), /lines read \(transcript panel\)/); return sent(page); };
  const refused = async (page, message) => {
    page.press();
    await settled(page);
    assert.match(page.text(), message);
    assert.equal(sent(page), undefined, "nothing went to the helper");
    assert.equal(page.element.volume, 1);
    assert.equal(page.panel().querySelector("button.main").textContent, "Dub this");
  };
  const tests = [];
  const check = (name, work) => tests.push(t.test(name, work));

  for (const layout of ["new", "old"]) for (const opened of [false, true]) for (const data of [true, false]) {
    if (opened && data) continue; // an open panel's reply came before; that's the test below
    check(`${layout} layout, panel ${opened ? "open" : "closed"}, ${data ? "from its data" : "off the page"}`, async (t) => {
      const page = open(t, { layout, open: opened, data, rows: ROWS });
      const lines = await read(page);
      assert.deepEqual(lines.map((l) => l.text), ROWS.map((r) => r.text), "labels, order and lines in the same second");
      assert.deepEqual(lines.map((l) => l.start), layout === "old" && data ? ROWS.map((r) => r.ms / 1000) : STARTS);
      assert.equal(page.shelf.clicks, opened ? 0 : 1);
      assert.equal(page.shelf.isOpen(), opened, "the panel is left the way the viewer had it");
      const said = () => helper.to("/clip").filter((a) => a.body.video === page.state.shown).map((a) => a.body.text);
      await until(() => said().includes("Meet me at 10:30, by the 2 lamps."), 4000, "speech");
      assert.ok(!said().some((text) => /MIRA|slams|seconds/.test(text)), said().join());
    });
  }

  check("uses the reply of a panel the viewer opened earlier, without touching it", async (t) => {
    const page = open(t, { rows: ROWS });
    page.shelf.open();
    await wait(200);
    page.shelf.rows = [];
    page.shelf.fill();
    assert.equal((await read(page)).length, ROWS.length);
    assert.deepEqual([page.shelf.clicks, page.shelf.closed], [0, 0]);
  });

  check("scrolls for rows that load late, reads none twice and scrolls back", async (t) => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ time: `0:${String(10 + Math.floor(i / 2)).padStart(2, "0")}`, text: i % 4 < 2 ? "Same words." : `Line ${i}.` }));
    const page = open(t, { open: true, data: false, rows, late: 7 });
    const lines = await read(page);
    assert.deepEqual(lines.map((l) => l.text), rows.map((r) => r.text));
    assert.equal(page.shelf.scrolled, 0);
  });

  check("a second copy of the panel isn't read as more lines", async (t) => {
    const page = open(t, { open: true, data: false, rows: ROWS });
    const copy = page.window.document.querySelector("ytd-engagement-panel-section-list-renderer").cloneNode(true);
    copy.setAttribute("visibility", "ENGAGEMENT_PANEL_VISIBILITY_HIDDEN");
    page.window.document.body.prepend(copy);
    assert.equal((await read(page)).length, ROWS.length);
  });

  check("refuses another language by its script", (t) => refused(open(t, { rows: JAPANESE }), /transcript isn't in English/));
  check("refuses another language in the same script", (t) => refused(open(t, { rows: SPANISH }, { detect: detect("es") }), /transcript is in Spanish, not English/));
  check("refuses by the panel's own language menu", (t) => refused(open(t, { layout: "old", rows: SPANISH, language: "es" }, { languages: ["en", "es"] }), /transcript is in Spanish, not English/));
  check("isn't put off by an unsure guess", async (t) => {
    assert.equal((await read(open(t, { rows: ROWS }, { detect: detect("nl", false) }))).length, ROWS.length);
  });
  check("an empty panel ends in a clear message, and is closed again", async (t) => {
    const page = open(t, { rows: [] });
    await refused(page, /didn't hand over the captions/);
    assert.equal(page.shelf.isOpen(), false);
  });
  check("rows without times end in a clear message", (t) => refused(open(t, { open: true, data: false, button: false, rows: ROWS.map((r) => ({ ...r, time: "soon" })) }), /didn't hand over the captions/));

  check("after moving to another video, the last one's rows are ignored", async (t) => {
    const page = open(t, { open: true, data: false, rows: ROWS });
    page.go("next");
    await wait(200);
    page.shelf.rows = [{ time: "0:02", text: "A different film." }];
    page.press();
    assert.deepEqual((await settled(page), sent(page)).map((l) => l.text), ["A different film."]);
  });
  check("a reply about another video is ignored", async (t) => {
    const page = open(t, { rows: ROWS, video: "somewhere-else" });
    page.shelf.fill = () => {};
    await refused(page, /didn't hand over the captions/);
  });
  check("moving on while it reads leaves the new video alone", async (t) => {
    const page = open(t, { rows: ROWS });
    page.shelf.data = false;
    const { fill } = page.shelf;
    page.shelf.fill = () => {};
    page.press();
    await until(() => page.shelf.clicks, 20000, "the panel to be opened");
    page.go("after");
    fill();
    await wait(2500);
    assert.equal(page.text(), "");
    assert.equal(sent(page), undefined);
  });

  check("working captions never touch the panel", async (t) => {
    const page = open(t, { rows: ROWS }, { empty: false });
    page.press();
    await until(() => /211 lines read \(English\)/.test(page.text()), 8000, page.text());
    assert.equal(page.shelf.clicks, 0);
  });
  await Promise.allSettled(tests);
});
