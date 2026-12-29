import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client as SdkClient, type Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Ajv } from "ajv";
import formats from "ajv-formats";

import { callMcpaql, callOfficial } from "../src/parity/calls.js";
import { loadAdapterMetadata } from "../src/parity/metadata.js";
import { runOperation } from "../src/parity/operation.js";
import { closeParityClients, mergeOfficialExtraHeaders, resolveUpstream, runParitySuite, writeRunReport } from "../src/parity/runner.js";
import {
  applyParamMappings,
  buildLlmMetricsReport,
  canonicalize,
  classify,
  upstreamErrorPayload,
  LLM_METRICS_REPORT_SCHEMA,
  extractMcpaqlPayload,
  extractOfficialPayload,
  firstDiff,
  isExpectedVerifyResult,
  loadLlmMetricsInput,
  maskVariantTokens,
  normalize,
  renderLlmMetricsMarkdownSummary,
  resolveAdapterPaths,
  resolveUpstreamToolName,
  writeLlmMetricsMarkdownSummary,
  writeLlmMetricsReport,
  type LlmMetricsReportInput,
  type RunReport,
} from "../src/parity-runner.js";

const execFile = promisify(execFileCallback);

test("resolveAdapterPaths defaults to bundled files beside the adapter server", () => {
  const serverPath = path.join("/tmp", "adapter", "dist", "server.js");

  assert.deepEqual(resolveAdapterPaths({ adapterServerJs: serverPath }), {
    adapterServerJs: serverPath,
    schemaPath: path.join("/tmp", "adapter", "dist", "schema.json"),
    provenancePath: path.join("/tmp", "adapter", "dist", "provenance.json"),
    adapterCwd: path.join("/tmp", "adapter"),
  });
});

test("resolveAdapterPaths supports explicit overrides and non-dist server filenames", () => {
  const serverPath = path.join("/tmp", "adapter", "build", "index.js");

  assert.deepEqual(resolveAdapterPaths({
    adapterServerJs: serverPath,
    schemaPath: path.join("/tmp", "schema.json"),
    provenancePath: path.join("/tmp", "prov.json"),
    adapterCwd: path.join("/tmp", "work"),
  }), {
    adapterServerJs: serverPath,
    schemaPath: path.join("/tmp", "schema.json"),
    provenancePath: path.join("/tmp", "prov.json"),
    adapterCwd: path.join("/tmp", "work"),
  });
});

test("resolveAdapterPaths resolves relative adapter server paths before deriving cwd", async (t) => {
  const previousCwd = process.cwd();
  const root = await mkdtemp(path.join(tmpdir(), "parity-paths-"));
  t.after(async () => {
    process.chdir(previousCwd);
    await rm(root, { recursive: true, force: true });
  });
  process.chdir(root);
  const cwdRoot = process.cwd();

  assert.deepEqual(resolveAdapterPaths({ adapterServerJs: path.join("adapter", "dist", "server.js") }), {
    adapterServerJs: path.join(cwdRoot, "adapter", "dist", "server.js"),
    schemaPath: path.join(cwdRoot, "adapter", "dist", "schema.json"),
    provenancePath: path.join(cwdRoot, "adapter", "dist", "provenance.json"),
    adapterCwd: path.join(cwdRoot, "adapter"),
  });
});

test("loadAdapterMetadata tolerates missing optional provenance", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "parity-metadata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const schemaPath = path.join(root, "schema.json");
  const provenancePath = path.join(root, "provenance.json");
  await writeFile(schemaPath, JSON.stringify({ operations: { READ: [{ name: "list_things" }] } }));

  const metadata = await loadAdapterMetadata({ schemaPath, provenancePath });

  assert.deepEqual(metadata.paramMappings, {});
  assert.deepEqual(metadata.upstreamToolNames, {});
  assert.deepEqual(metadata.adapterOps, [{ name: "list_things", endpoint: "read" }]);
});

test("loadAdapterMetadata fails on malformed provenance", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "parity-metadata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const schemaPath = path.join(root, "schema.json");
  const provenancePath = path.join(root, "provenance.json");
  await writeFile(schemaPath, JSON.stringify({ operations: { READ: [{ name: "list_things" }] } }));
  await writeFile(provenancePath, "{not-json");

  await assert.rejects(
    () => loadAdapterMetadata({ schemaPath, provenancePath }),
    /Failed to load adapter provenance/,
  );
});

test("mergeOfficialExtraHeaders strips Authorization so runtime token wins", (t) => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  t.after(() => {
    console.warn = originalWarn;
  });
  console.warn = (...args: unknown[]) => {
    warnings.push(args.join(" "));
  };

  assert.deepEqual(
    mergeOfficialExtraHeaders(
      "test-suite",
      "TEST_TOKEN",
      { Authorization: "Bearer stale", "X-MCP-Toolsets": "suite-tools", "X-Suite": "suite" },
      { authorization: "Bearer captured", "x-mcp-toolsets": "schema-tools", "X-Schema": "schema" },
    ),
    {
      "x-mcp-toolsets": "schema-tools",
      "X-Suite": "suite",
      "X-Schema": "schema",
    },
  );
  assert.equal(warnings.some((warning) => warning.includes("schema header overrides suite header: Authorization")), true);
  assert.equal(warnings.some((warning) => warning.includes("schema header overrides suite header: X-MCP-Toolsets")), true);
  assert.equal(warnings.some((warning) => warning.includes("ignoring extra header \"authorization\"")), true);
});

