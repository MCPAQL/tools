import { createHash } from "node:crypto";
import { rename } from "node:fs/promises";
import path from "node:path";
import type { GitHubFixtureClient } from "./github-llm-benchmark-github.js";
import type { LlmMetricConfigId } from "./parity/llm-metrics.js";
import { writeJsonFile } from "./shared.js";

export const FIXTURE_POLICY = "fresh_per_task_config_run";

interface FixtureTask {
  id: string;
  expectedOperation: string;
  requiresFixture?: string[];
  mutation?: boolean;
  prompt: string;
}

type Resource =
  | { kind: "issue" | "pull"; number: number }
  | { kind: "branch" | "tag" | "label"; name: string }
  | { kind: "release"; id: number }
  | { kind: "review"; pull: number; id: number }
  | { kind: "issueTarget" | "pullTarget"; title: string }
  | { kind: "branchTarget"; name: string };

export interface DisposableAllocation {
  taskId: string;
  configId: LlmMetricConfigId;
  runIndex: number;
  fixtureId: string;
  variables: Record<string, string | number>;
  resources: Resource[];
  status: "ready" | "error";
  error?: string;
}

const ISSUE_TYPES = ["issue", "assigned_issue", "labeled_issue", "open_issue", "closed_issue"];
const PULL_TYPES = ["pull_request", "pull_request_review_comment", "mergeable_pull_request", "pending_review", "changed_file"];
const KNOWN_TYPES = new Set([
  ...ISSUE_TYPES, ...PULL_TYPES, "branch", "label", "labels", "file", "deletable_file", "release", "commit",
  "assignee", "reviewer", "repository", "collaborator", "workflow", "second_file",
]);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Missing GitHub fixture response.");
  return value as Record<string, unknown>;
}

function positiveId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("Invalid GitHub fixture ID.");
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Owns only this invocation's resources. Never reconstruct cleanup authority from a setup file. */
export class GitHubBenchmarkFixtures {
  readonly setupPath: string;
  readonly teardownPath: string;
  private readonly allocations: DisposableAllocation[] = [];
  private readonly claimed = new Set<string>();
  private savedCount = 0;
  private source?: { branch: string; sha: string };
  private initialIssueNumber?: number;

  constructor(
    private readonly client: GitHubFixtureClient,
    private readonly options: {
      artifactRoot: string;
      namespace: string;
      repository: string;
      assignee: string;
      dryRun: boolean;
    },
  ) {
    this.setupPath = path.join(options.artifactRoot, "fixtures", "setup.json");
    this.teardownPath = path.join(options.artifactRoot, "fixtures", "teardown.json");
  }

  private claim(key: string): void {
    if (this.claimed.has(key)) throw new Error(`Duplicate GitHub fixture target ${key}.`);
    this.claimed.add(key);
  }

  async allocate(task: FixtureTask, configId: LlmMetricConfigId, runIndex: number): Promise<DisposableAllocation> {
    const fixtureId = `${task.id}-${configId}-${runIndex}`;
    // GitHub labels have a short length limit. Keep names bounded even for long task IDs.
    const suffix = createHash("sha256").update(JSON.stringify([this.options.namespace, fixtureId])).digest("hex").slice(0, 20);
    const allocation: DisposableAllocation = {
      taskId: task.id, configId, runIndex, fixtureId,
      variables: { RUN_ID: `${fixtureId}-${suffix}` },
      resources: [],
      status: "error",
    };
    this.allocations.push(allocation);
    try {
      this.claim(suffix);
      await this.provision(task, allocation, suffix);
      await this.reset(task, allocation);
      for (const [, key] of task.prompt.matchAll(/\$\{(FIXTURE_[A-Z0-9_]+)\}/g)) {
        if (allocation.variables[key] === undefined) throw new Error(`Missing fixture variable ${key}.`);
      }
      allocation.status = "ready";
    } catch (error) {
      allocation.error = errorMessage(error);
    }
    // A live suite can take hours. Checkpoint before the model sees each target.
    if (!this.options.dryRun) await this.writeSetup();
    return allocation;
  }

  private async snapshot(): Promise<{ branch: string; sha: string }> {
    if (!this.source) {
      const branch = record(await this.client.request("GET", "")).default_branch;
      if (typeof branch !== "string" || !branch) throw new Error("Missing default branch.");
      const sha = record(await this.client.request("GET", `/commits/${encodeURIComponent(branch)}`)).sha;
      if (typeof sha !== "string" || !sha) throw new Error("Missing base commit.");
      this.source = { branch, sha };
    }
    return this.source;
  }

