import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runGitHubLlmBenchmark } from "../src/github-llm-benchmark.js";
import { FIXTURE_POLICY, GitHubBenchmarkFixtures, type DisposableAllocation } from "../src/github-llm-benchmark-fixtures.js";
import { DryRunGitHubFixtureClient, type GitHubFixtureClient } from "../src/github-llm-benchmark-github.js";
import { LLM_METRIC_CONFIG_IDS, loadLlmMetricsInput } from "../src/parity/llm-metrics.js";

const manifestPath = fileURLToPath(new URL("../fixtures/github-llm-benchmark-tasks.json", import.meta.url));
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const readJson = async (file: string) => JSON.parse(await readFile(file, "utf8"));

async function workspace(t: TestContext) {
  await mkdir("artifacts", { recursive: true });
  const artifactRoot = await mkdtemp("artifacts/github-llm-fixtures-");
  t.after(() => rm(artifactRoot, { recursive: true, force: true }));
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected fetch"); });
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const options = {
    artifactRoot, manifestPath, outputPath: path.join(artifactRoot, "metrics-input.json"),
    dryRun: true, runsPerConfiguration: 1,
  };
  return {
    options,
    setup: path.join(artifactRoot, "fixtures", "setup.json"),
    teardown: path.join(artifactRoot, "fixtures", "teardown.json"),
  };
}

test("12 repeats of every task on both arms use disjoint GitHub targets and deterministic allocations", async (t) => {
  const { options, setup, teardown } = await workspace(t);
  const settings = { artifactRoot: options.artifactRoot, namespace: "test", repository: "test/repo", assignee: "test", dryRun: true };
  const fixtures = new GitHubBenchmarkFixtures(new DryRunGitHubFixtureClient(), settings);
  const repeat = new GitHubBenchmarkFixtures(new DryRunGitHubFixtureClient(), settings);
  // The canonical release tasks are lookups. Exercise a mutable release target as well.
  const tasks = [...manifest.tasks, {
    id: "release-update", expectedOperation: "update_release", mutation: true,
    requiresFixture: ["release"], prompt: "Rename release ${FIXTURE_RELEASE_ID} tagged ${FIXTURE_TAG}.",
  }];
  const seen = new Map<string, Set<string | number>>();
  function unique(kind: string, value: string | number) {
    assert.ok(value, kind);
    const values = seen.get(kind) ?? new Set();
    assert.ok(!values.has(value), `duplicate ${kind} ${value}`);
    values.add(value);
    seen.set(kind, values);
  }
  for (const configId of LLM_METRIC_CONFIG_IDS) {
    for (const task of tasks) {
      for (let runIndex = 0; runIndex < 12; runIndex++) {
        const allocation = await fixtures.allocate(task, configId, runIndex);
        assert.deepEqual(allocation, await repeat.allocate(task, configId, runIndex));
        assert.equal(allocation.status, "ready", allocation.error);
        assert.equal(allocation.fixtureId, `${task.id}-${configId}-${runIndex}`);
        unique("tuple", allocation.fixtureId);
        const v = allocation.variables;
        unique("run", v.RUN_ID);
        if (task.mutation) assert.ok(allocation.resources.length > 0, task.id);
        for (const resource of allocation.resources) {
          if ("number" in resource) {
            unique("issue-or-pull", resource.number);
            unique(resource.kind, resource.number);
          } else if ("id" in resource) {
            unique(resource.kind, resource.id);
          } else if ("name" in resource) {
            unique(resource.kind === "branchTarget" ? "branch" : resource.kind, resource.name);
          } else {
            unique(resource.kind, resource.title);
          }
        }
        if (v.FIXTURE_FILE_PATH) unique("file", v.FIXTURE_FILE_PATH);
        if (v.FIXTURE_PULL_NUMBER || v.FIXTURE_PULL_TITLE) {
          assert.notEqual(v.FIXTURE_BASE_BRANCH, "main");
          assert.notEqual(v.FIXTURE_BASE_BRANCH, v.FIXTURE_BRANCH);
        }
        if (task.requiresFixture.includes("pending_review")) {
          assert.ok(v.FIXTURE_REVIEW_ID && v.FIXTURE_PULL_NUMBER && v.FIXTURE_CHANGED_FILE);
        }
        if (task.requiresFixture.includes("release")) assert.ok(v.FIXTURE_TAG && v.FIXTURE_RELEASE_ID);
      }
    }
  }
  for (const kind of ["issue", "pull", "branch", "label", "release", "tag", "review", "file", "issueTarget", "pullTarget"]) {
    assert.ok((seen.get(kind)?.size ?? 0) >= 24, kind);
  }
  await fixtures.writeSetup();
  await fixtures.teardown();
  const allocations = (await readJson(setup)).allocations as DisposableAllocation[];
  assert.equal(allocations.length, 24 * tasks.length);
  const cleanup = await readJson(teardown);
  assert.equal(cleanup.errors, 0);
  assert.equal(cleanup.results.length, allocations.length);
  for (const [i, allocation] of allocations.entries()) {
    const result = cleanup.results[i];
    assert.equal(result.fixtureId, allocation.fixtureId);
    assert.equal(result.status, "ok");
    assert.deepEqual(result.resources.map((r: { kind: string }) => r.kind), allocation.resources.map((r) => r.kind).reverse());
  }
});

