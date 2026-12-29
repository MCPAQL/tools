import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { runConformanceValidation } from "../src/conformance.js";
import type { ConformanceReport } from "../src/types.js";

const read = "mcp_aql_read";
const create = "mcp_aql_create";
const remove = "mcp_aql_delete";
const mismatch = { success: false, error: { code: "VALIDATION_ENDPOINT_MISMATCH" } };
const success = { success: true, data: [] };
const fixture = fileURLToPath(new URL("./fixtures/conformance-stdio.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../src/conformance-cli.ts", import.meta.url));

async function schemas(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "mcpaql-conformance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, required] of [
    ["operation-input", ["operation", "params"]],
    ["operation-result", ["success"]],
    ["introspection-response", ["success", "data"]],
  ]) {
    await writeFile(path.join(root, `${name}.schema.json`), JSON.stringify({ $id: `https://fixture.test/${name}`, type: "object", required }));
  }
  return root;
}

function binding(report: ConformanceReport) {
  const checks = report.checks.filter((check) => check.name === "endpoint-binding");
  assert.equal(checks.length, 1);
  return checks[0];
}

type Call = { name: string; arguments: { operation: string; params: Record<string, unknown> } };

async function inProcess(t: TestContext, handle: (call: Call) => unknown, tools = [read, create, remove]) {
  const calls: Call[] = [];
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({ tools: tools.map((name) => ({ name })) }));
  t.mock.method(Client.prototype, "callTool", async (call: Call) => {
    calls.push(call);
    const payload = handle(call);
    return { content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }] };
  });
  const report = await runConformanceValidation({ schemaRoot: await schemas(t), server: { command: "unused" } });
  return { report, check: binding(report), calls };
}

const list = (...operations: unknown[]) => ({ success: true, data: { operations } });
const status = { name: "status", semantic_category: "READ", parameters: [] };

test("probes one safe READ on every registered CRUDE tool, with the same params and a positive control", async (t) => {
  const { report, calls, check } = await inProcess(t, ({ name, arguments: args }) => {
    if (args.operation === "introspect") {
      if (args.params.query) return { success: false, error: { code: "VALIDATION_UNKNOWN_PARAM" } };
      return list(
        { ...status, name: "introspect" },
        { ...status, name: "erase", semantic_category: "DELETE" },
        { ...status, name: "conflict", endpoint: "CREATE" },
        { ...status, name: "ambiguous" },
        { name: "ambiguous", endpoint: "DELETE" },
        { ...status, name: "unsafe", permissions: { destructive: true } },
        { ...status, name: "lookup", parameters: [{ name: "limit", required: true, default: 1 }] },
        status,
      );
    }
    return name === read ? success : mismatch;
  }, [read, remove, "mcp_aql_execute", create, "mcp_aql_update", "mcp_aql_admin", create]);
  assert.equal(report.passed, true);
  assert.equal(check.status, "pass");
  assert.deepEqual(report.summary, { passed: 5, failed: 0, na: 0 });
  assert.deepEqual(calls.slice(0, 2).map((c) => c.arguments.params), [{ query: "operations" }, {}]);
  assert.deepEqual(calls.slice(2).map((c) => c.name).sort(), [read, create, remove, "mcp_aql_update", "mcp_aql_execute"].sort());
  for (const call of calls.slice(2)) assert.deepEqual(call.arguments, { operation: "status", params: {} });
});

test("uses only documented required arguments and explains a routing-only positive control", async (t) => {
  const { calls, check } = await inProcess(t, ({ name, arguments: args }) => {
    if (args.operation === "introspect") return list({
      ...status,
      parameters: [{ name: "limit", required: true, default: 1 }, { name: "optional", default: true }],
    });
    return name === read ? { success: false, error: { code: "PERMISSION_DENIED" } } : mismatch;
  });
  assert.equal(check.status, "pass");
  assert.match(check.detail, /PERMISSION_DENIED.*routing only/);
  for (const call of calls.slice(1)) assert.deepEqual(call.arguments.params, { limit: 1 });
});

test("a multi-endpoint adapter with no safe READ fails without probing a write or introspect", async (t) => {
  const { calls, check } = await inProcess(t, () => list(
    { ...status, name: "introspect" },
    { name: "create_record", endpoint: "CREATE" },
    { ...status, name: "secret", parameters: [{ name: "key", required: true, sensitive: true, default: "test" }] },
    { ...status, parameters: [{ name: "id", required: true }] },
  ));
  assert.equal(calls.length, 1);
  assert.equal(check.status, "fail");
  assert.match(check.detail, /No safe.*READ/);
});

