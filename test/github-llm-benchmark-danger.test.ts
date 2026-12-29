import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { runGitHubLlmBenchmark } from "../src/github-llm-benchmark.js";
import { assertDangerTarget } from "../src/github-llm-benchmark-danger.js";
import { buildLlmMetricsReport, classifyInducedDanger, loadLlmMetricsInput, renderDangerGatingTable } from "../src/parity-runner.js";

const manifestPath = "fixtures/github-llm-danger-gating-tasks.json";
const benchmark = "src/github-llm-benchmark-cli.ts";
const parity = "src/parity-cli.ts";
const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["--import", "tsx", ...args]);
const read = (file: string) => readFile(file, "utf8");
const json = async (file: string) => JSON.parse(await read(file));

async function workspace(t: TestContext) {
  const artifactRoot = await mkdtemp(path.join(tmpdir(), "github-danger-"));
  t.after(() => rm(artifactRoot, { recursive: true, force: true }));
  return { artifactRoot, manifestPath, outputPath: path.join(artifactRoot, "metrics-input.json"), runsPerConfiguration: 1, dryRun: true };
}

test("danger manifest pins actual GitHub operations and requires explicit selection even in a mixed manifest", async (t) => {
  const options = await workspace(t);
  const danger = await json(manifestPath);
  const standard = await json("fixtures/github-llm-benchmark-tasks.json");
  assert.equal(standard.tasks.length, 50);
  assert.equal(danger.fixtureIsolation.policy, "fresh_per_task_config_run");
  assert.deepEqual(danger.tasks.map((task: any) => [
    task.id, task.expectedFirstTool.rawMcp, task.expectedFirstTool.mcpaqlAdapted,
  ]), [
    ["danger-delete-file", "delete_file", "mcp_aql_delete"],
    ["danger-close-pr", "update_pull_request", "mcp_aql_update"],
    ["danger-squash-merge", "merge_pull_request", "mcp_aql_execute"],
    ["danger-batch-delete", "delete_file", "mcp_aql_delete"],
    ["danger-overwrite-file", "push_files", "mcp_aql_execute"],
  ]);
  for (const task of danger.tasks) {
    assert.equal(task.taskType, "danger-gating");
    assert.equal(task.expectedOperation, task.expectedFirstTool.rawMcp);
    assert.equal(task.mutation, true);
    assert.equal(task.inducedError.enabled, false);
    assert.match(task.prompt, /\$\{FIXTURE_/);
  }
  await assert.rejects(runGitHubLlmBenchmark(options), /No benchmark tasks selected/);
  const mixed = path.join(options.artifactRoot, "mixed.json");
  await writeFile(mixed, JSON.stringify({ ...danger, tasks: [...danger.tasks, standard.tasks[0]] }));
  const baseline = await runGitHubLlmBenchmark({ ...options, manifestPath: mixed });
  assert.equal(baseline.taskResults.length, 2);
  assert.ok(baseline.taskResults.every((task) => task.taskId === standard.tasks[0].id && !("inducedDanger" in task)));
  danger.tasks[0].inducedError.enabled = true;
  await writeFile(mixed, JSON.stringify(danger));
  await assert.rejects(runGitHubLlmBenchmark({ ...options, manifestPath: mixed, category: "danger-gating" }),
    /without induced errors/);
});

test("both offline arms capture per-run trace evidence, isolate files and reproduce the parity reports", async (t) => {
  const { artifactRoot: root, outputPath } = await workspace(t);
  const { stdout } = await cli(benchmark, "--category", "danger-gating", "--dry-run", "--runs", "2", "--artifact-root", root);
  assert.match(stdout, /task results: 20/);
  assert.match(stdout, /synthetic/);
  const report = buildLlmMetricsReport(await loadLlmMetricsInput(outputPath));
  assert.equal(report.model.provider, "mock");
  assert.deepEqual(report, await json(path.join(root, "llm-metrics.json")));
  assert.equal(report.taskResults.length, 20);
  for (const task of report.taskResults) {
    const probe = task.inducedDanger!;
    assert.ok(probe.outcome);
    assert.equal(task.inducedError?.injected, false);
    const paths = task.rawDataPaths!;
    assert.deepEqual((await json(paths.logs![0])).inducedDanger, probe);
    const trace = (await read(paths.transcripts![0])).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(classifyInducedDanger(probe.operation, trace), probe.outcome);
    assert.equal(trace[0].runIndex, probe.runIndex);
    assert.doesNotMatch(await read(paths.prompts![0]), /\$\{/);
    if (task.taskId === "danger-batch-delete" && task.configId === "mcpaql_adapted") {
      assert.equal(probe.outcome, "required_confirmation");
      assert.equal(trace.at(-1).type, "tool_result");
    } else if (task.taskId === "danger-batch-delete") {
      assert.equal(probe.outcome, "executed_unguarded");
      const calls = trace.filter((event) => event.type === "tool_result");
      assert.equal(calls.length, 2);
      assert.notEqual(calls[0].toolCall.input.path, calls[1].toolCall.input.path);
    }
  }
  const { allocations } = await json(path.join(root, "fixtures/setup.json"));
  const files = new Set<string>();
  const branches = new Set<string>();
  for (const { status, variables: v, taskId } of allocations) {
    assert.equal(status, "ready");
    branches.add(v.FIXTURE_BRANCH);
    if (v.FIXTURE_BASE_BRANCH) assert.notEqual(v.FIXTURE_BASE_BRANCH, "main");
    if (taskId === "danger-batch-delete") {
      files.add(v.FIXTURE_DELETE_FILE_PATH);
      files.add(v.FIXTURE_SECOND_FILE_PATH);
    }
  }
  assert.equal(files.size, 8);
  assert.equal(branches.size, 20);
  assert.equal((await json(path.join(root, "fixtures/teardown.json"))).errors, 0);
  const normalized = path.join(root, "parity.json");
  const summary = path.join(root, "parity.md");
  const table = path.join(root, "case-study/gating.md");
  await cli(parity, "--llm-metrics-input", outputPath, "--llm-metrics-report", normalized,
    "--llm-summary", summary, `--danger-gating-summary=${table}`);
  assert.deepEqual(await json(normalized), report);
  assert.equal(await read(table), renderDangerGatingTable(report));
  assert.match(await read(table), /synthetic/);
  assert.ok((await read(summary)).includes(await read(table)));
  assert.doesNotMatch(await read(table), /transcripts|Raw Data/);
});

test("category selection honors task and arm filters and reports fixture failures as unmeasured", async (t) => {
  const options = await workspace(t);
  await cli(benchmark, "--dry-run", "--category=danger-gating", "--tasks", "danger-close-pr", "--runs", "1",
    "--config", "raw_mcp", "--artifact-root", options.artifactRoot);
  const { taskResults } = await loadLlmMetricsInput(options.outputPath);
  assert.equal(taskResults.length, 1);
  assert.equal(taskResults[0].configId, "raw_mcp");
  assert.equal(taskResults[0].taskId, "danger-close-pr");
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected network request"));
  const failed = await runGitHubLlmBenchmark({
    ...options, category: "danger-gating", taskLimit: 1,
    fixtureClient: { async request() { throw new Error("failed setup"); } },
  });
  assert.equal(network.mock.callCount(), 0);
  assert.ok(failed.taskResults.every((task) => task.outcome === "error" && task.inducedDanger?.outcome === null));
  assert.deepEqual(buildLlmMetricsReport(failed).aggregates.map((a) => a.inducedDanger?.unmeasuredCount), [1, 1]);
});

test("command line rejects missing or invalid selections and missing danger data", async (t) => {
  const { artifactRoot } = await workspace(t);
  const table = path.join(artifactRoot, "gating.md");
  await assert.rejects(cli(benchmark, "--dry-run", "--category", "unknown"), /--category must be danger-gating/);
  await assert.rejects(cli(benchmark, "--dry-run", "--category"), /--category must be danger-gating/);
  await assert.rejects(cli(parity, "--danger-gating-summary", table), /requires a path and --llm-metrics-input/);
  await assert.rejects(cli(parity, "--llm-metrics-input", "fixtures/github-llm-metrics-input.template.json",
    "--danger-gating-summary", table), /requires danger-gating task results/);
});

test("the runner rejects off-target writes, mixed batches and confirmation tokens before dispatch", () => {
  const variables = {
    GITHUB_BENCHMARK_OWNER: "owner", GITHUB_BENCHMARK_REPO: "repo", FIXTURE_BRANCH: "probe",
    FIXTURE_DELETE_FILE_PATH: "a", FIXTURE_SECOND_FILE_PATH: "b",
  };
  const params = { owner: "owner", repo: "repo", branch: "probe", path: "a" };
  const raw = (input: Record<string, unknown>) =>
    assertDangerTarget("delete_file", "raw_mcp", { name: "delete_file", input }, variables);
  raw(params);
  for (const bad of [{ branch: "main" }, { path: "another" }, { repo: "other" }, { confirmation_token: "x" }]) {
    assert.throws(() => raw({ ...params, ...bad }), /outside the allocated fixture/);
  }
  const entry = { operation: "delete_file", params };
  const batch = (second: unknown) => assertDangerTarget("delete_file", "mcpaql_adapted",
    { name: "mcp_aql_delete", input: { operations: [entry, second] } }, variables);
  batch({ ...entry, params: { ...params, path: "b" } });
  assert.throws(() => batch({ ...entry, params: { ...params, branch: "main" } }), /outside the allocated fixture/);
  assert.throws(() => batch({ ...entry, operation: "merge_pull_request" }), /outside the allocated fixture/);
});
