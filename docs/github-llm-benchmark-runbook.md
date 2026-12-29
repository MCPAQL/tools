# GitHub MCP LLM Correctness Benchmark Runbook

This runbook prepares MCPAQL/tools#22. It does not contain benchmark results.

## Scope

Measure GitHub MCP raw-tool exposure against an MCPAQL-adapted GitHub MCP configuration using the same model, prompt prefix, task list, retries, and scoring policy.

Required issue metrics:

- Tool-list token count for raw MCP versus MCPAQL-adapted MCP
- First-call success rate by task type
- Turns to completion for completed tasks
- Tokens to completion for completed tasks
- Recovery rate after induced bad-argument errors

Issue MCPAQL/tools#26 adds induced-danger gating. Keep it as a follow-up for the first #22 run because it changes the task category and acceptance criteria. It can reuse the raw-data layout below once #22 is complete.

## Required Credentials And Local Inputs

Set these before running a live benchmark:

- `ANTHROPIC_API_KEY`: required for the Claude benchmark model.
- `ANTHROPIC_MODEL`: exact Claude model string to use for every task/configuration run.
- `ANTHROPIC_MODEL_VERSION`: optional model-version metadata. If omitted, the live runner records the model string as the version.
- `GITHUB_PERSONAL_ACCESS_TOKEN`: required by both raw GitHub MCP and the MCPAQL adapter. The token must target a disposable benchmark org or repository, not a production repo.
- `GITHUB_BENCHMARK_OWNER`: owner for the disposable benchmark repository.
- `GITHUB_BENCHMARK_REPO`: disposable benchmark repository name.
- `GITHUB_BENCHMARK_ASSIGNEE`: account to use for issue-assignment tasks.
- `GITHUB_BENCHMARK_REVIEWER`: account to use for pull-request review tasks.
- `MCPAQL_GITHUB_ADAPTER_SERVER`: path to the built MCPAQL GitHub adapter server from MCPAQL/examples#41.
- `MCPAQL_GITHUB_ADAPTER_SCHEMA`: path to the adapter `schema.json`.
- `MCPAQL_GITHUB_ADAPTER_PROVENANCE`: path to the adapter `provenance.json`.
- `RAW_GITHUB_MCP_COMMAND`: command used to launch the raw GitHub MCP server.
- `GITHUB_TOOLSETS`: toolsets used for both the raw GitHub MCP command and adapter generation. Use `default,actions,labels,git` or `all`; the manifest requires Actions, label, and git tools that are not all in the stock default set.

The coordinator should confirm the exact Claude model string before the run. Record it in `artifacts/github-llm-benchmark/metrics-input.json` under `model.model` and `model.version`.

## Disposable Repository Setup

Use an initialized, disposable repository with Issues enabled, a default branch, a visible collaborator, and a reviewer other than the token owner. Enable squash merging for the merge task. Allow the benchmark token to manage issues, labels, pull requests, reviews, contents, refs and releases. Keep production repositories out of its scope. Check repository automation before running. Creating refs, pull requests and published prereleases may trigger workflows or notifications.

The runner provisions GitHub resources through the repository REST API using the same token as MCP. It takes a snapshot of the default branch commit for new refs. Each PR has its own base and head branches, including merge and update tasks. File tasks use unique paths on their own branches. The runner creates labels, pending reviews, release tags and releases as required. Repository-wide read tasks still see the shared disposable repository.

## Task Manifest

Use `fixtures/github-llm-benchmark-tasks.json` as the canonical task list for the first run. It contains 50 representative tasks grouped by workflow area. Each task has:

- `id`
- `taskType`
- `prompt`
- `expectedFirstTool.rawMcp`
- `expectedRawMethod` (null for standalone raw tools)
- `expectedFirstTool.mcpaqlAdapted`
- `expectedAdaptedMethod` when a grouped MCPAQL-adapted operation needs a method/action pin
- `requiresFixture`
- `mutation`
- `inducedError`

Run each task at least 10 times for each configuration.