  private async provision(task: FixtureTask, allocation: DisposableAllocation, suffix: string): Promise<void> {
    const { variables: v, resources } = allocation;
    const requirements = new Set(task.requiresFixture);
    for (const type of requirements) {
      if (!KNOWN_TYPES.has(type)) throw new Error(`Unknown GitHub fixture requirement ${type}.`);
    }
    const needs = (...types: string[]) => types.some((type) => requirements.has(type));
    const name = `benchmark-${suffix}`;
    if (needs("label", "labels", "labeled_issue")) {
      const labels = [name];
      if (needs("labels")) labels.push(`documentation-${suffix}`);
      for (const label of labels) {
        await this.client.request("POST", "/labels", { name: label, color: "0366d6" });
        resources.push({ kind: "label", name: label });
      }
      v.FIXTURE_LABEL = name;
      if (labels[1]) v.FIXTURE_DOCUMENTATION_LABEL = labels[1];
    }

    if (needs(...ISSUE_TYPES)) {
      const issue = record(await this.client.request("POST", "/issues", {
        title: `Disposable issue ${name}`,
        labels: needs("labeled_issue") ? [name] : [],
        assignees: needs("assigned_issue") ? [this.options.assignee] : [],
      }));
      const number = positiveId(issue.number);
      this.claim(`issue-or-pull:${number}`);
      resources.push({ kind: "issue", number });
      v.FIXTURE_ISSUE_NUMBER = number;
      if (issue.state !== "open") throw new Error("Expected an open issue.");
      if (needs("labeled_issue") && (!Array.isArray(issue.labels) || !issue.labels.some((label) => label.name === name))) {
        throw new Error("Issue was created without the required label.");
      }
      if (needs("assigned_issue") && (!Array.isArray(issue.assignees) ||
          !issue.assignees.some((user) => user.login.toLowerCase() === this.options.assignee.toLowerCase()))) {
        throw new Error("Issue was created without the required assignee.");
      }
    } else if (task.mutation && task.expectedOperation === "issue_write") {
      v.FIXTURE_ISSUE_TITLE = `Benchmark issue ${v.RUN_ID}`;
      await this.reserveTitle("issueTarget", v.FIXTURE_ISSUE_TITLE, resources);
    }

    if (needs("commit")) v.FIXTURE_COMMIT_SHA = (await this.snapshot()).sha;
    if (needs("release")) {
      v.FIXTURE_TAG = name;
      await this.createRef("tag", name, resources);
      const release = record(await this.client.request("POST", "/releases", {
        tag_name: name, name, draft: false, prerelease: true, make_latest: "false",
      }));
      const id = positiveId(release.id);
      this.claim(`release:${id}`);
      resources.push({ kind: "release", id });
      v.FIXTURE_RELEASE_ID = id;
    }

    const pull = needs(...PULL_TYPES);
    const createPull = task.expectedOperation === "create_pull_request";
    const createBranch = task.expectedOperation === "create_branch";
    const file = needs("file", "deletable_file", "second_file");
    const createFile = !file && task.expectedOperation === "create_or_update_file";
    if (createBranch && await this.client.request("GET", `/git/ref/heads/${name}`) !== null) {
      throw new Error("Branch target already exists.");
    }
    // Even a successful squash merge must never change the shared default branch.
    if (pull || createPull || createBranch) {
      v.FIXTURE_BASE_BRANCH = `${name}-base`;
      await this.createRef("branch", v.FIXTURE_BASE_BRANCH, resources);
    } else if (task.prompt.includes("${FIXTURE_BASE_BRANCH}")) {
      v.FIXTURE_BASE_BRANCH = (await this.snapshot()).branch;
    }
    if (createBranch) {
      v.FIXTURE_BRANCH = name;
      resources.push({ kind: "branchTarget", name });
    } else if (pull || createPull || file || createFile || needs("branch")) {
      await this.provisionFile(allocation, name, `benchmark/${suffix}.md`, createFile);
      if (needs("deletable_file")) v.FIXTURE_DELETE_FILE_PATH = v.FIXTURE_FILE_PATH;
      if (needs("second_file")) {
        v.FIXTURE_SECOND_FILE_PATH = `benchmark/${suffix}-second.md`;
        await this.seedFile(name, v.FIXTURE_SECOND_FILE_PATH);
      }
      if (task.prompt.includes("${FIXTURE_README_PATH}")) v.FIXTURE_README_PATH = v.FIXTURE_FILE_PATH;
    }
    if (createPull) {
      v.FIXTURE_PULL_TITLE = `Benchmark PR ${v.RUN_ID}`;
      await this.reserveTitle("pullTarget", v.FIXTURE_PULL_TITLE, resources);
    } else if (pull) {
      v.FIXTURE_CHANGED_FILE = v.FIXTURE_FILE_PATH;
      const pr = record(await this.client.request("POST", "/pulls", {
        title: `Disposable PR ${name}`, head: name, base: v.FIXTURE_BASE_BRANCH,
      }));
      const number = positiveId(pr.number);
      this.claim(`issue-or-pull:${number}`);
      resources.push({ kind: "pull", number });
      v.FIXTURE_PULL_NUMBER = number;
      if (pr.state !== "open") throw new Error("Expected an open pull request.");
      if (needs("mergeable_pull_request")) {
        if (pr.mergeable === false) throw new Error("Pull request is not mergeable.");
        v.FIXTURE_MERGEABLE_PULL_NUMBER = number;
      }
    }
    if (task.mutation && resources.length === 0) throw new Error("No disposable mutation target allocated.");
  }

