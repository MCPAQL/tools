import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const { serverInfo, tools } = JSON.parse(readFileSync(new URL("./discovery-tools.json", import.meta.url)));
const [mode, log, ...args] = process.argv.slice(2);
function record(event) {
  if (log) appendFileSync(log, JSON.stringify(event) + "\n");
}

record({
  pid: process.pid,
  cwd: process.cwd(),
  args,
  ambient: process.env.FIXTURE_AMBIENT,
  passed: process.env.FIXTURE_PASSED,
  fixed: process.env.FIXTURE_FIXED,
  resolved: process.env.FIXTURE_RESOLVED,
  source: process.env.FIXTURE_SOURCE,
});
if (mode === "stubborn" || mode === "wait-term") {
  process.on("SIGTERM", () => {
    record("SIGTERM");
    if (mode === "wait-term") process.exit(0);
  });
  setTimeout(() => process.exit(2), 10000);
}
if (mode === "runner") {
  const worker = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore", shell: false });
  record({ worker: worker.pid });
  worker.unref();
}

let state = "initialize";
let page = 0;
const lines = createInterface({ input: process.stdin });
lines.on("close", () => record("EOF"));
lines.on("line", (line) => {
  const { jsonrpc, method, id, params } = JSON.parse(line);
  record(method);
  assert.equal(jsonrpc, "2.0");
  assert.equal(method, state);
  if (method === "notifications/initialized") {
    assert.equal(id, undefined);
    state = "tools/list";
    return;
  }
  assert.notEqual(id, undefined);
  const send = (result) => {
    const line = JSON.stringify({ jsonrpc, id, result });
    if (mode === "at-limit" && method === "initialize") {
      return process.stdout.write(line + " ".repeat(16 * 1024 * 1024 - Buffer.byteLength(line)) + "\r\n");
    }
    console.log(line);
  };
  if (method === "initialize") {
    if (mode === "stall-init") return;
    if (mode === "malformed") return console.log("invalid JSON");
    // One byte over 16 MiB, split over many pipe reads, with no terminating newline.
    if (mode === "oversized") return process.stdout.write("é".repeat(8 * 1024 * 1024) + "x");
    if (mode === "reject-init") {
      return console.log(JSON.stringify({ jsonrpc, id, error: { code: -32603, message: "fixture refused" } }));
    }
    state = "notifications/initialized";
    return send({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo });
  }
  if (mode === "many-pages") {
    assert.equal(params?.cursor, page === 0 ? undefined : String(page));
    page++;
    return send({ tools: [], nextCursor: page < Number(args[0]) ? String(page) : undefined });
  }
  assert.equal(params?.cursor, page === 0 ? undefined : "page2");
  if (page === 1 && mode === "stubborn") return;
  const nextCursor = page === 0 || mode === "loop" ? "page2" : undefined;
  send({ tools: [tools[page++]], nextCursor });
});