test("file seeds, PR base changes and pending reviews use only the owning run's branches and paths", async (t) => {
  const { options, setup } = await workspace(t);
  const client = new DryRunGitHubFixtureClient();
  const seeds: unknown[] = [];
  const reviews: unknown[] = [];
  const fixtureClient: GitHubFixtureClient = {
    async request(method, route, body) {
      if (method === "PUT") seeds.push([body?.branch, route]);
      if (method === "POST" && route.endsWith("/reviews")) reviews.push([route, body]);
      return client.request(method, route, body);
    },
  };
  await runGitHubLlmBenchmark({
    ...options, fixtureClient, configIds: ["raw_mcp"],
    taskIds: ["pull-update-branch", "pull-add-review-comment", "repo-file-create", "repo-file-delete"],
  });
  const [update, review, create, remove] = (await readJson(setup)).allocations.map((a: DisposableAllocation) => a.variables);
  assert.deepEqual(seeds, [
    [update.FIXTURE_BRANCH, `/contents/${update.FIXTURE_FILE_PATH}`],
    [update.FIXTURE_BASE_BRANCH, `/contents/${update.FIXTURE_FILE_PATH}.base`],
    [review.FIXTURE_BRANCH, `/contents/${review.FIXTURE_CHANGED_FILE}`],
    [remove.FIXTURE_BRANCH, `/contents/${remove.FIXTURE_DELETE_FILE_PATH}`],
  ]);
  assert.ok(create.FIXTURE_BRANCH && create.FIXTURE_FILE_PATH);
  assert.deepEqual(reviews, [[`/pulls/${review.FIXTURE_PULL_NUMBER}/reviews`, {
    body: "Disposable benchmark review",
    comments: [{ path: review.FIXTURE_CHANGED_FILE, line: 1, side: "RIGHT", body: "Benchmark comment" }],
  }]]);
});