  private async createRef(kind: "branch" | "tag", name: string, resources: Resource[]): Promise<void> {
    const { sha } = await this.snapshot();
    await this.client.request("POST", "/git/refs", { ref: `refs/${kind === "tag" ? "tags" : "heads"}/${name}`, sha });
    resources.push({ kind, name });
  }

  private async provisionFile(allocation: DisposableAllocation, branch: string, file: string, expectAbsent: boolean): Promise<void> {
    await this.createRef("branch", branch, allocation.resources);
    allocation.variables.FIXTURE_BRANCH = branch;
    allocation.variables.FIXTURE_FILE_PATH = file;
    if (!expectAbsent) {
      await this.seedFile(branch, file);
    } else if (await this.client.request("GET", `/contents/${file}?ref=${branch}`) !== null) {
      throw new Error("File target already exists.");
    }
  }

  private async seedFile(branch: string, file: string): Promise<void> {
    await this.client.request("PUT", `/contents/${file}`, {
      branch, message: "Seed disposable benchmark file", content: Buffer.from("Benchmark fixture\n").toString("base64"),
    });
  }

  /** Establish non-default starting states on fresh resources before exposing them to the model. */
  private async reset(task: FixtureTask, { variables: v, resources }: DisposableAllocation): Promise<void> {
    const needs = new Set(task.requiresFixture);
    if (needs.has("closed_issue")) {
      const issue = record(await this.client.request("PATCH", `/issues/${v.FIXTURE_ISSUE_NUMBER}`, { state: "closed" }));
      if (issue.state !== "closed") throw new Error("Issue reset did not close the issue.");
      v.FIXTURE_CLOSED_ISSUE_NUMBER = v.FIXTURE_ISSUE_NUMBER;
    }
    if (task.expectedOperation === "update_pull_request_branch") {
      if (!v.FIXTURE_PULL_NUMBER || !resources.some((r) => r.kind === "branch" && r.name === v.FIXTURE_BASE_BRANCH)) {
        throw new Error("Cannot seed changes without a disposable pull request base.");
      }
      await this.seedFile(String(v.FIXTURE_BASE_BRANCH), `${v.FIXTURE_CHANGED_FILE}.base`);
    }
    if (needs.has("pending_review") || needs.has("pull_request_review_comment")) {
      const pull = positiveId(v.FIXTURE_PULL_NUMBER);
      const pending = needs.has("pending_review");
      const review = record(await this.client.request("POST", `/pulls/${pull}/reviews`, {
        ...(pending ? {} : { event: "COMMENT" }),
        body: "Disposable benchmark review",
        comments: [{ path: v.FIXTURE_CHANGED_FILE, line: 1, side: "RIGHT", body: "Benchmark comment" }],
      }));
      const id = positiveId(review.id);
      this.claim(`review:${id}`);
      resources.push({ kind: "review", pull, id });
      v.FIXTURE_REVIEW_ID = id;
      if (review.state !== (pending ? "PENDING" : "COMMENTED")) throw new Error("Unexpected review state after reset.");
    }
  }

  private async reserveTitle(kind: "issueTarget" | "pullTarget", title: string, resources: Resource[]): Promise<void> {
    // Issue and PR numbers share one increasing sequence. Never archive pre-existing matches.
    if (this.initialIssueNumber === undefined) {
      const latest = await this.client.request("GET", "/issues?state=all&sort=created&direction=desc&per_page=1");
      if (!Array.isArray(latest)) throw new Error("Cannot establish the initial GitHub issue number.");
      this.initialIssueNumber = latest.length ? positiveId(record(latest[0]).number) : 0;
    }
    resources.push({ kind, title });
  }