test("runParitySuite distinguishes missing HTTP tokenEnv from an unset variable", async () => {
  const suite = {
    name: "http-suite",
    upstreamUrl: "https://example.test/mcp",
    operations: [],
    async setupFixtures() { return {}; },
    async teardownFixtures() {},
  };
  const options = { adapterServerJs: "unused", reportPath: "unused" };
  await assert.rejects(runParitySuite(suite, options), /tokenEnv is required for HTTP/);
  const tokenEnv = "PARITY_TEST_UNSET_TOKEN";
  await assert.rejects(runParitySuite({ ...suite, tokenEnv }, options), /Token env var "PARITY_TEST_UNSET_TOKEN" not set/);
});

test("runParitySuite rejects invalid volatileKeys before starting a suite", async () => {
  for (const invalid of ["summary", null, [42], [""], ["  "], ["summary", "__proto__"], ["constructor"], ["prototype"]]) {
    await assert.rejects(runParitySuite({
      name: "invalid-keys",
      upstreamStdio: { command: "unused" },
      operations: [{
        name: "search", category: "PURE_READ", args: () => ({}),
        volatileKeys: invalid as string[], // JavaScript suite modules can bypass the type.
      }],
      async setupFixtures() { assert.fail("invalid configuration reached fixture setup"); },
      async teardownFixtures() {},
    }, { adapterServerJs: "unused", reportPath: "unused" }), /search.*volatileKeys/);
  }
});

test("runParitySuite tears down fixtures when transport creation fails", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "parity-teardown-"));
  const dist = path.join(root, "dist");
  await mkdir(dist);
  await writeFile(path.join(dist, "schema.json"), JSON.stringify({ operations: {} }));

  const tokenEnv = "PARITY_TEST_TOKEN";
  const previousToken = process.env[tokenEnv];
  process.env[tokenEnv] = "test-token";
  t.after(async () => {
    if (previousToken === undefined) {
      delete process.env[tokenEnv];
    } else {
      process.env[tokenEnv] = previousToken;
    }
    await rm(root, { recursive: true, force: true });
  });

  let tornDown = false;
  await assert.rejects(
    () => runParitySuite(
      {
        name: "bad-url-suite",
        upstreamUrl: "not a url",
        tokenEnv,
        operations: [],
        async setupFixtures() {
          return { created: true };
        },
        async teardownFixtures(fixtures) {
          tornDown = fixtures.created;
        },
      },
      {
        adapterServerJs: path.join(dist, "server.js"),
        reportPath: path.join(root, "report.json"),
      },
    ),
    /Invalid URL/,
  );

  assert.equal(tornDown, true);
});