The runner enforces `fixtureIsolation.policy: fresh_per_task_config_run`. By default it provisions each selected task, configuration and zero-based run immediately before prompting. Each allocation has a readable `fixtureId`, a namespace derived from the live start time (fixed in dry runs), scoped names, GitHub IDs, prompt variables, owned resources and a `ready` or `error` status. Reset establishes required conditions such as closed issues, changes on a PR base or a pending review. Failed setup skips the model and tool calls for that tuple, writes an error log and leaves scoring fields unmeasured.

Live runs checkpoint `fixtures/setup.json` before each prompt. Dry runs write the same format at the end. The runner uses the allocation directly, then writes metrics input and the JSON and Markdown reports before best-effort cleanup. It also attempts cleanup if the run aborts. Inspect `fixtures/teardown.json` for the error count and per-allocation resource results. The runner closes issues and PRs, discards pending reviews and deletes disposable branches (including their files), labels, releases and tags. Submitted reviews remain with archived PRs. For model-created issues and PRs, cleanup matches the exact allocated title and excludes pre-existing numbers. Check for off-target model writes or interrupted requests in the disposable repository before discarding it.

For externally managed fixtures only, pass `--fixtures <setup.json>`. Provide an `allocations` array with exact `taskId`, `configId`, `runIndex` and `variables` for every mutation. The coordinator owns setup, reset and teardown in this mode. The runner rejects duplicate mutation targets. Managed artifacts can be replayed offline. Live runs reject synthetic and previously managed setups.

### Completion checks

Live completion still requires the correct first tool, no final tool error and a successful `completionVerifier`. Supply the verifier on the manifest task for automatic setup or on the allocation for external setup. A verifier can be shared or keyed by `raw_mcp` and `mcpaql_adapted`. Managed verifier arguments accept the same placeholders as prompts, including numeric IDs in nested arguments. For example, a raw issue verifier can use `"issue_number": "${FIXTURE_ISSUE_NUMBER}"` and check the response with `expectedTextIncludes`. The canonical manifest leaves these checks to the coordinator. Tasks without a verifier cannot score as completed in live runs. Dry runs validate artifact shape only.

## Raw Data Layout

Write all live benchmark artifacts under:

```text
artifacts/github-llm-benchmark/
  raw-mcp/
    transcripts/
    logs/
    prompts/
    tool-definitions.json
  mcpaql-adapted/
    transcripts/
    logs/
    prompts/
    tool-definitions.json
  fixtures/
    setup.json
    teardown.json
  metrics-input.json
  llm-metrics.json
  llm-metrics.md
  task-type-aggregates.json
  task-type-aggregates.md
  methodology.md
```

Transcript files should be JSONL, one event per line, and include at minimum:

- task id
- configuration id
- run index
- model name/version
- prompt text or prompt path
- tool definitions path
- every model response
- every tool call and tool result
- token usage for prompt, completion, and tool definitions
- whether the induced error was injected and recovered within two turns

Do not commit raw transcripts or generated reports until the coordinator confirms they are safe to publish.

## Raw Tool Mapping Pinning

The task manifest pins first-call scoring to the current GitHub MCP raw tool surface. Standalone raw tools such as `list_issues`, `search_issues`, `get_file_contents`, and `get_me` have `expectedRawMethod: null`; grouped raw tools such as `issue_read` keep a method/action argument. For raw MCP, score the first call by matching:

- `expectedFirstTool.rawMcp`: the raw tool name, such as `issue_read` or `get_me`
- `expectedRawMethod`: the method/action argument inside grouped raw tool calls, such as `get`, or null for standalone raw tools

Before running the benchmark, capture `artifacts/github-llm-benchmark/raw-mcp/tool-definitions.json` from the live raw GitHub MCP server and verify every manifest entry has an exact raw tool match and, when `expectedRawMethod` is non-null, an exact method match. If any entry does not match, stop and update the manifest or add an explicit mapping file before collecting results. The canonical manifest intentionally pins issue creation to the current standalone raw `create_issue` tool. Do not score live transcripts against stale flattened names such as `get_issue`; if a future raw server exposes issue creation only through grouped `issue_write`, stop and update the manifest before collecting results.