  private metadata() {
    const { namespace, repository, dryRun } = this.options;
    return { policy: FIXTURE_POLICY, namespace, repository, dryRun, managed: true };
  }

  async writeSetup(): Promise<void> {
    if (this.savedCount === this.allocations.length) return;
    const temporary = `${this.setupPath}.tmp`;
    await writeJsonFile(temporary, { ...this.metadata(), allocations: this.allocations });
    await rename(temporary, this.setupPath);
    this.savedCount = this.allocations.length;
  }

  private async findCreatedTargets(initialIssueNumber: number): Promise<Map<string, number[]>> {
    const matches = new Map<string, number[]>();
    for (let page = 1; ; page++) {
      const items = await this.client.request("GET", `/issues?state=open&per_page=100&page=${page}`);
      if (!Array.isArray(items)) throw new Error("Cannot list model-created GitHub targets.");
      for (const item of items) {
        const issue = record(item);
        const number = positiveId(issue.number);
        if (number <= initialIssueNumber) continue;
        const key = `${issue.pull_request ? "pullTarget" : "issueTarget"}:${issue.title}`;
        const numbers = matches.get(key) ?? [];
        numbers.push(number);
        matches.set(key, numbers);
      }
      if (items.length < 100) return matches;
    }
  }

  private async clean(resource: Exclude<Resource, { title: string }>): Promise<string> {
    const request = this.client.request.bind(this.client);
    switch (resource.kind) {
      case "issue":
        await request("PATCH", `/issues/${resource.number}`, { state: "closed" });
        return "archived";
      case "pull": {
        const route = `/pulls/${resource.number}`;
        if (record(await request("GET", route)).state !== "closed") await request("PATCH", route, { state: "closed" });
        return "archived";
      }
      case "review": {
        const route = `/pulls/${resource.pull}/reviews/${resource.id}`;
        const review = await request("GET", route);
        if (review === null) return "absent";
        if (record(review).state !== "PENDING") return "archived";
        await request("DELETE", route);
        break;
      }
      case "branchTarget":
      case "branch":
        if (await request("GET", `/git/ref/heads/${resource.name}`) === null) return "absent";
        await request("DELETE", `/git/refs/heads/${resource.name}`);
        break;
      case "label":
        await request("DELETE", `/labels/${resource.name}`);
        break;
      case "release":
        await request("DELETE", `/releases/${resource.id}`);
        break;
      case "tag":
        await request("DELETE", `/git/refs/tags/${resource.name}`);
        break;
    }
    return "deleted";
  }

  async teardown(): Promise<void> {
    if (!this.allocations.length) return;
    let targets: Map<string, number[]> | Error = new Map();
    if (this.initialIssueNumber !== undefined) {
      try {
        targets = await this.findCreatedTargets(this.initialIssueNumber);
      } catch (error) {
        targets = new Error(errorMessage(error));
      }
    }
    const results = [];
    for (const { taskId, configId, runIndex, fixtureId, resources } of this.allocations) {
      const cleanup = [];
      // Reviews precede pulls, pulls precede branches, releases precede tags.
      for (const resource of [...resources].reverse()) {
        // Retries can produce more than one issue. Attempt and log each archive separately.
        if ("title" in resource) {
          if (targets instanceof Error) {
            cleanup.push({ ...resource, status: "error", error: targets.message });
            continue;
          }
          const numbers = targets.get(`${resource.kind}:${resource.title}`) ?? [];
          if (!numbers.length) cleanup.push({ ...resource, status: "absent" });
          for (const number of numbers) {
            try {
              const collection = resource.kind === "issueTarget" ? "issues" : "pulls";
              await this.client.request("PATCH", `/${collection}/${number}`, { state: "closed" });
              cleanup.push({ ...resource, number, status: "archived" });
            } catch (error) {
              cleanup.push({ ...resource, number, status: "error", error: errorMessage(error) });
            }
          }
          continue;
        }
        try {
          cleanup.push({ ...resource, status: await this.clean(resource) });
        } catch (error) {
          cleanup.push({ ...resource, status: "error", error: errorMessage(error) });
        }
      }
      const status = cleanup.some((entry) => entry.status === "error") ? "error" : "ok";
      results.push({ taskId, configId, runIndex, fixtureId, status, resources: cleanup });
    }
    const errors = results.filter((result) => result.status === "error").length;
    await writeJsonFile(this.teardownPath, { ...this.metadata(), errors, results });
    if (errors) console.warn(`[github-llm-benchmark] Cleanup failed for ${errors} fixture(s). See ${this.teardownPath}.`);
  }
}
