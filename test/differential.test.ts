import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { runDifferentialValidation } from "../src/differential.js";

const tenancy = {
  header: "X-Project-Id",
  noun: "project",
  list_operation: "list_projects",
  id_field: "id",
  name_field: "name",
};

async function writeFixture(t: TestContext, contents: string) {
  const root = await mkdtemp(path.join(tmpdir(), "differential-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "input.json");
  await writeFile(file, contents);
  return file;
}

// Exercise schema loading and the full report without launching a stdio server.
function mockAdapter(t: TestContext, parameters: Record<string, string[]>) {
  type Call = { arguments: { operation: string; params: { query: string; name?: string } } };
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "callTool", async ({ arguments: args }: Call) => {
    assert.equal(args.operation, "introspect");
    assert.equal(args.params.query, "operations");
    const { name } = args.params;
    const data = name
      ? { operation: { endpoint: "READ", mcpTool: "mcp_aql_read", parameters: parameters[name].map((param) => ({ name: param })) } }
      : { operations: Object.keys(parameters).map((name) => ({ name, endpoint: "READ" })) };
    return { content: [{ type: "text", text: JSON.stringify({ success: true, data }) }] };
  });
  return { command: "unused" };
}

async function diffSchema(t: TestContext, schema: unknown, adapter: Record<string, string[]>) {
  return runDifferentialValidation({
    bundlePath: "unused",
    expectedSchemaPath: await writeFixture(t, JSON.stringify(schema)),
    server: mockAdapter(t, adapter),
  });
}

test("loadTenancy exempts only scoped operations from reporting the generated tenant ID", async (t) => {
  const schema = {
    tenancy: { ...tenancy, unscoped_operations: ["account_info", "list_members"] },
    operations: {
      read: [
        { name: "search", params: { query: {} } },
        { name: "list_projects" },
        { name: "account_info" },
        { name: "list_members", params: { project_id: {} } },
      ],
    },
  };
  const report = await diffSchema(t, schema, {
    introspect: [],
    get_active_project: [],
    set_active_project: ["project_id"],
    get_active_team: [],
    search: ["query", "project_id"],
    list_projects: ["project_id"],
    account_info: ["project_id", "other"],
    list_members: ["project_id"],
  });

  assert.deepEqual(report.summary.extra_operations, ["get_active_team"]);
  assert.deepEqual(report.summary.notes, [
    "adapter_operation_count includes 3 synthetic adapter operation(s): introspect, get_active_project, set_active_project.",
  ]);
  const results = report.operations.map((op) => [op.operation, op.parameter_names_match, op.extra_parameters]);
  assert.deepEqual(results, [
    ["search", true, []],
    ["list_projects", false, ["project_id"]],
    ["account_info", false, ["project_id", "other"]],
    ["list_members", true, []],
  ]);
});

test("loadTenancy excludes the list even without unscoped_operations and suppresses only the exact selector", async (t) => {
  const schema = {
    tenancy: { ...tenancy, noun: "work_space", list_operation: "list_spaces" },
    operations: { read: [{ name: "list_spaces" }, { name: "search", params: { query: {} } }] },
  };
  const report = await diffSchema(t, schema, {
    list_spaces: ["work_space_id"],
    search: ["work_space_id", "project_id"],
  });
  assert.deepEqual(report.operations[0].extra_parameters, ["work_space_id"]);
  assert.deepEqual(report.operations[1].extra_parameters, ["project_id"]);
  assert.deepEqual(report.operations[1].missing_parameters, ["query"]);
  assert.equal(report.operations[1].parameter_names_match, false);
});

test("source-owned tenant IDs are compared normally, even if the schema omits an unscoped entry", async (t) => {
  const params = { project_id: {} };
  const schema = {
    tenancy: { ...tenancy, unscoped_operations: ["list_members"] },
    operations: { read: [{ name: "list_projects" }, { name: "list_members", params }, { name: "lookup", params }] },
  };
  const report = await diffSchema(t, schema, { list_projects: [], list_members: [], lookup: ["project_id"] });
  assert.equal(report.operations[0].parameter_names_match, true);
  assert.deepEqual(report.operations[1].missing_parameters, ["project_id"]);
  assert.equal(report.operations[1].parameter_names_match, false);
  assert.equal(report.operations[2].parameter_names_match, true);
});

for (const [label, config, noun = "project"] of [
  ["omitted", undefined],
  ["disabled", false],
  ["null", null],
  ["missing a noun", { list_operation: "list_projects" }],
  ["given a non-string noun", { ...tenancy, noun: 42 }, "42"],
  ["given an empty noun", { ...tenancy, noun: "" }, ""],
  ["given an invalid noun", { ...tenancy, noun: "Project" }, "Project"],
  ["missing list_operation", { noun: "project" }],
  ["given a blank list_operation", { ...tenancy, list_operation: " " }],
  ["given a non-array unscoped_operations", { ...tenancy, unscoped_operations: "search" }],
  ["given a non-string unscoped operation", { ...tenancy, unscoped_operations: [42] }],
] as const) {
  test(`loadTenancy leaves differences visible when ${label}`, async (t) => {
    const schema = { tenancy: config, operations: { read: [{ name: "search" }, { name: "list_projects" }] } };
    const report = await diffSchema(t, schema, {
      search: [`${noun}_id`],
      list_projects: [],
      [`get_active_${noun}`]: [],
      [`set_active_${noun}`]: [],
    });
    assert.deepEqual(report.summary.extra_operations, [`get_active_${noun}`, `set_active_${noun}`]);
    assert.equal(report.summary.notes, undefined);
    assert.deepEqual(report.operations[0].extra_parameters, [`${noun}_id`]);
    assert.equal(report.operations[0].parameter_names_match, false);
  });
}

test("malformed schema JSON fails with the schema path", async (t) => {
  const expectedSchemaPath = await writeFixture(t, "{");
  await assert.rejects(
    runDifferentialValidation({ bundlePath: "unused", expectedSchemaPath, server: mockAdapter(t, {}) }),
    /adapter schema '.*input\.json' returned malformed JSON/,
  );
});

test("without an expected schema, the bundle has no synthetic tenant names", async (t) => {
  const bundle = { normalized_bundle: { operations: [{ operation_name: "search", endpoint: "READ", params: [] }] } };
  const report = await runDifferentialValidation({
    bundlePath: await writeFixture(t, JSON.stringify(bundle)),
    server: mockAdapter(t, { search: ["project_id"], get_active_project: [], set_active_project: [], introspect: [] }),
  });
  assert.deepEqual(report.summary.extra_operations, ["get_active_project", "set_active_project"]);
  assert.deepEqual(report.operations[0].extra_parameters, ["project_id"]);
});