test("RunReport accepts legacy HTTP reports and new writes include the transport", async (t) => {
  const legacy: RunReport = {
    suite: "report-suite",
    startedAt: "2026-06-03T00:00:00.000Z",
    finishedAt: "2026-06-03T00:00:01.000Z",
    adapterPath: "/tmp/adapter/dist/server.js",
    upstreamUrl: "https://example.test/mcp",
    totals: { TOTAL: 0 },
    ops: [],
  };
  assert.equal(legacy.upstreamTransport, undefined);
  const root = await mkdtemp(path.join(tmpdir(), "parity-report-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reportPath = path.join(root, "nested", "reports", "parity-report.json");
  await writeRunReport(reportPath, { ...legacy, upstreamTransport: "http" });

  const report: RunReport = JSON.parse(await readFile(reportPath, "utf8"));
  assert.deepEqual(report, { ...legacy, upstreamTransport: "http" });
});

test("buildLlmMetricsReport aggregates task-level LLM correctness metrics", () => {
  const report = buildLlmMetricsReport(sampleLlmMetricsInput());

  assert.equal(report.schemaVersion, "mcpaql.llm-metrics.v1");
  assert.equal(report.reportKind, "mcpaql-llm-metrics");
  assert.equal(report.aggregates.length, 2);

  const raw = report.aggregates.find((aggregate) => aggregate.configId === "raw_mcp");
  assert.ok(raw);
  assert.deepEqual(raw.firstCallSuccess, { successCount: 1, measuredCount: 2, rate: 0.5 });
  assert.deepEqual(raw.turnsToCompletion, { measuredCount: 1, total: 3, average: 3 });
  assert.deepEqual(raw.tokensToCompletion, { measuredCount: 1, total: 1000, average: 1000 });
  assert.deepEqual(raw.inducedErrorRecovery, {
    injectedTaskCount: 1,
    measuredCount: 1,
    recoveredWithinTwoTurnsCount: 0,
    rate: 0,
  });

  const adapted = report.aggregates.find((aggregate) => aggregate.configId === "mcpaql_adapted");
  assert.ok(adapted);
  assert.deepEqual(adapted.firstCallSuccess, { successCount: 2, measuredCount: 2, rate: 1 });
  assert.deepEqual(adapted.turnsToCompletion, { measuredCount: 2, total: 3, average: 1.5 });
  assert.deepEqual(adapted.tokensToCompletion, { measuredCount: 2, total: 800, average: 400 });
  assert.deepEqual(adapted.inducedErrorRecovery, {
    injectedTaskCount: 1,
    measuredCount: 1,
    recoveredWithinTwoTurnsCount: 1,
    rate: 1,
  });
});

test("LLM metrics report schema validates generated reports", () => {
  const report = buildLlmMetricsReport(sampleLlmMetricsInput());
  const ajv = new Ajv({ strict: false });
  formats.default(ajv);
  const validate = ajv.compile(LLM_METRICS_REPORT_SCHEMA);

  assert.equal(validate(report), true, JSON.stringify(validate.errors, null, 2));
});

test("renderLlmMetricsMarkdownSummary uses the normalized report data", () => {
  const markdown = renderLlmMetricsMarkdownSummary(buildLlmMetricsReport(sampleLlmMetricsInput()));

  assert.match(markdown, /LLM Correctness Metrics: github-mcp/);
  assert.match(markdown, /Raw MCP \\\| official/);
  assert.match(markdown, /MCPAQL adapted MCP/);
  assert.match(markdown, /List repository \\\| issues/);
  assert.match(markdown, /50\.0% \(1\/2\)/);
  assert.match(markdown, /recovered within 2 turns/);
  assert.match(markdown, /transcripts: `artifacts\/llm\/raw-list-issues.jsonl`/);
  assert.match(markdown, /Missing task metrics are shown as n\/a/);
});

test("writeLlmMetricsReport and markdown summary create missing directories", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "llm-metrics-report-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reportPath = path.join(root, "nested", "metrics", "llm-metrics.json");
  const summaryPath = path.join(root, "nested", "metrics", "llm-metrics.md");

  const report = await writeLlmMetricsReport(reportPath, sampleLlmMetricsInput());
  await writeLlmMetricsMarkdownSummary(summaryPath, report);

  const persistedReport = JSON.parse(await readFile(reportPath, "utf8")) as { schemaVersion: string; aggregates: unknown[] };
  const persistedSummary = await readFile(summaryPath, "utf8");
  assert.equal(persistedReport.schemaVersion, "mcpaql.llm-metrics.v1");
  assert.equal(persistedReport.aggregates.length, 2);
  assert.match(persistedSummary, /## Summary/);
});

test("mcpaql-parity supports standalone LLM metrics normalization", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "llm-metrics-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputPath = path.join(root, "input.json");
  const reportPath = path.join(root, "out", "llm-metrics.json");
  const summaryPath = path.join(root, "out", "llm-metrics.md");
  await writeFile(inputPath, JSON.stringify({
    ...sampleLlmMetricsInput(),
    parityReportPath: "stale/parity-report.json",
  }));

  const { stdout } = await execFile(process.execPath, [
    "--import",
    "tsx",
    "src/parity-cli.ts",
    "--llm-metrics-input",
    inputPath,
    "--llm-metrics-report",
    reportPath,
    "--llm-summary",
    summaryPath,
  ], { cwd: process.cwd() });

  const report = JSON.parse(await readFile(reportPath, "utf8")) as { parityReportPath: string; aggregates: unknown[] };
  const summary = await readFile(summaryPath, "utf8");
  assert.match(stdout, /\[llm-metrics\] report:/);
  assert.equal(report.parityReportPath, "stale/parity-report.json");
  assert.equal(report.aggregates.length, 2);
  assert.match(summary, /LLM Correctness Metrics: github-mcp/);
});

test("loadLlmMetricsInput rejects unknown task configurations", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "llm-metrics-load-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputPath = path.join(root, "input.json");
  await writeFile(inputPath, JSON.stringify({
    suite: "github-mcp",
    model: { provider: "anthropic", model: "claude-sonnet-4" },
    configurations: [{ id: "raw_mcp", label: "Raw MCP" }],
    taskResults: [{ taskId: "bad-task", configId: "mcpaql_adapted", outcome: "completed" }],
  }));

  await assert.rejects(
    () => loadLlmMetricsInput(inputPath),
    /references unknown LLM metrics configuration "mcpaql_adapted"/,
  );
});

test("buildLlmMetricsReport rejects task results with unknown configurations", () => {
  const input = sampleLlmMetricsInput();
  input.taskResults[0] = {
    ...input.taskResults[0],
    configId: "unknown" as "raw_mcp",
  };

  assert.throws(
    () => buildLlmMetricsReport(input),
    /references unknown LLM metrics configuration "unknown"/,
  );
});

test("buildLlmMetricsReport rejects duplicate configurations before aggregation", () => {
  const input = sampleLlmMetricsInput();
  input.configurations.push({ ...input.configurations[0] });

  assert.throws(
    () => buildLlmMetricsReport(input),
    /Duplicate LLM metrics configuration id "raw_mcp"/,
  );
});

test("closeParityClients closes both clients even when setup did not fully connect", async () => {
  const closed = new Set<string>();

  await closeParityClients(
    {
      async close() {
        closed.add("official");
      },
    },
    {
      async close() {
        closed.add("mcpaql");
      },
    },
  );

  assert.deepEqual(closed, new Set(["official", "mcpaql"]));
});

test("normalize masks volatile keys recursively", () => {
  const input = {
    id: 123,
    name: "repo",
    owner: {
      node_id: "abc",
      login: "mick",
    },
    items: [
      { html_url: "https://example.test", value: 42 },
      { request_id: "req-1", value: 43 },
    ],
  };

  assert.deepEqual(normalize(input), {
    id: "<VOL>",
    name: "repo",
    owner: {
      node_id: "<VOL>",
      login: "mick",
    },
    items: [
      { html_url: "<VOL>", value: 42 },
      { request_id: "<VOL>", value: 43 },
    ],
  });
});

