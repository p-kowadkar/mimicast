// Feed fresh synthetic speech through the same queue and local endpoints as a tab.
const {Recording, RATE} = require("./live.js");
const local = "http://127.0.0.1:8766";
const request = global.fetch;
global.fetch = (path, options) => request(local + path, {
  ...options, headers: {...options.headers, Origin: local}
});

async function probe() {
  const bytes = require("node:fs").readFileSync(0);
  const data = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  const run = new Recording(Math.ceil(data.length / RATE));
  const paced = process.argv.includes("--pace");
  for (let i = 0; i < data.length; i += 4096) {
    const end = Math.min(i + 4096, data.length);
    if (paced) {
      const wait = run.started + 1000 * end / RATE - performance.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    }
    run.append(data.subarray(i, end));
  }
  const stopped = performance.now();
  const [original, dialogue, background] = await run.finish();
  async function analyze(body) {
    const response = await fetch("/turns", {
      method: "POST", headers: {"Content-Type": "application/octet-stream"}, body
    });
    if (!response.ok) throw Error("Analysis failed, HTTP " + response.status);
    return response.json();
  }
  const report = {
    separator_s: run.seconds, original: await analyze(original), dialogue: await analyze(dialogue)
  };
  if (paced) {
    report.first_block_s = +run.first.toFixed(2);
    report.after_capture_s = +((performance.now() - stopped) / 1000).toFixed(2);
  }
  process.stdout.write(JSON.stringify(report) + "\n");
  process.stdout.write(Buffer.from(dialogue.buffer, 0, dialogue.byteLength));
  process.stdout.write(Buffer.from(background.buffer, 0, background.byteLength));
}

probe().catch(error => { console.error(error); process.exitCode = 1; });
