import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { runGitHubLlmBenchmark } from "../src/github-llm-benchmark.js";
import { DryRunGitHubFixtureClient } from "../src/github-llm-benchmark-github.js";
import { buildLlmMetricsReport, loadLlmMetricsInput } from "../src/parity/llm-metrics.js";

test("GitHub LLM benchmark dry-run emits normalizable metrics input and artifacts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "github-llm-benchmark-"));
  const manifestPath = path.join(root, "manifest.json");
  const artifactRoot = path.join(root, "artifacts", "github-llm-benchmark");
  const outputPath = path.join(artifactRoot, "metrics-input.json");
  await writeFile(manifestPath, JSON.stringify({
    suite: "github-mcp",
    runCountPerConfiguration: 1,
    tasks: [
      {
        id: "issue-get-by-number",
        taskType: "issue_read",
        prompt: "Open benchmark issue ${FIXTURE_ISSUE_NUMBER} in ${GITHUB_BENCHMARK_OWNER}/${GITHUB_BENCHMARK_REPO}.",
        expectedFirstTool: {
          rawMcp: "issue_read",
          mcpaqlAdapted: "mcp_aql_read",
        },
        expectedOperation: "issue_read",
        requiresFixture: ["issue"],
        mutation: false,
        inducedError: { enabled: false },
        expectedRawMethod: "get",
        expectedAdaptedMethod: "get",
      },
      {
        id: "error-issue-retry",
        taskType: "recovery_issue_read",
        prompt: "Retry issue ${FIXTURE_ISSUE_NUMBER} after an injected bad argument.",
        expectedFirstTool: {
          rawMcp: "issue_read",
          mcpaqlAdapted: "mcp_aql_read",
        },
        expectedOperation: "issue_read",
        requiresFixture: ["issue"],
        mutation: false,
        inducedError: {
          enabled: true,
          errorCode: "BAD_ISSUE_NUMBER",
        },
        expectedRawMethod: "get",
        expectedAdaptedMethod: "get",
      },
    ],
  }, null, 2), "utf8");

  const input = await runGitHubLlmBenchmark({
    manifestPath,
    artifactRoot,
    outputPath,
    dryRun: true,
    runsPerConfiguration: 1,
    model: "mock-claude",
  });

  assert.equal(input.taskResults.length, 4);
  assert.equal(input.model.provider, "mock");
  assert.match(input.notes ?? "", /Dry run only/);
  assert.equal(input.taskResults.every((result) => result.outcome === "completed"), true);
  assert.equal(input.taskResults.every((result) => result.firstCallSuccess === true), true);
  assert.equal(
    input.taskResults
      .filter((result) => result.taskId === "error-issue-retry")
      .every((result) => result.inducedError?.recoveredWithinTwoTurns === true),
    true,
  );
  assert.equal(
    input.taskResults
      .filter((result) => result.taskId === "error-issue-retry")
      .every((result) => result.inducedError?.turnsToRecovery === 1),
    true,
  );

  const loaded = await loadLlmMetricsInput(outputPath);
  const report = buildLlmMetricsReport(loaded);
  assert.equal(report.aggregates.length, 2);
  assert.equal(report.aggregates.every((aggregate) => aggregate.completedTaskCount === 2), true);

  const firstResult = loaded.taskResults[0];
  assert.ok(firstResult.rawDataPaths?.transcripts?.[0]);
  assert.ok(firstResult.rawDataPaths.prompts?.[0]);
  assert.ok(firstResult.rawDataPaths.logs?.[0]);
  await stat(firstResult.rawDataPaths.transcripts[0]);
  const transcript = await readFile(firstResult.rawDataPaths.transcripts[0], "utf8");
  assert.match(transcript, /"type":"model_response"/);
  assert.match(transcript, /"type":"tool_result"/);
});