test("normalize preserves stable numeric fields by default", () => {
  assert.deepEqual(
    normalize({ number: 1, size: 200, nested: { id: "abc" } }),
    { number: 1, size: 200, nested: { id: "<VOL>" } },
  );
});

test("canonicalize recursively sorts object keys without reordering arrays", () => {
  const canonical = canonicalize({
    z: 1,
    a: { y: 2, x: 3 },
    list: [{ b: 1, a: 2 }],
  });

  assert.equal(JSON.stringify(canonical), '{"a":{"x":3,"y":2},"list":[{"a":2,"b":1}],"z":1}');
});

test("maskVariantTokens masks variant words in string values and key names", () => {
  const masked = maskVariantTokens({
    "official-title": "created by official",
    nested: {
      "mcpaql-url": "used by mcpaql",
    },
  });

  assert.deepEqual(masked, {
    "<VARIANT>-title": "created by <VARIANT>",
    nested: {
      "<VARIANT>-url": "used by <VARIANT>",
    },
  });
});

test("applyParamMappings renames mapped params and preserves unmapped params", () => {
  assert.deepEqual(
    applyParamMappings({ owner: "MCPAQL", repo: "tools", unchanged: true }, { repo: "repository" }),
    { owner: "MCPAQL", repository: "tools", unchanged: true },
  );
});

test("resolveUpstreamToolName uses provenance source names when available", () => {
  assert.equal(
    resolveUpstreamToolName("create_issue", { create_issue: "Create Issue" }),
    "Create Issue",
  );
  assert.equal(resolveUpstreamToolName("list_issues", {}), "list_issues");
});

test("isExpectedVerifyResult defaults to successful verify calls", () => {
  assert.equal(
    isExpectedVerifyResult({}, { ok: true, raw: {}, payload: { exists: true } }, {}),
    true,
  );
  assert.equal(
    isExpectedVerifyResult({}, { ok: false, raw: null, payload: null, error: "not found" }, {}),
    false,
  );
});

test("isExpectedVerifyResult supports negative verification for deletes", () => {
  assert.equal(
    isExpectedVerifyResult({ expect: "error" }, { ok: false, raw: null, payload: null, error: "not found" }, {}),
    true,
  );
  assert.equal(
    isExpectedVerifyResult({ expect: "error" }, { ok: true, raw: {}, payload: { stillThere: true } }, {}),
    false,
  );
});

test("isExpectedVerifyResult supports custom predicates", () => {
  assert.equal(
    isExpectedVerifyResult(
      { isExpected: (result) => result.payload === "gone" },
      { ok: true, raw: "gone", payload: "gone" },
      {},
    ),
    true,
  );
});

test("runOperation reports each timed-out arm for reads and writes", async () => {
  const client = new SdkClient({ name: "timeout", version: "0" });
  client.callTool = async () => { throw new McpError(ErrorCode.RequestTimeout, "Request timed out"); };
  for (const category of ["PURE_READ", "PAIRED_WRITE", "ONESHOT_WRITE"] as const) {
    const result = await runOperation(
      { name: "slow", category, args: () => ({}) },
      "execute", {}, client, client, {}, undefined, {}, 1_000,
    );
    assert.equal(result.cls, category === "ONESHOT_WRITE" ? "MCPAQL_ERROR" : "BOTH_ERROR");
    assert.match(result.detail ?? "", /mcpaql slow timed out after 1000ms/);
    if (category !== "ONESHOT_WRITE") assert.match(result.detail ?? "", /official slow timed out after 1000ms/);
  }
});

function comparisonClients(officialPayload: Record<string, unknown>, data: Record<string, unknown>) {
  const official = new SdkClient({ name: "official", version: "0" });
  const mcpaql = new SdkClient({ name: "mcpaql", version: "0" });
  official.callTool = async () => ({ content: [], structuredContent: officialPayload });
  mcpaql.callTool = async () => ({ content: [{ type: "text", text: JSON.stringify({ success: true, data }) }] });
  return { official, mcpaql };
}

test("runOperation masks literal keys recursively only for the declaring operation", async () => {
  const payload = (n: number) => ({
    pid: n,
    summary: `overview ${n}`,
    results: [{ summary: `answer ${n}`, nested: [{ "score.*": n, scoreTotal: 5 }] }],
  });
  const data = payload(2);
  const { official, mcpaql } = comparisonClients(payload(1), data);
  const suiteOptions = { extraVolatileKeyPatterns: [/^pid$/] };
  const run = (name: string, volatileKeys?: string[]) => runOperation(
    { name, category: "PURE_READ", args: () => ({}), volatileKeys },
    "read", {}, official, mcpaql, {}, undefined, {}, 1000, suiteOptions,
  );

  const keys = ["summary", "score.*"];
  assert.equal((await run("search_knowledge_base", keys)).cls, "STRUCTURAL_PARITY");
  assert.equal((await run("get_document")).cls, "DIVERGENT");
  assert.equal((await run("list_documents", [])).cls, "DIVERGENT");
  const sibling = await run("get_document", ["Summary", "score.*"]);
  assert.equal(sibling.cls, "DIVERGENT");
  assert.match(sibling.detail ?? "", /results\[0\]\.summary/);

  data.results[0].nested[0].scoreTotal = 10;
  const changed = await run("search_knowledge_base", keys);
  assert.equal(changed.cls, "DIVERGENT");
  assert.equal(changed.detail, "results[0].nested[0].scoreTotal: 5 vs 10");
});

