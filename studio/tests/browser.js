"use strict";
// A disposable Chrome with its own profile and a silent sound device. Never the viewer's browser.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), { spawn } = require("node:child_process");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function find() {
  if (process.env.CHROME) return process.env.CHROME;
  const root = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const inside = "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  const found = fs.existsSync(root) && fs.readdirSync(root).filter((n) => /^chromium-\d+$/.test(n)).map((n) => path.join(root, n, inside)).find(fs.existsSync);
  if (!found) throw new Error("Set CHROME to a Chrome for Testing program.");
  return found;
}

async function launch(flags = []) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mimistudio-"));
  const program = spawn(find(), ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-audio-output", "--autoplay-policy=no-user-gesture-required", "--window-size=1400,1000", ...flags, "about:blank"]);
  const kill = () => program.kill();
  process.on("exit", kill);
  const address = await new Promise((done, bad) => {
    let text = "";
    program.stderr.on("data", (d) => { text += d; const m = text.match(/DevTools listening on (ws:\S+)/); if (m) done(m[1]); });
    program.on("exit", () => bad(new Error("Chrome didn't start.")));
  });
  const socket = new WebSocket(address);
  await new Promise((r) => { socket.onopen = r; });
  let id = 0;
  const waiting = new Map(), listeners = [];
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (!m.id) return listeners.forEach((f) => f(m));
    const [done, bad] = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) bad(new Error(m.error.message)); else done(m.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((...both) => { waiting.set(++id, both); socket.send(JSON.stringify({ id, method, params, sessionId })); });

  async function tab(url) {
    const { targetId } = await send("Target.createTarget", { url });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const errors = [], requests = [];
    listeners.push((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      if (m.method === "Log.entryAdded" && m.params.entry.level === "error") errors.push(m.params.entry.text);
      if (m.method === "Network.requestWillBeSent") requests.push(m.params.request.url);
    });
    const mine = (method, params) => send(method, params, sessionId);
    for (const part of ["Runtime", "Page", "Log", "Network", "DOM"]) await mine(`${part}.enable`);
    const run = async (expression) => {
      const r = await mine("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const until = async (expression, ms, what) => {
      for (const end = Date.now() + ms; Date.now() < end; await wait(80)) { const v = await run(expression).catch(() => null); if (v) return v; }
      throw new Error(`Timed out: ${what}. ${await run("document.getElementById('state')?.textContent").catch(() => "")}`);
    };
    const files = async (selector, list) => {
      const { root } = await mine("DOM.getDocument");
      const { nodeId } = await mine("DOM.querySelector", { nodeId: root.nodeId, selector });
      await mine("DOM.setFileInputFiles", { nodeId, files: list });
    };
    const shot = async (file) => fs.writeFileSync(file, Buffer.from((await mine("Page.captureScreenshot", { format: "png", captureBeyondViewport: true })).data, "base64"));
    return { run, until, files, shot, errors, requests, send: mine };
  }
  const close = async () => {
    await send("Browser.close").catch(() => {});
    await wait(300);
    kill();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return { tab, close };
}

// The studio on a spare port, with the Python that has its models.
async function serve(program = process.env.STUDIO_PYTHON || "python3") {
  const server = spawn(program, ["-B", path.join(__dirname, "../studio.py"), "--port", "0"]);
  process.on("exit", () => server.kill());
  let text = "";
  const link = await new Promise((done, bad) => {
    for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { text += d; const m = text.match(/Open (\S+)/); if (m) done(m[1]); });
    server.on("exit", () => bad(new Error(text.slice(-500))));
  });
  return { link, log: () => text, stop: () => server.kill() };
}

module.exports = { launch, serve, wait };