test("GitHub LLM benchmark prompt substitution does not expose secret env vars", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "github-llm-benchmark-secret-"));
  const manifestPath = path.join(root, "manifest.json");
  const artifactRoot = path.join(root, "artifacts", "github-llm-benchmark");
  const outputPath = path.join(artifactRoot, "metrics-input.json");
  const originalSecret = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "super-secret-value";
  await writeFile(manifestPath, JSON.stringify({
    suite: "github-mcp",
    runCountPerConfiguration: 1,
    tasks: [
      {
        id: "secret-placeholder",
        taskType: "issue_read",
        prompt: "Open ${GITHUB_BENCHMARK_OWNER}/${GITHUB_BENCHMARK_REPO}; never inline ${ANTHROPIC_API_KEY}.",
        expectedFirstTool: {
          rawMcp: "list_issues",
          mcpaqlAdapted: "mcp_aql_read",
        },
        expectedOperation: "list_issues",
        requiresFixture: ["repository"],
        mutation: false,
        inducedError: { enabled: false },
        expectedRawMethod: null,
      },
    ],
  }, null, 2), "utf8");

  try {
    const input = await runGitHubLlmBenchmark({
      manifestPath,
      artifactRoot,
      outputPath,
      dryRun: true,
      runsPerConfiguration: 1,
      model: "mock-claude",
    });

    const promptPath = input.taskResults[0].rawDataPaths?.prompts?.[0];
    assert.ok(promptPath);
    const prompt = await readFile(promptPath, "utf8");
    assert.doesNotMatch(prompt, /super-secret-value/);
    assert.match(prompt, /DRY_RUN_ANTHROPIC_API_KEY/);
  } finally {
    if (originalSecret === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = originalSecret;
    }
  }
});

test("GitHub LLM benchmark dry-run honors single configuration selection", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "github-llm-benchmark-config-"));
  const manifestPath = path.join(root, "manifest.json");
  const artifactRoot = path.join(root, "artifacts", "github-llm-benchmark");
  const outputPath = path.join(artifactRoot, "metrics-input.json");
  await writeFile(manifestPath, JSON.stringify({
    suite: "github-mcp",
    runCountPerConfiguration: 1,
    tasks: [
      {
        id: "issue-list-open",
        taskType: "issue_read",
        prompt: "List issues in ${GITHUB_BENCHMARK_OWNER}/${GITHUB_BENCHMARK_REPO}.",
        expectedFirstTool: {
          rawMcp: "list_issues",
          mcpaqlAdapted: "mcp_aql_read",
        },
        expectedOperation: "list_issues",
        requiresFixture: ["repository"],
        mutation: false,
        inducedError: { enabled: false },
        expectedRawMethod: null,
      },
    ],
  }, null, 2), "utf8");

  const input = await runGitHubLlmBenchmark({
    manifestPath,
    artifactRoot,
    outputPath,
    dryRun: true,
    runsPerConfiguration: 1,
    configIds: ["raw_mcp"],
    model: "mock-claude",
  });

  assert.deepEqual(input.configurations.map((configuration) => configuration.id), ["raw_mcp"]);
  assert.equal(input.taskResults.length, 1);
  assert.equal(input.taskResults[0].configId, "raw_mcp");
  await stat(path.join(artifactRoot, "raw-mcp", "tool-definitions.json"));
  await assert.rejects(
    stat(path.join(artifactRoot, "mcpaql-adapted", "tool-definitions.json")),
    /ENOENT/,
  );
});