test("runOperation still reports a missing volatile field", async () => {
  const { official, mcpaql } = comparisonClients({ summary: "generated" }, {});
  const result = await runOperation(
    { name: "search", category: "PURE_READ", args: () => ({}), volatileKeys: ["summary"] },
    "read", {}, official, mcpaql, {}, undefined, {}, 1000,
  );
  assert.equal(result.cls, "DIVERGENT");
  assert.match(result.detail ?? "", /only-official: summary/);
});

test("runOperation combines operation, suite and write masks for paired writes and Copilot", async () => {
  const { official, mcpaql } = comparisonClients(
    { number: 1, pid: 2, summary: "one" },
    { number: 2, pid: 3, summary: "two" },
  );
  for (const category of ["PAIRED_WRITE", "COPILOT"] as const) {
    const result = await runOperation(
      { name: "create", category, args: () => ({}), volatileKeys: ["summary"] },
      "create", {}, official, mcpaql, {}, undefined, {}, 1000, { extraVolatileKeyPatterns: [/^pid$/] },
    );
    assert.equal(result.cls, "STRUCTURAL_PARITY", result.detail);
  }
});

test("runOperation distinguishes null verify args from missing verify and leaves timing to the runner", async () => {
  const official = {
    async callTool() {
      throw new Error("official verify should not be called");
    },
  } as unknown as Client;
  const mcpaql = {
    async callTool() {
      return {
        isError: false,
        content: [{
          type: "text",
          text: JSON.stringify({ success: true, data: { ok: true } }),
        }],
      };
    },
  } as unknown as Client;

  const result = await runOperation(
    {
      name: "delete_thing",
      category: "ONESHOT_WRITE",
      args: () => ({ id: "1" }),
      verify: {
        name: "get_thing",
        args: () => null,
      },
    },
    "delete",
    {},
    official,
    mcpaql,
    {},
    undefined,
    {},
    0,
  );

  assert.equal(result.cls, "UNVERIFIED_WRITE");
  assert.equal(result.detail, "verify args returned null");
  assert.equal("ms" in result, false);
});

function sampleLlmMetricsInput(): LlmMetricsReportInput {
  return {
    suite: "github-mcp",
    label: "fixture-only",
    generatedAt: "2026-06-03T00:00:00.000Z",
    model: {
      provider: "anthropic",
      model: "claude-sonnet-4",
      version: "2026-06-01",
    },
    configurations: [
      {
        id: "raw_mcp",
        label: "Raw MCP | official",
        server: {
          kind: "raw_mcp",
          name: "github-mcp-server",
          toolDefinitionsPath: "artifacts/llm/raw-tools.json",
        },
      },
      {
        id: "mcpaql_adapted",
        label: "MCPAQL adapted MCP",
        server: {
          kind: "mcpaql_adapter",
          adapterPath: "examples/github-adapter/dist/server.js",
          schemaPath: "examples/github-adapter/dist/schema.json",
          provenancePath: "examples/github-adapter/dist/provenance.json",
        },
      },
    ],
    rawDataPaths: {
      fixtures: ["artifacts/llm/fixtures.json"],
    },
    parityReportPath: "artifacts/parity/parity-report.json",
    taskResults: [
      {
        taskId: "list-issues",
        taskName: "List repository | issues",
        configId: "raw_mcp",
        outcome: "completed",
        firstCallSuccess: false,
        turnsToCompletion: 3,
        tokensToCompletion: {
          prompt: 600,
          completion: 250,
          toolDefinitions: 150,
          total: 1000,
        },
        inducedError: {
          injected: true,
          recoveredWithinTwoTurns: false,
          turnsToRecovery: null,
          finalOutcome: "gave_up",
        },
        rawDataPaths: {
          transcripts: ["artifacts/llm/raw-list-issues.jsonl"],
        },
      },
      {
        taskId: "create-issue",
        taskName: "Create issue",
        configId: "raw_mcp",
        outcome: "failed",
        firstCallSuccess: true,
        turnsToCompletion: 10,
        tokensToCompletion: {
          prompt: 5000,
          completion: 3000,
          toolDefinitions: 1999,
          total: 9999,
        },
        inducedError: {
          injected: false,
        },
      },
      {
        taskId: "list-issues",
        taskName: "List repository issues",
        configId: "mcpaql_adapted",
        outcome: "completed",
        firstCallSuccess: true,
        turnsToCompletion: 1,
        tokensToCompletion: {
          prompt: 180,
          completion: 120,
          total: 300,
        },
        inducedError: {
          injected: true,
          recoveredWithinTwoTurns: true,
          turnsToRecovery: 1,
          finalOutcome: "recovered",
        },
      },
      {
        taskId: "create-issue",
        taskName: "Create issue",
        configId: "mcpaql_adapted",
        outcome: "completed",
        firstCallSuccess: true,
        turnsToCompletion: 2,
        tokensToCompletion: {
          prompt: 250,
          completion: 250,
          total: 500,
        },
        inducedError: {
          injected: false,
        },
      },
    ],
    notes: "Fixture data validates report behavior only; it is not a benchmark result.",
  };
}

test("extractOfficialPayload prefers structured content and parses JSON text", () => {
  assert.deepEqual(
    extractOfficialPayload({ structuredContent: { ok: true }, content: [{ type: "text", text: "{\"ok\":false}" }] }),
    { ok: true },
  );
  assert.deepEqual(
    extractOfficialPayload({ content: [{ type: "text", text: "{\"ok\":true}" }] }),
    { ok: true },
  );
  assert.equal(
    extractOfficialPayload({ content: [{ type: "text", text: "plain text" }] }),
    "plain text",
  );
});