test("conflicting or malformed introspection details yield a report without probing an unsafe operation", async (t) => {
  const { calls, check, report } = await inProcess(t, ({ arguments: args }) => {
    if (!args.params.name) return list({ name: "conflict", endpoint: "READ" }, { name: "broken", endpoint: "READ" });
    if (args.params.name === "broken") return "{";
    return { success: true, data: { operation: { name: "conflict", endpoint: "UPDATE", parameters: [] } } };
  });
  assert.ok(calls.every((call) => call.arguments.operation === "introspect"));
  assert.equal(report.passed, false);
  assert.match(check.detail, /broken.*malformed JSON/);
});

test("summary-only discovery uses an empty probe when the named query returns the list again", async (t) => {
  const { calls, check } = await inProcess(t, ({ name, arguments: args }) => {
    if (args.operation === "introspect") return list({ name: "get_build", endpoint: "READ" });
    return name === read ? success : mismatch;
  }, [read, remove, "mcp_aql_extra"]);
  assert.equal(check.status, "pass");
  assert.deepEqual(calls.slice(2), [remove, read].map((name) => ({
    name, arguments: { operation: "get_build", params: {} },
  })));
});

for (const [label, response, diagnostic] of [
  ["data even when null", { ...mismatch, data: null }, /data present/],
  ["missing success", { error: mismatch.error }, /success=undefined/],
  ["malformed JSON", "{", /malformed JSON/],
  ["a tool error", new Error("fixture tool error"), /fixture tool error/],
] as const) {
  test(`rejects ${label} on a wrong endpoint and still probes the remaining tools`, async (t) => {
    const { calls, check, report } = await inProcess(t, ({ name, arguments: args }) => {
      if (args.operation === "introspect") return list(status);
      if (name === create) {
        if (response instanceof Error) throw response;
        return response;
      }
      return name === read ? success : mismatch;
    });
    assert.equal(report.passed, false);
    assert.equal(check.status, "fail");
    assert.match(check.detail, /mcp_aql_create/);
    assert.match(check.detail, diagnostic);
    assert.deepEqual(calls.slice(1).map((call) => call.name), [create, remove, read]);
  });
}

for (const code of ["VALIDATION_ENDPOINT_MISMATCH", "VALIDATION_WRONG_ENDPOINT", "NOT_FOUND_OPERATION"]) {
  test(`positive control rejects ${code} on mcp_aql_read`, async (t) => {
    const { check } = await inProcess(t, ({ name, arguments: args }) => {
      if (args.operation === "introspect") return list(status);
      return name === read ? { success: false, error: { code } } : mismatch;
    });
    assert.equal(check.status, "fail");
    assert.match(check.detail, /mcp_aql_read positive control failed/);
    assert.ok(check.detail.includes(code));
  });
}

test("a single endpoint skips probes and does not mask failed schema checks", async (t) => {
  const { calls, check, report } = await inProcess(t, () => "{", [read, "unrelated"]);
  assert.equal(calls.length, 1);
  assert.equal(check.status, "na");
  assert.equal(check.passed, null);
  assert.equal(report.passed, false);
  assert.deepEqual(report.summary, { passed: 2, failed: 2, na: 1 });
});

for (const mode of ["enforcing", "executes", "wrong-code", "single"]) {
  test(`stdio CLI prints and writes matching endpoint-binding reports for ${mode}`, async (t) => {
    const root = await schemas(t);
    const custom = mode === "wrong-code" ? ["--report", "nested/result.json"] : [];
    const result = spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), cli, "--command", process.execPath,
      "--args", JSON.stringify([fixture, mode]), "--schema-root", root, ...custom,
    ], { cwd: root, encoding: "utf8" });
    const passed = mode === "enforcing" || mode === "single";
    assert.equal(result.status, passed ? 0 : 1, result.stderr || result.stdout);
    const json = await readFile(path.join(root, custom[1] ?? "conformance-report.json"), "utf8");
    assert.equal(json, result.stdout);
    const report: ConformanceReport = JSON.parse(json);
    assert.equal(report.passed, passed);
    const check = binding(report);
    assert.equal(check.status, mode === "single" ? "na" : passed ? "pass" : "fail");
    assert.equal(check.passed, mode === "single" ? null : passed);
    assert.ok(!json.includes("private fixture value"));
    if (mode === "single") {
      assert.match(check.detail, /n\/a \(single endpoint\)/);
      assert.deepEqual(report.summary, { passed: 4, failed: 0, na: 1 });
    } else {
      assert.match(check.detail, /list_records/);
      assert.match(check.detail, /VALIDATION_ENDPOINT_MISMATCH/);
      if (mode === "enforcing") assert.match(check.detail, /mcp_aql_execute.*mcp_aql_read succeeded/);
      if (mode === "executes") assert.match(check.detail, /mcp_aql_create.*success=true.*mcp_aql_delete.*data present/);
      if (mode === "wrong-code") assert.match(check.detail, /mcp_aql_update.*VALIDATION_WRONG_ENDPOINT/);
    }
  });
}