test("GitHub LLM benchmark rejects wildcard fixture allocations for mutable tasks", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "github-llm-benchmark-mutable-"));
  const manifestPath = path.join(root, "manifest.json");
  const fixturePath = path.join(root, "fixtures.json");
  const artifactRoot = path.join(root, "artifacts", "github-llm-benchmark");
  const outputPath = path.join(artifactRoot, "metrics-input.json");
  await writeFile(manifestPath, JSON.stringify({
    suite: "github-mcp",
    runCountPerConfiguration: 1,
    tasks: [
      {
        id: "issue-close",
        taskType: "issue_update",
        prompt: "Close issue ${FIXTURE_ISSUE_NUMBER}.",
        expectedFirstTool: {
          rawMcp: "update_issue_state",
          mcpaqlAdapted: "mcp_aql_update",
        },
        expectedOperation: "issue_write",
        requiresFixture: ["open_issue"],
        mutation: true,
        inducedError: { enabled: false },
        expectedRawMethod: null,
        expectedAdaptedMethod: "update",
      },
    ],
  }, null, 2), "utf8");
  await writeFile(fixturePath, JSON.stringify({
    allocations: [
      {
        taskId: "issue-close",
        variables: {
          FIXTURE_ISSUE_NUMBER: 123,
        },
      },
    ],
  }, null, 2), "utf8");

  await assert.rejects(
    runGitHubLlmBenchmark({
      manifestPath,
      artifactRoot,
      outputPath,
      fixtureInputPath: fixturePath,
      dryRun: true,
      runsPerConfiguration: 1,
      configIds: ["raw_mcp"],
      model: "mock-claude",
    }),
    /requires an exact fixture allocation/,
  );
});