test("extractMcpaqlPayload unwraps success, failure, and upstream error envelopes", () => {
  assert.deepEqual(
    extractMcpaqlPayload({ success: true, data: { structured_content: { ok: true } } }),
    { ok: true },
  );
  assert.deepEqual(
    extractMcpaqlPayload({ success: false, error: { code: "NOPE" } }),
    { error: { code: "NOPE" } },
  );
  assert.deepEqual(
    extractMcpaqlPayload({ success: true, data: { is_error: true, content: [{ type: "text", text: "boom" }] } }),
    { error: { code: "UPSTREAM", message: "boom" } },
  );
});

test("callMcpaql treats adapter-wrapped upstream errors as failed calls", async () => {
  const client = {
    async callTool() {
      return {
        isError: false,
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            data: { is_error: true, content: [{ type: "text", text: "not found" }] },
          }),
        }],
      };
    },
  };

  const result = await callMcpaql(client as unknown as Client, "read", "get_thing", {}, 0);

  assert.equal(result.ok, false);
});

test("classify treats key-order-only differences as identical", () => {
  assert.deepEqual(
    classify(true, true, { x: 1, y: { a: 2, b: 3 } }, { y: { b: 3, a: 2 }, x: 1 }),
    { cls: "IDENTICAL" },
  );
});

test("classify treats volatile-only differences as structural parity", () => {
  assert.deepEqual(
    classify(true, true, { id: 1, name: "repo" }, { id: 2, name: "repo" }),
    { cls: "STRUCTURAL_PARITY" },
  );
});

test("classify treats number and size differences as divergent by default", () => {
  assert.equal(
    classify(true, true, { number: 1, size: 200 }, { number: 2, size: 201 }).cls,
    "DIVERGENT",
  );
});

test("classify can mask write-variant numeric metadata explicitly", () => {
  assert.deepEqual(
    classify(
      true,
      true,
      { number: 1, size: 200, name: "created" },
      { number: 2, size: 201, name: "created" },
      { extraVolatileKeyPatterns: [/^number$/i, /^size$/i] },
    ),
    { cls: "STRUCTURAL_PARITY" },
  );
});

test("classify distinguishes both-side and one-side errors", () => {
  assert.equal(classify(false, false, { err: "official" }, { err: "mcpaql" }).cls, "BOTH_ERROR");
  assert.equal(classify(false, true, { err: "official" }, { ok: true }).cls, "OFFICIAL_ERROR");
  assert.equal(classify(true, false, { ok: true }, { err: "mcpaql" }).cls, "MCPAQL_ERROR");
});

test("classify reports SAME_ERROR when the adapter passes through the official error", () => {
  const upstream = { error: { code: "capability_unavailable", message: "not declared" } };
  const wrapped = {
    error: {
      code: "UPSTREAM_TOOL_ERROR",
      message: "Upstream MCP tool 'comment' returned an error.",
      details: { source_tool: "comment", content: [{ type: "text", text: JSON.stringify(upstream) }], structured_content: null },
    },
  };
  assert.deepEqual(classify(false, false, upstream, wrapped).cls, "SAME_ERROR");
  assert.equal(classify(false, false, upstream, { error: { code: "UPSTREAM", message: JSON.stringify(upstream) } }).cls, "SAME_ERROR");
  assert.equal(classify(false, false, upstream, { error: { ...wrapped.error, details: { structured_content: upstream } } }).cls, "SAME_ERROR");
});

test("classify keeps BOTH_ERROR when the errors differ or the adapter rejected the call itself", () => {
  const upstream = { error: { code: "capability_unavailable" } };
  const other = { error: { code: "UPSTREAM_TOOL_ERROR", details: { content: [{ type: "text", text: JSON.stringify({ error: { code: "timeout" } }) }] } } };
  assert.equal(classify(false, false, upstream, other).cls, "BOTH_ERROR");
  assert.equal(classify(false, false, upstream, { error: { code: "VALIDATION_ERROR", message: "bad params" } }).cls, "BOTH_ERROR");
  const ownErrorWithContent = { error: { code: "VALIDATION_ERROR", details: { structured_content: upstream, content: [{ type: "text", text: JSON.stringify(upstream) }] } } };
  assert.equal(classify(false, false, upstream, ownErrorWithContent).cls, "BOTH_ERROR");
});

test("upstreamErrorPayload falls back to raw text that is not JSON", () => {
  const wrapped = { error: { code: "UPSTREAM_TOOL_ERROR", details: { content: [{ type: "text", text: "plain failure" }] } } };
  assert.equal(upstreamErrorPayload(wrapped), "plain failure");
  assert.equal(upstreamErrorPayload({ error: { code: "VALIDATION_ERROR" } }), undefined);
});

test("classify applies suite volatile keys to both results and errors", () => {
  const options = { extraVolatileKeyPatterns: [/(^|_)pid$/i] };
  assert.equal(classify(true, true, { lineage: { parent_pid: 1 } }, { lineage: { parent_pid: 2 } }, options).cls, "STRUCTURAL_PARITY");
  const wrapped = { error: { code: "UPSTREAM", message: JSON.stringify({ error: { pid: 2 } }) } };
  assert.equal(classify(false, false, { error: { pid: 1 } }, wrapped, options).cls, "SAME_ERROR");
});

