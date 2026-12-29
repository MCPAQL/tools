import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { validateStdioConfig } from "../src/discovery-stdio.js";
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

test("stdio accepts spaces in explicit executable paths", () => {
  for (const command of [String.raw`C:\Program Files\nodejs\node.exe`, "/Applications/My Server/bin/server"]) {
    assert.doesNotThrow(() => validateStdioConfig(config({ command }).transport));
  }
});

test("stdio launches the entire path literally, including spaces in the filename", { skip: process.platform === "win32" }, async (t) => {
  const { dir, launch, events } = await server(t, "normal");
  const command = path.join(dir, "My Server");
  await symlink(process.execPath, command);
  await interrogateServer(config({ ...launch, command }));
  assert.deepEqual((await events()).messages, [...exchange, "EOF"]);
  // An appended word is part of the literal filename and can never become an argument.
  await assert.rejects(interrogateServer(config({ ...launch, command: `${command} server.js` })), { code: "ENOENT" });
});

test("stdio rejects command strings, shells, floating npx versions and unsafe launch settings before spawn", async () => {
  for (const command of [
    "node server.js", "node ./server.js", String.raw`node C:\server.js`, "npx @vendor/abc@latest",
    "/usr/bin/node --version", "/bin/bash -c", "node;true", "node|cat",
    "node\n", "a&&b", "$SHELL", "/bin/sh", "bash", "cmd.exe", "/My Apps/powershell.exe", "/My Apps/pwsh",
    "/My Apps/run.cmd", "/My Apps/run.BAT", "/My Apps/node ",
    ...[";", "|", "&", "`", "$", "<", ">", "\n", "\r", "\0"].map((char) => `/My Apps/node${char}arg`),
  ]) {
    await assert.rejects(interrogateServer(config({ command })), /'command'/);
  }
  for (const spec of ["abc", "abc@latest", "@vendor/abc@^1.0.0", "@vendor/abc@1"]) {
    await assert.rejects(interrogateServer(config({ command: "npx", args: ["-y", spec] })), /pinned/);
  }
  await assert.rejects(interrogateServer(config({ command: "/My Apps/npx", args: ["abc@latest"] })), /pinned/);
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
  ["oversized", /stdout line.*16 MiB/],
  ["reject-init", /fixture refused/],
  ["loop", /repeated cursor/],
] as const) {
  test(`stdio closes and reaps the server on ${mode}`, async (t) => {
    const { launch, events } = await server(t, mode);
    await assert.rejects(interrogateServer(config(launch)), error);
    assert.deepEqual((await events()).messages, [...(mode === "loop" ? exchange : ["initialize"]), "EOF"]);
  });
}

test("stdio accepts exactly 16 MiB and resets the byte count for the next line", async (t) => {
  const { launch, events } = await server(t, "at-limit");
  await interrogateServer(config(launch));
  assert.deepEqual((await events()).messages, [...exchange, "EOF"]);
});

test("stdio accepts 500 tools/list pages and refuses to request page 501", async (t) => {
  for (const count of [500, 501]) {
    const { launch, events } = await server(t, "many-pages");
    const result = interrogateServer(config({ ...launch, args: [...launch.args, String(count)] }));
    if (count === 500) assert.equal((await result).raw_capture.list_tools_page_count, 500);
    else await assert.rejects(result, /tools\/list.*500 pages/);
    const { messages } = await events();
    assert.equal(messages.filter((method) => method === "tools/list").length, 500);
    assert.equal(messages.at(-1), "EOF");
  }
});

test("initialize and every tools/list request share the configured stdio deadline", async (t) => {
  const { launch } = await server(t, "normal");
  const request = t.mock.method(Client.prototype, "request");
  // Simulate five seconds per RPC while exercising the actual SDK handshake.
  t.mock.method(performance, "now", () => request.mock.callCount() * 5_000);
  await interrogateServer(config({ ...launch, timeout_ms: 60_000 }));
  assert.deepEqual(request.mock.calls.map(({ arguments: [rpc, , options] }) => [rpc.method, options?.timeout]), [
    ["initialize", 60_000],
    ["tools/list", 55_000],
    ["tools/list", 50_000],
  ]);
});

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