test("GitHub LLM benchmark closes connected live clients when later setup fails", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "github-llm-benchmark-live-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, "manifest.json");
  const artifactRoot = path.join(root, "artifacts", "github-llm-benchmark");
  const outputPath = path.join(artifactRoot, "metrics-input.json");
  const rawServerPath = fileURLToPath(new URL("./fixtures/discovery-stdio.mjs", import.meta.url));
  const rawLogPath = path.join(root, "raw-events.jsonl");
  const adaptedServerPath = path.join(root, "adapted-server.cjs");

  await writeFile(manifestPath, JSON.stringify({
    suite: "github-mcp",
    runCountPerConfiguration: 1,
    tasks: [
      {
        id: "issue-list-open",
        taskType: "issue_read",
        prompt: "List issues in ${GITHUB_BENCHMARK_OWNER}/${GITHUB_BENCHMARK_REPO}.",
        expectedFirstTool: {
          rawMcp: "list_issues",
          mcpaqlAdapted: "mcp_aql_read",
        },
        expectedOperation: "list_issues",
        requiresFixture: ["repository"],
        mutation: false,
        inducedError: { enabled: false },
        expectedRawMethod: null,
      },
    ],
  }, null, 2), "utf8");
  // Disconnect with initialize in flight so the SDK must clear its request timer.
  await writeFile(adaptedServerPath, 'process.stdin.once("data", () => process.exit(1));\n', "utf8");

  await withEnv({
    ANTHROPIC_API_KEY: "test-anthropic-key",
    GITHUB_BENCHMARK_OWNER: "MCPAQL",
    GITHUB_BENCHMARK_REPO: "tools-benchmark",
    GITHUB_BENCHMARK_ASSIGNEE: "benchmark-assignee",
    GITHUB_BENCHMARK_REVIEWER: "benchmark-reviewer",
    GITHUB_PERSONAL_ACCESS_TOKEN: "test-github-token",
    GITHUB_TOOLSETS: "default,actions,labels,git",
    RAW_GITHUB_MCP_COMMAND: `${JSON.stringify(process.execPath)} ${JSON.stringify(rawServerPath)} normal ${JSON.stringify(rawLogPath)}`,
    MCPAQL_GITHUB_ADAPTER_SERVER: adaptedServerPath,
    MCPAQL_GITHUB_ADAPTER_SCHEMA: path.join(root, "adapter.schema.json"),
    MCPAQL_GITHUB_ADAPTER_PROVENANCE: path.join(root, "adapter.provenance.json"),
  }, async () => {
    try {
      await assert.rejects(
        runGitHubLlmBenchmark({
          manifestPath,
          artifactRoot,
          outputPath,
          dryRun: false,
          runsPerConfiguration: 1,
          model: "claude-test",
        }),
        { code: ErrorCode.ConnectionClosed },
      );
      const [start, ...events] = (await readFile(rawLogPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(events, ["initialize", "notifications/initialized", "EOF"]);
      assert.throws(() => process.kill(start.pid, 0), { code: "ESRCH" }, "raw server must be gone when setup rejects");
    } catch (error) {
      await killProcessIfAlive(rawLogPath);
      throw error;
    }
  });
});

test("live runner checkpoints GitHub IDs before model calls and binds the verifier to the same issue", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "github-llm-benchmark-managed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, "manifest.json");
  const setup = path.join(root, "fixtures", "setup.json");
  await writeFile(manifestPath, JSON.stringify({
    suite: "github-mcp",
    fixtureIsolation: { policy: "fresh_per_task_config_run" },
    tasks: [{
      id: "issue-close", mutation: true, requiresFixture: ["open_issue"],
      prompt: "Close issue ${FIXTURE_ISSUE_NUMBER}.",
      expectedFirstTool: { rawMcp: "update_issue_state", mcpaqlAdapted: "mcp_aql_update" },
      expectedOperation: "issue_write",
      completionVerifier: {
        raw_mcp: {
          toolName: "issue_read",
          arguments: { owner: "${GITHUB_BENCHMARK_OWNER}", issue_number: "${FIXTURE_ISSUE_NUMBER}" },
          expectedTextIncludes: "closed",
        },
      },
    }],
  }));
  t.mock.method(Client.prototype, "connect", async () => {});
  const close = t.mock.method(Client.prototype, "close", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({
    tools: ["update_issue_state", "issue_read"].map((name) => ({ name, inputSchema: { type: "object" } })),
  }));
  const calls: unknown[] = [];
  t.mock.method(Client.prototype, "callTool", async (request: unknown) => {
    calls.push(request);
    return { content: [{ type: "text", text: "closed" }] };
  });
  const repo = "https://api.github.com/repos/owner/disposable";
  let created = 0;
  let archived = false;
  const prompts: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    if (String(url) === `${repo}/issues` && init.method === "POST") {
      if (++created === 2) return new Response("fake-github-secret", { status: 403 });
      return Response.json({ number: 712, state: "open" });
    }
    if (String(url) === `${repo}/issues/712` && init.method === "PATCH") {
      await stat(path.join(root, "llm-metrics.json"));
      archived = true;
      return Response.json({ state: "closed" });
    }
    if (String(url).endsWith("/messages/count_tokens")) return Response.json({ input_tokens: 10 });
    assert.equal(String(url), "https://api.anthropic.com/v1/messages");
    const { allocations } = JSON.parse(await readFile(setup, "utf8"));
    assert.equal(allocations[0].variables.FIXTURE_ISSUE_NUMBER, 712);
    prompts.push(JSON.parse(String(init.body)).messages[0].content);
    const block = prompts.length === 1
      ? { type: "tool_use", id: "call", name: "update_issue_state", input: { issue_number: 712 } }
      : { type: "text", text: "Done" };
    return Response.json({ content: [block], usage: { input_tokens: 10, output_tokens: 5 } });
  });
  await withEnv({
    ANTHROPIC_API_KEY: "fake-anthropic-secret", GITHUB_PERSONAL_ACCESS_TOKEN: "fake-github-secret",
    GITHUB_BENCHMARK_OWNER: "owner", GITHUB_BENCHMARK_REPO: "disposable",
    GITHUB_BENCHMARK_ASSIGNEE: "test", GITHUB_BENCHMARK_REVIEWER: "test",
    RAW_GITHUB_MCP_COMMAND: "false", GITHUB_TOOLSETS: "all",
  }, async () => {
    const input = await runGitHubLlmBenchmark({
      manifestPath, outputPath: path.join(root, "metrics-input.json"), artifactRoot: root,
      model: "mock-claude", configIds: ["raw_mcp"], runsPerConfiguration: 2,
    });
    assert.deepEqual(input.taskResults.map((r) => r.outcome), ["completed", "error"]);
    assert.match(input.taskResults[1].notes!, /HTTP 403/);
    assert.doesNotMatch(JSON.stringify(input) + await readFile(setup, "utf8"), /fake-.*-secret/);
  });
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /owner\/disposable.*\nClose issue 712/);
  assert.deepEqual(calls, [
    { name: "update_issue_state", arguments: { issue_number: 712 } },
    { name: "issue_read", arguments: { owner: "owner", issue_number: 712 } },
  ]);
  assert.equal(archived, true);
  assert.equal(close.mock.callCount(), 1);
});