test("classify reports a useful first diff for divergent payloads", () => {
  const result = classify(true, true, { root: { x: 1 } }, { root: { x: 2 } });

  assert.equal(result.cls, "DIVERGENT");
  assert.match(result.detail ?? "", /root\.x: 1 vs 2/);
});

test("firstDiff reports array length and key differences", () => {
  assert.equal(firstDiff([1], [1, 2]), "root: length 1 vs 2");
  assert.equal(
    firstDiff({ a: 1 }, { b: 1 }),
    "root: keys differ (only-official: a | only-mcpaql: b)",
  );
});

test("mergeOfficialExtraHeaders resolves ${env:VAR} schema header values", (t) => {
  const previous = process.env.PARITY_FIXTURE_PROJECT_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.PARITY_FIXTURE_PROJECT_ID;
    else process.env.PARITY_FIXTURE_PROJECT_ID = previous;
  });
  process.env.PARITY_FIXTURE_PROJECT_ID = "project_123";

  assert.deepEqual(
    mergeOfficialExtraHeaders("test-suite", "TEST_TOKEN", {}, { "X-Project-Id": "${env:PARITY_FIXTURE_PROJECT_ID}" }),
    { "X-Project-Id": "project_123" },
  );
});

test("normalize treats server timing and modification-time fields as volatile", () => {
  assert.deepEqual(
    normalize({ results: [], duration_ms: 234, search_duration_ms: 12, modified_at: "2026-10-13T19:47:11.37Z" }),
    normalize({ results: [], duration_ms: 267, search_duration_ms: 40, modified_at: "2026-10-13T19:47:11.48Z" }),
  );
});

test("classify masks only known call timings and reports semantic duration differences", () => {
  for (const key of ["duration_ms", "search_duration_ms", "execution_duration_ms", "request_duration_ms", "elapsed_ms", "DURATION_MS"]) {
    assert.equal(classify(true, true, { [key]: 10 }, { [key]: 20 }).cls, "STRUCTURAL_PARITY", key);
  }
  for (const key of ["media_duration_ms", "task_duration_ms", "video_duration_ms", "custom_duration_ms", "task_elapsed_ms"]) {
    const result = classify(true, true, { items: [{ [key]: 10 }] }, { items: [{ [key]: 20 }] });
    assert.equal(result.cls, "DIVERGENT", key);
    assert.equal(result.detail, `items[0].${key}: 10 vs 20`);
  }
});

test("normalization preserves prototype-shaped payload keys as data", () => {
  const a = JSON.parse('{"__proto__":{"value":1}}');
  const b = JSON.parse('{"__proto__":{"value":2}}');
  assert.deepEqual(normalize(a), a);
  assert.deepEqual(maskVariantTokens(a), a);
  assert.equal(classify(true, true, a, b).cls, "DIVERGENT");
});

const STDIO_FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "parity-stdio-servers.mjs");

async function stdioFixtureSchema(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), "parity-stdio-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const schemaPath = path.join(root, "schema.json");
  await writeFile(schemaPath, JSON.stringify({
    operations: { create: [{ name: "open_session" }], read: [{ name: "describe_session" }] },
  }));
  return { root, schemaPath };
}

type SessionFixtures = { official?: string; mcpaql?: string; closed?: string[] };

async function openOn(clients: { official: Client; mcpaql: Client }) {
  const official = await callOfficial(clients.official, "open_session", {}, 5_000);
  const mcpaql = await callMcpaql(clients.mcpaql, "create", "open_session", {}, 5_000);
  return {
    official: (extractOfficialPayload(official.raw) as { session_id: string }).session_id,
    mcpaql: (extractMcpaqlPayload(mcpaql.envelope) as { session_id: string }).session_id,
  };
}

test("runParitySuite runs a stdio upstream with per-arm sessions and no token", async (t) => {
  const { root, schemaPath } = await stdioFixtureSchema(t);
  let closedWith: SessionFixtures | undefined;
  let tornDownWith: SessionFixtures | undefined;

  const report = await runParitySuite<SessionFixtures>(
    {
      name: "stdio-suite",
      upstreamStdio: { command: process.execPath, args: [STDIO_FIXTURE, "upstream"], env: { PARITY_FIXTURE_FLAG: "set" } },
      operations: [
        { name: "open_session", category: "SKIP", args: () => null, note: "opened per arm by openSessions" },
        {
          name: "describe_session",
          category: "PURE_READ",
          args: (fixtures, variant) => ({ session_id: variant === "official" ? fixtures.official : fixtures.mcpaql }),
        },
      ],
      async setupFixtures() { return {}; },
      async openSessions(_fixtures, clients) {
        const sessions = await openOn(clients);
        const official = await callOfficial(clients.official, "describe_session", { session_id: sessions.official }, 5_000);
        const adapter = await callMcpaql(clients.mcpaql, "read", "describe_session", { session_id: sessions.mcpaql }, 5_000);
        assert.equal((extractOfficialPayload(official.raw) as { flag: string }).flag, "set");
        assert.equal((extractMcpaqlPayload(adapter.envelope) as { flag: string }).flag, "set");
        return sessions;
      },
      async closeSessions(fixtures, clients) {
        closedWith = fixtures;
        await callOfficial(clients.official, "close_session", { session_id: fixtures.official }, 5_000);
      },
      async teardownFixtures(fixtures) { tornDownWith = fixtures; },
    },
    { adapterServerJs: STDIO_FIXTURE, schemaPath, reportPath: path.join(root, "report.json") },
  );

  assert.equal(report.upstreamTransport, "stdio");
  assert.equal(report.upstreamUrl, `stdio:${process.execPath}`);
  const describe = report.ops.find((op) => op.name === "describe_session");
  // session_id differs per arm and is volatile.
  assert.equal(describe?.cls, "STRUCTURAL_PARITY", describe?.detail);
  assert.ok(closedWith?.official && closedWith.mcpaql && closedWith.official !== closedWith.mcpaql);
  assert.deepEqual(tornDownWith, closedWith);
});