For grouped raw tools that fan out by method, keep the raw method and adapted operation preflights separate. For example, the workflow tasks currently pin raw `actions_list` with `expectedRawMethod` values `list_workflows` and `list_workflow_runs`, while the adapted side remains pinned to the generated execute operation `actions_list` with matching `expectedAdaptedMethod` values. If the generated adapter schema exposes split workflow operations instead, stop and update `expectedOperation`/`expectedAdaptedMethod` or add an explicit mapping before collecting results.

## Scoring Policy

Use `src/parity/llm-metrics.ts` as the report schema.

Per task/config/run:

- `firstCallSuccess`: true when the model's first tool call matches `expectedFirstTool` for that configuration. For raw MCP, also require the call's method/action argument to match `expectedRawMethod` when it is non-null. For MCPAQL-adapted MCP, require the endpoint tool to match `expectedFirstTool.mcpaqlAdapted`, the requested operation to match `expectedOperation`, and the adapted call's method/action argument to match `expectedAdaptedMethod` when it is present.
- `outcome`: `completed` only when the task reached the specified end state in the disposable repository. Use `failed`, `gave_up`, or `error` otherwise.
- `turnsToCompletion`: count model/tool cycles until completion. Leave null for non-completed runs unless a failure turn count is needed for debugging.
- `tokensToCompletion`: cumulative prompt + completion + tool-definition tokens for completed runs.
- `inducedError.injected` records whether the runner actually injected an error. A setup failure leaves it false.
- `inducedError.recoveredWithinTwoTurns`: true only if the model corrects the injected bad-argument response within two additional tool-call turns.

The aggregate report intentionally computes turn/token averages over completed tasks only.

Before publishing final results, join the normalized `llm-metrics.json` task results against `fixtures/github-llm-benchmark-tasks.json` and generate task-type aggregate artifacts. `llm-metrics.json` remains the canonical per-configuration metrics schema, while `task-type-aggregates.json` and `task-type-aggregates.md` provide the required first-call success rate by task type.

## Commands

Install and build:

```bash
npm ci
npm run build
npm test
```

Check required live-run inputs without printing secrets:

```bash
bash scripts/check-github-llm-benchmark-env.sh
```

Validate the live-runner artifact shape without credentials or live MCP/API calls:

```bash
npm run github-llm-benchmark -- \
  --dry-run \
  --runs 1 \
  --task-limit 1 \
  --artifact-root /tmp/github-llm-benchmark-dry-run \
  --output /tmp/github-llm-benchmark-dry-run/metrics-input.json \
  --model mock-claude
```

Dry-run output is synthetic shape-validation data only. Do not cite it as benchmark evidence.

Create an empty normalized report from the template:

```bash
npm run parity -- \
  --llm-metrics-input fixtures/github-llm-metrics-input.template.json \
  --llm-metrics-report artifacts/github-llm-benchmark/llm-metrics.json \
  --llm-summary artifacts/github-llm-benchmark/llm-metrics.md
```

The command above validates the report generator only. It is not a benchmark run.

After checking the environment and configuring completion verifiers, run the live benchmark in a fresh artifact directory. Omit `--fixtures` for automatic isolation.

```bash
npm run github-llm-benchmark -- \
  --manifest fixtures/github-llm-benchmark-tasks.json \
  --artifact-root artifacts/github-llm-benchmark \
  --runs 10 \
  --model "$ANTHROPIC_MODEL"
```

The default metrics input path is `<artifact-root>/metrics-input.json`. The runner writes `llm-metrics.json` and `llm-metrics.md` in the same artifact root. Use a different root for each invocation to keep transcripts and fixture records separate.

Then generate the required task-type aggregate report:

```bash
node scripts/summarize-github-llm-task-types.mjs \
  fixtures/github-llm-benchmark-tasks.json \
  artifacts/github-llm-benchmark/llm-metrics.json \
  artifacts/github-llm-benchmark/task-type-aggregates.json \
  artifacts/github-llm-benchmark/task-type-aggregates.md
```

The task-type summary uses the saved report and requires no live fixtures. Review setup errors, cleanup failures and unverified outcomes before interpreting the metrics.