test("runner uses allocated IDs, labels and branches in prompts, logs and reports before teardown", async (t) => {
  const { options, setup, teardown } = await workspace(t);
  const client = new DryRunGitHubFixtureClient();
  let reportsChecked = false;
  const fixtureClient: GitHubFixtureClient = {
    async request(method, route, body) {
      if (method === "DELETE" && !reportsChecked) {
        await stat(setup);
        await stat(options.outputPath);
        await stat(path.join(options.artifactRoot, "llm-metrics.json"));
        await stat(path.join(options.artifactRoot, "llm-metrics.md"));
        reportsChecked = true;
      }
      return client.request(method, route, body);
    },
  };
  const input = await runGitHubLlmBenchmark({ ...options, fixtureClient });
  assert.ok(reportsChecked);
  const file = await readJson(setup);
  const allocations = file.allocations as DisposableAllocation[];
  assert.equal(file.policy, FIXTURE_POLICY);
  assert.equal(allocations.length, 2 * manifest.tasks.length);
  assert.equal(input.taskResults.length, allocations.length);
  assert.equal((await readJson(teardown)).errors, 0);
  const loaded = await loadLlmMetricsInput(options.outputPath);
  assert.deepEqual(loaded.rawDataPaths?.fixtures, [manifestPath, setup, teardown]);
  for (const [index, result] of loaded.taskResults.entries()) {
    const allocation = allocations[index];
    assert.equal(result.outcome, "completed", result.notes);
    assert.equal(result.taskId, allocation.taskId);
    assert.equal(result.configId, allocation.configId);
    assert.deepEqual(result.rawDataPaths?.fixtures, loaded.rawDataPaths?.fixtures);
    const prompt = await readFile(result.rawDataPaths!.prompts![0], "utf8");
    assert.doesNotMatch(prompt, /\$\{|DRY_RUN_FIXTURE/);
    const task = manifest.tasks.find((entry: { id: string }) => entry.id === result.taskId);
    for (const [, key] of task.prompt.matchAll(/\$\{(FIXTURE_\w+|RUN_ID)\}/g)) {
      assert.ok(prompt.includes(String(allocation.variables[key])), key);
    }
    const log = await readJson(result.rawDataPaths!.logs![0]);
    assert.equal(log.runIndex, allocation.runIndex);
  }

  // The serialized allocation also works through the existing coordinator handoff.
  const replay = await runGitHubLlmBenchmark({
    ...options, artifactRoot: path.join(options.artifactRoot, "replay"),
    outputPath: path.join(options.artifactRoot, "replay", "metrics-input.json"),
    fixtureInputPath: setup, taskIds: ["issue-close", "pull-merge", "repo-file-delete"],
    fixtureClient: { request: async () => assert.fail("must not manage external fixtures") },
  });
  for (const result of replay.taskResults) {
    assert.equal(result.outcome, "completed");
    const original = input.taskResults.find((r) => r.taskId === result.taskId && r.configId === result.configId)!;
    assert.equal(await readFile(result.rawDataPaths!.prompts![0], "utf8"), await readFile(original.rawDataPaths!.prompts![0], "utf8"));
  }
});

test("provision and reset errors skip model data, retain partial resources and allow independent cleanup", async (t) => {
  const { options, setup, teardown } = await workspace(t);
  const client = new DryRunGitHubFixtureClient();
  const calls: string[] = [];
  let failProvision = true;
  let failReset = true;
  const fixtureClient: GitHubFixtureClient = {
    async request(method, route, body) {
      calls.push(`${method} ${route}`);
      if (failProvision && route === "/issues" && method === "POST") {
        failProvision = false;
        throw new Error("cannot provision issue after creating label");
      }
      if (failReset && route.startsWith("/issues/") && method === "PATCH") {
        failReset = false;
        return { state: "open" };
      }
      if (route.endsWith("/reviews") && method === "POST") throw new Error("cannot start review");
      if (method === "DELETE" && route.startsWith("/releases/")) throw new Error("cannot delete release");
      return client.request(method, route, body);
    },
  };
  const warnings = t.mock.method(console, "warn", () => {});
  const result = await runGitHubLlmBenchmark({
    ...options, configIds: ["raw_mcp"], fixtureClient,
    taskIds: ["issue-label-add", "issue-reopen", "pull-submit-review", "repo-file-update", "release-create-draft"],
  });
  const allocations = (await readJson(setup)).allocations as DisposableAllocation[];
  assert.deepEqual(allocations.map((a) => a.status), ["error", "error", "error", "ready", "ready"]);
  assert.deepEqual(result.taskResults.map((r) => r.outcome), ["error", "error", "error", "completed", "completed"]);
  for (const [i, failure] of result.taskResults.slice(0, 3).entries()) {
    assert.equal(failure.firstCallSuccess, null);
    assert.equal(failure.tokensToCompletion, null);
    assert.equal(failure.turnsToCompletion, null);
    assert.equal(failure.inducedError?.injected, false);
    assert.ok(failure.notes?.includes(allocations[i].error!));
    assert.equal((await readJson(failure.rawDataPaths!.logs![0])).outcome, "error");
    for (const [dir, ext] of [["prompts", "txt"], ["transcripts", "jsonl"]]) {
      await assert.rejects(stat(path.join(options.artifactRoot, "raw-mcp", dir, `${allocations[i].fixtureId}.${ext}`)), { code: "ENOENT" });
    }
  }
  const report = await readJson(path.join(options.artifactRoot, "llm-metrics.json"));
  assert.equal(report.aggregates[0].firstCallSuccess.measuredCount, 2);
  const cleanup = await readJson(teardown);
  assert.equal(cleanup.errors, 1);
  assert.equal(warnings.mock.callCount(), 1);
  assert.deepEqual(cleanup.results.map((r: { status: string }) => r.status), ["ok", "ok", "ok", "ok", "error"]);
  assert.ok(calls.includes(`DELETE /labels/${allocations[0].variables.FIXTURE_LABEL}`));
  const issue = allocations[1].variables.FIXTURE_ISSUE_NUMBER;
  assert.equal(calls.filter((c) => c === `PATCH /issues/${issue}`).length, 2);
  assert.ok(calls.includes(`PATCH /pulls/${allocations[2].variables.FIXTURE_PULL_NUMBER}`));
  assert.ok(calls.includes(`DELETE /git/refs/heads/${allocations[2].variables.FIXTURE_BASE_BRANCH}`));
  assert.match(cleanup.results[4].resources[0].error, /cannot delete release/);
  assert.equal(cleanup.results[4].resources[1].status, "deleted");
});

test("duplicate GitHub IDs and dirty branch targets fail closed and are never cleaned twice", async (t) => {
  const { options, teardown } = await workspace(t);
  const client = new DryRunGitHubFixtureClient();
  const writes: string[] = [];
  const fixtureClient: GitHubFixtureClient = {
    async request(method, route, body) {
      if (route === "/issues") return { number: 123, state: "open" };
      if (route.startsWith("/git/ref/heads/")) return { ref: "already-here" };
      if (method !== "GET") writes.push(`${method} ${route}`);
      return client.request(method, route, body);
    },
  };
  const input = await runGitHubLlmBenchmark({ ...options, fixtureClient, taskIds: ["issue-close", "branch-create"] });
  assert.deepEqual(input.taskResults.map((r) => r.outcome), ["completed", "error", "error", "error"]);
  assert.match(input.taskResults[2].notes!, /Duplicate/);
  assert.deepEqual(writes, ["PATCH /issues/123"]);
  assert.equal((await readJson(teardown)).errors, 0);
});

test("cleanup finds model-created issues and PRs by exact title and ignores pre-existing or unrelated matches", async (t) => {
  const { options, setup, teardown } = await workspace(t);
  const client = new DryRunGitHubFixtureClient();
  const archived: string[] = [];
  let branch = "";
  const fixtureClient: GitHubFixtureClient = {
    async request(method, route, body) {
      if (route.startsWith("/issues?state=all")) return [{ number: 10 }];
      if (route.startsWith("/issues?state=open")) {
        const [issue, pull, createBranch] = (await readJson(setup)).allocations;
        branch = createBranch.variables.FIXTURE_BRANCH;
        return [
          { number: 10, title: issue.variables.FIXTURE_ISSUE_TITLE },
          { number: 11, title: issue.variables.FIXTURE_ISSUE_TITLE },
          { number: 12, title: "unrelated" },
          { number: 13, title: pull.variables.FIXTURE_PULL_TITLE, pull_request: {} },
          { number: 14, title: issue.variables.FIXTURE_ISSUE_TITLE },
        ];
      }
      if (branch && route === `/git/ref/heads/${branch}`) return { ref: branch };
      if (method === "PATCH") archived.push(route);
      return client.request(method, route, body);
    },
  };
  await runGitHubLlmBenchmark({
    ...options, configIds: ["raw_mcp"], fixtureClient, taskIds: ["issue-create-basic", "pull-create", "branch-create"],
  });
  assert.deepEqual(archived, ["/issues/11", "/issues/14", "/pulls/13"]);
  const results = (await readJson(teardown)).results;
  assert.deepEqual(results[0].resources.map((r: { number: number }) => r.number), [11, 14]);
  assert.equal(results[2].resources[0].status, "deleted");
});

test("cleanup still runs when report output fails", async (t) => {
  const { options, teardown } = await workspace(t);
  await assert.rejects(runGitHubLlmBenchmark({
    ...options, configIds: ["raw_mcp"], taskIds: ["pull-submit-review"], outputPath: options.artifactRoot,
  }), { code: "EISDIR" });
  const cleanup = await readJson(teardown);
  assert.equal(cleanup.errors, 0);
  assert.deepEqual(cleanup.results[0].resources.map((r: { status: string }) => r.status), ["deleted", "archived", "deleted", "deleted"]);
});

test("unsupported isolation policies and duplicate external mutation targets cannot run", async (t) => {
  const { options } = await workspace(t);
  const invalidManifest = path.join(options.artifactRoot, "unsafe.json");
  await writeFile(invalidManifest, JSON.stringify({ ...manifest, fixtureIsolation: { policy: "shared" } }));
  await assert.rejects(runGitHubLlmBenchmark({ ...options, manifestPath: invalidManifest }), /Unsupported fixture isolation/);
  const fixtureInputPath = path.join(options.artifactRoot, "external.json");
  await writeFile(fixtureInputPath, JSON.stringify({
    allocations: LLM_METRIC_CONFIG_IDS.map((configId) => ({
      taskId: "issue-close", runIndex: 0, configId, variables: { FIXTURE_ISSUE_NUMBER: 123 },
    })),
  }));
  await assert.rejects(runGitHubLlmBenchmark({ ...options, taskIds: ["issue-close"], fixtureInputPath }), /Duplicate fixture target/);
});

async function runExternalFileTask(t: TestContext, taskId: string, runs: Record<string, string | number>[]) {
  const { options } = await workspace(t);
  const fixtureInputPath = path.join(options.artifactRoot, "external.json");
  const allocations = runs.map((variables, runIndex) => ({ taskId, configId: "raw_mcp", runIndex, variables }));
  await writeFile(fixtureInputPath, JSON.stringify({ allocations }));
  await runGitHubLlmBenchmark({
    ...options, fixtureInputPath, taskIds: [taskId], configIds: ["raw_mcp"], runsPerConfiguration: runs.length,
  });
  return loadLlmMetricsInput(options.outputPath);
}

for (const [taskId, pathKey] of [["repo-file-update", "FIXTURE_FILE_PATH"], ["repo-file-delete", "FIXTURE_DELETE_FILE_PATH"]]) {
  test(`external ${taskId} runs can reuse README.md on different branches with a shared base`, async (t) => {
    const runs = ["fixture-run-0", "fixture-run-1"].map((branch) => ({
      FIXTURE_BRANCH: branch, FIXTURE_BASE_BRANCH: "main", [pathKey]: "README.md",
    }));
    const input = await runExternalFileTask(t, taskId, runs);
    assert.deepEqual(input.taskResults.map((result) => result.outcome), ["completed", "completed"]);
  });
}

test("external file updates reject the same path on the same branch", async (t) => {
  const target = { FIXTURE_BRANCH: "fixture-run-0", FIXTURE_FILE_PATH: "README.md" };
  await assert.rejects(runExternalFileTask(t, "repo-file-update", [target, target]), /Duplicate fixture target/);
});

test("external changed files use the base branch when the head is absent", async (t) => {
  const input = await runExternalFileTask(t, "pull-add-review-comment", [
    { FIXTURE_PULL_NUMBER: 1, FIXTURE_BASE_BRANCH: "base-0", FIXTURE_CHANGED_FILE: "README.md" },
    { FIXTURE_PULL_NUMBER: 2, FIXTURE_BASE_BRANCH: "base-1", FIXTURE_CHANGED_FILE: "README.md" },
  ]);
  assert.deepEqual(input.taskResults.map((result) => result.outcome), ["completed", "completed"]);
});

test("external changed files reject duplicate paths on the same normalized base", async (t) => {
  await assert.rejects(runExternalFileTask(t, "pull-add-review-comment", [
    { FIXTURE_PULL_NUMBER: 1, FIXTURE_BASE_BRANCH: "main", FIXTURE_CHANGED_FILE: "README.md" },
    { FIXTURE_PULL_NUMBER: 2, FIXTURE_BASE_BRANCH: " Main ", FIXTURE_CHANGED_FILE: "readme.md" },
  ]), /Duplicate fixture target FIXTURE_CHANGED_FILE/);
});
