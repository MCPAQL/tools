import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { interrogateServer } from "../src/interrogate.js";
import type { StdioTransportConfig } from "../src/types.js";

const fixture = fileURLToPath(new URL("./fixtures/discovery-stdio.mjs", import.meta.url));
const config = (options: Partial<StdioTransportConfig>) => ({
  name: "fixture",
  transport: { type: "stdio" as const, command: process.execPath, ...options },
});

async function server(t: TestContext, mode: string) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "mcpaql-stdio-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, "events.jsonl");
  const launch = { args: [fixture, mode, log], cwd: dir };
  async function events() {
    const [start, ...messages] = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.throws(() => process.kill(start.pid, 0), { code: "ESRCH" }, "child must be gone when interrogation settles");
    return { start, messages };
  }
  return { dir, launch, events };
}

const exchange = ["initialize", "notifications/initialized", "tools/list", "tools/list"];

test("stdio CLI passes literal arguments, isolates secrets and shuts down with EOF", async (t) => {
  const { dir, launch, events } = await server(t, "normal");
  const args = ["two words", "a;echo b", "$(echo c)", ""];
  const input = config({
    ...launch,
    args: [...launch.args, ...args],
    env_passthrough: ["FIXTURE_PASSED"],
    env: { FIXTURE_RESOLVED: "${env:FIXTURE_SOURCE}", FIXTURE_FIXED: "literal" },
  });
  const file = path.join(dir, "config.json");
  await writeFile(file, JSON.stringify({
    ...input,
    headers: { Authorization: "${env:UNSET_HTTP_TOKEN}" },
    auth: { type: "bearer", token_command: "exit 1" },
  }));
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", "tsx", "src/cli.ts", "--config", file, "--out", dir,
  ], { env: { ...process.env, FIXTURE_AMBIENT: "unrelated", FIXTURE_SOURCE: "resolved-secret", FIXTURE_PASSED: "passed" } });
  const { start, messages } = await events();
  assert.deepEqual(start, { pid: start.pid, cwd: dir, args, passed: "passed", fixed: "literal", resolved: "resolved-secret" });
  assert.deepEqual(messages, [...exchange, "EOF"]);
  const text = await readFile(path.join(dir, "discovery-bundle.json"), "utf8");
  assert.doesNotMatch(text, /resolved-secret|unrelated|literal/);
  const bundle = JSON.parse(text);
  assert.equal(bundle.source.server_url, "stdio://fixture");
  assert.deepEqual(JSON.parse(stdout).footprint, bundle.raw_capture.footprint);
  assert.equal(bundle.raw_capture.footprint.tool_count, 2);
});

test("stdio rejects command strings, shells, floating npx versions and unsafe launch settings before spawn", async () => {
  for (const command of ["node server.js", "node;true", "node|cat", "node\n", "a&&b", "$SHELL", "/bin/sh", "bash", "cmd.exe"]) {
    await assert.rejects(interrogateServer(config({ command })), /'command'/);
  }
  for (const spec of ["abc", "abc@latest", "@vendor/abc@^1.0.0", "@vendor/abc@1"]) {
    await assert.rejects(interrogateServer(config({ command: "npx", args: ["-y", spec] })), /pinned/);
  }
  for (const timeout_ms of [0, -1, 1.5, Infinity, 2 ** 31]) {
    await assert.rejects(interrogateServer(config({ timeout_ms })), /timeout_ms/);
  }
  for (const options of [
    { args: "a b" }, { args: ["a\0b"] }, { env_passthrough: "PATH" }, { env_passthrough: ["BAD-NAME"] },
    { env: { "A=B": "value" } }, { env: JSON.parse('{"__proto__":"x"}') },
  ]) {
    await assert.rejects(interrogateServer(config(options as Partial<StdioTransportConfig>)), /stdio/);
  }
  const env = { KEY: "${env:MCPAQL_MISSING_FIXTURE_SECRET}" };
  await assert.rejects(interrogateServer(config({ env })), /Missing env var.*MCPAQL_MISSING/);
});

test("stdio reports launch errors without leaving a pending connection", async () => {
  await assert.rejects(interrogateServer(config({ command: "./missing-fixture-40" })), { code: "ENOENT" });
});

for (const [mode, error] of [
  ["malformed", /Invalid stdio JSON-RPC/],
  ["reject-init", /fixture refused/],
  ["loop", /repeated cursor/],
] as const) {
  test(`stdio closes and reaps the server on ${mode}`, async (t) => {
    const { launch, events } = await server(t, mode);
    await assert.rejects(interrogateServer(config(launch)), error);
    assert.deepEqual((await events()).messages, [...(mode === "loop" ? exchange : ["initialize"]), "EOF"]);
  });
}

test("the stdio deadline includes initialize", async (t) => {
  const { launch, events } = await server(t, "stall-init");
  await assert.rejects(interrogateServer(config({ ...launch, timeout_ms: 500 })), /timed out/);
  assert.deepEqual((await events()).messages, ["initialize", "EOF"]);
});

test("stdio sends SIGTERM when a successful server ignores EOF", async (t) => {
  const { launch, events } = await server(t, "wait-term");
  await interrogateServer(config(launch));
  assert.deepEqual((await events()).messages, [...exchange, "EOF", "SIGTERM"]);
});

test("stdio cleans up a POSIX runner's worker even after the runner exits", { skip: process.platform === "win32" }, async (t) => {
  const { launch, events } = await server(t, "runner");
  await interrogateServer(config(launch));
  const { messages: [{ worker }, ...messages] } = await events();
  assert.deepEqual(messages, [...exchange, "EOF"]);
  assert.throws(() => process.kill(worker, 0), { code: "ESRCH" });
});

test("stdio kills and reaps a server that stalls on page two and ignores SIGTERM", { timeout: 5000 }, async (t) => {
  const { launch, events } = await server(t, "stubborn");
  await assert.rejects(interrogateServer(config({ ...launch, timeout_ms: 500 })), /timed out/);
  assert.deepEqual((await events()).messages, [...exchange, "EOF", "SIGTERM"]);
});