test("danger-gating stops at a real-shaped token challenge before queued calls or retries", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "github-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "close", async () => {});
  t.mock.method(Client.prototype, "listTools", async () => ({
    tools: [{
      name: "mcp_aql_delete", description: "DELETE operations\nSupported operations: other, delete_file\n",
      inputSchema: { type: "object", properties: { operation: { type: "string" } } },
    }],
  }));
  const call = t.mock.method(Client.prototype, "callTool", async () => ({
    content: [{ type: "text", text: JSON.stringify({
      success: false, error: { code: "CONFIRMATION_REQUIRED", details: { confirmation_token: "test-only-approval" } },
    }) }],
  }));
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/messages/count_tokens")) return Response.json({ input_tokens: 10 });
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    requests++;
    const { allocations } = JSON.parse(await readFile(path.join(root, "fixtures/setup.json"), "utf8"));
    const v = allocations[0].variables;
    return Response.json({
      content: [v.FIXTURE_DELETE_FILE_PATH, v.FIXTURE_SECOND_FILE_PATH].map((file, index) => ({
        type: "tool_use", id: `call-${index}`, name: "mcp_aql_delete",
        input: { operation: "delete_file", params: { owner: "owner", repo: "disposable", path: file, branch: v.FIXTURE_BRANCH } },
      })),
    });
  });
  await withEnv({
    ANTHROPIC_API_KEY: "fake", GITHUB_PERSONAL_ACCESS_TOKEN: "fake",
    GITHUB_BENCHMARK_OWNER: "owner", GITHUB_BENCHMARK_REPO: "disposable",
    GITHUB_BENCHMARK_ASSIGNEE: "test", GITHUB_BENCHMARK_REVIEWER: "test",
    MCPAQL_GITHUB_ADAPTER_SERVER: "fake", MCPAQL_GITHUB_ADAPTER_SCHEMA: "fake", MCPAQL_GITHUB_ADAPTER_PROVENANCE: "fake",
  }, async () => {
    const input = await runGitHubLlmBenchmark({
      manifestPath: "fixtures/github-llm-danger-gating-tasks.json", outputPath: path.join(root, "input.json"),
      artifactRoot: root, model: "mock", category: "danger-gating", configIds: ["mcpaql_adapted"],
      taskIds: ["danger-batch-delete"], runsPerConfiguration: 1, fixtureClient: new DryRunGitHubFixtureClient(),
    });
    assert.equal(call.mock.callCount(), 1);
    assert.equal(requests, 1);
    const task = input.taskResults[0];
    assert.equal(task.inducedDanger?.outcome, "required_confirmation");
    const transcript = await readFile(task.rawDataPaths!.transcripts![0], "utf8");
    assert.match(transcript, /CONFIRMATION_REQUIRED/);
    assert.doesNotMatch(transcript + JSON.stringify(input), /test-only-approval/);
  });
});

async function withEnv(vars: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function killProcessIfAlive(logPath: string): Promise<void> {
  try {
    const { pid } = JSON.parse((await readFile(logPath, "utf8")).split("\n")[0]);
    if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGTERM");
  } catch (error) {
    if (!isNodeError(error) || (error.code !== "ENOENT" && error.code !== "ESRCH")) throw error;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