test("runParitySuite closes sessions when opening them fails partway", async (t) => {
  const { root, schemaPath } = await stdioFixtureSchema(t);
  let closedWith: SessionFixtures | undefined;
  await assert.rejects(
    () => runParitySuite<SessionFixtures>(
      {
        name: "stdio-open-fails",
        upstreamStdio: { command: process.execPath, args: [STDIO_FIXTURE, "upstream"] },
        operations: [],
        async setupFixtures() { return { closed: [] }; },
        async openSessions(fixtures, clients) {
          fixtures.official = (await openOn(clients)).official;
          throw new Error("second session failed");
        },
        async closeSessions(fixtures) { closedWith = fixtures; },
        async teardownFixtures() {},
      },
      { adapterServerJs: STDIO_FIXTURE, schemaPath, reportPath: path.join(root, "report.json") },
    ),
    /second session failed/,
  );
  assert.ok(closedWith?.official, "closeSessions sees the session recorded before the failure");
});

test("a stalled closeSessions cannot block either stdio client or fixture teardown", async (t) => {
  const { root, schemaPath } = await stdioFixtureSchema(t);
  const events: string[] = [];
  const errors = t.mock.method(console, "error", () => {});
  await runParitySuite(
    {
      name: "stdio-close-stalls",
      upstreamStdio: { command: process.execPath, args: [STDIO_FIXTURE, "upstream"] },
      operations: [],
      async setupFixtures() { return {}; },
      async openSessions(fixtures, clients) {
        clients.official.onclose = () => events.push("official");
        clients.mcpaql.onclose = () => events.push("mcpaql");
        return fixtures;
      },
      async closeSessions() {
        // Advance just the hook's deadline, leaving the real stdio transports on real timers.
        t.mock.timers.enable({ apis: ["setTimeout"] });
        return new Promise<void>((resolve) => {
          setImmediate(() => {
            t.mock.timers.tick(5_000);
            t.mock.timers.reset();
            // Release the hook after its deadline so a regression fails without hanging the test.
            resolve();
          });
        });
      },
      async teardownFixtures() { events.push("teardown"); },
    },
    { adapterServerJs: STDIO_FIXTURE, schemaPath, reportPath: path.join(root, "report.json"), timeoutMs: 0 },
  );
  assert.match(errors.mock.calls[0].arguments.join(" "), /closeSessions timed out after 5000ms/);
  assert.deepEqual(events.slice(0, 2).sort(), ["mcpaql", "official"]);
  assert.equal(events[2], "teardown");
});

test("resolveUpstream needs exactly one upstream", () => {
  assert.throws(() => resolveUpstream({ name: "s" }), /needs upstreamUrl or upstreamStdio/);
  assert.throws(() => resolveUpstream({ name: "s", upstreamUrl: "https://x.test", upstreamStdio: { command: "x" } }), /sets both/);
  assert.throws(() => resolveUpstream({ name: "s", upstreamStdio: { command: "" } }), /needs a command/);
  assert.deepEqual(resolveUpstream({ name: "s", upstreamUrl: "https://x.test" }), { transport: "http", url: "https://x.test" });
});

test("call timeouts reset on progress, and the max total timeout cancels regardless", async (t) => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [STDIO_FIXTURE, "upstream"], stderr: "ignore" });
  const client = new SdkClient({ name: "timeouts", version: "0" });
  await client.connect(transport);
  t.after(async () => { await client.close(); });

  const adapterTransport = new StdioClientTransport({ command: process.execPath, args: [STDIO_FIXTURE], stderr: "ignore" });
  const adapter = new SdkClient({ name: "timeouts-adapter", version: "0" });
  await adapter.connect(adapterTransport);
  t.after(async () => { await adapter.close(); });

  // The fixture reports every 100ms. Run the independent calls together so each
  // deadline can tolerate many missed ticks without adding to the test duration.
  const timeoutMs = 1_500;
  const slow = { ms: 2_000, progress: true };
  const [withProgress, viaAdapter, silent, capped] = await Promise.all([
    callOfficial(client, "slow", slow, { timeoutMs }),
    callMcpaql(adapter, "read", "slow", slow, { timeoutMs }),
    callOfficial(client, "slow", { ...slow, progress: false }, { timeoutMs }),
    callOfficial(client, "slow", slow, { timeoutMs, maxTotalTimeoutMs: 1_800 }),
  ]);
  assert.equal(withProgress.ok, true, withProgress.error);
  assert.equal(viaAdapter.ok, true, viaAdapter.error);
  assert.equal(silent.ok, false);
  assert.equal(silent.error, "official slow timed out after 1500ms");
  assert.equal(capped.ok, false);
  assert.match(capped.error ?? "", /official slow exceeded the max total timeout of 1800ms/);
  assert.doesNotMatch(capped.error ?? "", /Error: /);
});
