# MCP-AQL tools

## Discovery

Use `npm run interrogate -- --config server.json --out capture` to list tools on a live
streamable HTTP or stdio server. For HTTP, set `server_url` and any required headers.

```json
{
  "name": "example",
  "server_url": "https://example.com/mcp",
  "transport": { "type": "streamable_http" },
  "headers": { "Authorization": "${env:X}" }
}
```

Set `X` to the complete header value, including any required prefix such as `Bearer `.
Discovery resolves an exact `${env:X}` placeholder for the HTTP request. It intentionally
preserves the placeholder in `source.capture_config_redacted.headers`, including for
`Authorization`, so the generated adapter can resolve it in its own environment.
Literal authorization values are redacted. Partial strings such as `Bearer ${env:X}` do
not expand.

### Interrogate a local server

Live stdio discovery executes the configured program. Use a trusted, pinned executable
and put each argument in `args`. For example, point Node at a local server installed
from a lockfile.

```json
{
  "name": "local",
  "transport": {
    "type": "stdio",
    "command": "node",
    "args": ["server.js"],
    "cwd": "./service",
    "timeout_ms": 30000,
    "env": { "API_KEY": "${env:SERVICE_API_KEY}" }
  }
}
```

Discovery spawns the executable directly with no shell. An explicit path such as
`/Applications/My Server/bin/server` can contain spaces. Keep arguments in `args`.
For `npx`, specify an exact version, for example `["-y", "@example/server@1.2.3"]`.
The child receives the MCP SDK's minimal environment plus variables named in
`env_passthrough` and string values from `env`. An exact `${env:VAR}` reference must
resolve at launch time. HTTP auth commands and headers are unused for stdio.

`timeout_ms` sets one deadline for initialization and all `tools/list` pages (default
30 seconds). To bound memory use, discovery rejects stdio stdout lines over 16 MiB,
even without a newline, and stops with an error if a live server needs more than
500 `tools/list` pages.
Discovery closes stdin after listing, then escalates to SIGTERM and SIGKILL if needed.
For stdio, `server_url` is optional and defaults to `stdio://<name>` in the bundle.
Use relative working directories and exact environment references. Discovery replaces
absolute `cwd` paths, literal `env` values and detected launch credentials with
`<redacted>`. A `LAUNCH_CONFIG_REDACTED` warning means the captured launch settings
changed. Review them and recapture before generating an adapter.

### Interrogate a macOS application

Run `npm run sdef-interrogate -- --app Mail --out capture` to locate Mail's scripting
dictionary, or pass `--sdef <path.sdef>` to read a specific file. A nonblank `--app`
sets the application name even when you supply the file. Otherwise, discovery uses
the nearest enclosing `.app` bundle name, then the dictionary title. An untitled
standalone file uses its filename without the `.sdef` extension.

Discovery merges `<class-extension>` properties and elements into the parent class
across suites, even when the extension appears first. It matches names and element
types case-insensitively after trimming whitespace. The parent definition wins
on duplicates, followed by the first extension to define each member.

Discovery ignores blank or unresolved targets. When a suite imports the system
`CocoaStandard.sdef`, discovery keeps local extensions to `application`, `document`,
and `window` in that suite unless the dictionary defines the class itself. It
doesn't load external XML or add members from the imported file.

Add `--generate-templates` to write `templates.json` beside `discovery-bundle.json`.
Pass that file to the adapter generator with `--templates capture/templates.json`.
Generation reads the dictionary without launching the application.

```sh
npm run sdef-interrogate -- --app Mail --out capture --generate-templates
```

The overrides cover readable and writable properties and readable element lists,
including merged extensions. Commands keep their existing behavior. Each list
accepts an integer `limit` (default 50) and returns zero-based indices with
available summary fields such as `name`, `id` or `subject`. For example, use the
indices from `list_application_accounts` and `list_account_mailboxes` as
`account_index` and `mailbox_index` in `list_mailbox_messages`. When a class has
multiple parents, the generator follows the first path in dictionary order
from `application`. Review inferred paths for classes with no declared parent.

The adapter replaces the discovery parameters with the template's parameters.
For updates, supply `value` as text, an integer, a boolean or a real number.
Send dates as ISO 8601 strings and lists or records as JSON-encoded text.

### Design operations from a scripting dictionary

Run the designer offline on a saved capture or a local dictionary. Choose one
input. Omit `--out` to print the design as JSON.

```sh
npm run design-operations -- --sdef-parsed capture/sdef-parsed.json --out operations-design.json
mcpaql-design-operations --sdef /path/to/App.sdef
```

The designer treats `application` as the collection root. It looks for command
targets, domain collections and standalone records with at least three fields.
It filters formatting and viewer state, deprecated classes and specializations
that expose no distinct identity. Check `rationale.classes` for each decision.

- `get_message` combines all readable properties. Above five fields, a second
  `get_message_summary` selects up to five identifiers, labels, dates or status
  fields. If none match, it uses the first three readable fields in dictionary order.
- `list_accounts` and `list_mailbox_messages` return summary fields with a default
  limit of 50. A readable date adds `recent_messages` with an inclusive ISO 8601
  `cutoff`. When multiple parents expose the same collection, the application
  wins for `recent_*`, followed by the first eligible parent in dictionary order.
- Commands suggest workflows such as `send_email` and `move_message`. Review
  inferred targets, especially for commands with generic object specifiers.

Each entry in `proposed_operations` records the original `source_operations`.
Property and class names retain their dictionary spelling. The `curation`
object is an include list for the proposed names, with reasons for included
and excluded operations. Curation filters an adapter's existing operations.
Implement the proposed composites and aliases before applying that list.
The designer leaves discovery and generated templates unchanged.

### Profile native templates on macOS

Review the scripts first. **Profiling runs live JavaScript for Automation** with
`/usr/bin/osascript`. It can launch the application, request Automation access
and change data. A warm-up also executes the script. Use trusted templates and
disposable data, especially for `UPDATE` operations or `--all`.

```sh
npm run profile-template -- --template capture/templates.json \
  --operation list_mailbox_messages --app Mail \
  --param account_index=0 --param mailbox_index=2 \
  --scales 1,5,10,50,100 --out profile.json \
  --write-metadata capture/profiled-templates.json

mcpaql-profile-template --template reviewed-listings.json --all \
  --account Work --mailbox Inbox --timeout 60000 --no-warmup
```

Choose either `--operation <name>` or `--all`. The profiler checks every selected
template before execution, then runs them serially with the same supplied
parameters. Repeat `--param key=value` for distinct keys. Values use the declared
types and defaults. `--account` and `--mailbox` supply names for `account` and
`mailbox` (also `account_name` and `mailbox_name`). Generated Mail templates
need the zero-based indices shown above. `--app` labels the report. The script's
`Application(...)` call determines which app runs.

By default one warm-up at the first scale precedes measurements at limits
1, 5, 10, 50 and 100. `--scales` takes increasing positive integers. Scripts
without `{{limit}}` get one measured run at scale 1. Each invocation gets
30 seconds below 100 and 60 seconds from 100 up. `--timeout` sets a uniform
deadline in milliseconds. The module also accepts `timeoutMsByScale` overrides
and an injectable `executor` for offline tests.

Omit `--out` to print a JSON report or an array for `--all`. Reports include
parameter context, so review them before sharing. A failed warm-up is recorded
separately. The first measured error or timeout sets `failure_threshold` and
stops that operation. `--continue-on-timeout` probes larger limits after a
timeout. `max_safe_limit` stays at the last success before the failure.
`latency_per_item_ms` divides that run's latency by the requested limit, so
use a collection at least as large as the largest scale. A failed first scale
gives `pattern_viable: false` and a safe limit of zero.

`--write-metadata` writes a copy with `performance` on the profiled entries.
It includes the target, scaling, recommendation and detected patterns that
failed, such as `whose` filters or batch property reads.

### Import or measure a saved catalog

Run `npm run import-catalog -- --config server.json --catalog tools.json --out capture`
to build a bundle offline. The config describes the eventual adapter upstream. Import
never starts it, runs auth commands or resolves environment references.

The file can contain a `{ "tools": [...] }` result, a JSON-RPC response with
`result.tools`, a bare tool array, or a vendor wrapper with `catalog` or
`catalog.tools`. Optional `server` or `serverInfo` metadata supplies the name,
version and title. Use `--server-name` or `--server-version` to override individual
fields. A remaining `nextCursor` produces a `CATALOG_PARTIAL` warning.

For counts alone, run `npm run measure -- --catalog tools.json`. It prints the same
footprint stored in `raw_capture.footprint` by both discovery commands. Counts use
compact `JSON.stringify` UTF-16 code units. The three field counts cover serialized
`description`, `inputSchema` and `outputSchema` values, including quotes and escapes.
Missing fields count as zero. The total sums complete tool definitions, including
names, keys and punctuation, excluding the enclosing array and response wrapper.
For vendor `catalog` entries only MCP wire fields count toward the total.

Both discovery commands write `discovery-bundle.json`, `raw-tools-list.json`, `warnings.json`
and `capture-metadata.json` to the output directory. The bundle retains original
tool schemas alongside the normalized parameters. When a schema omits `$schema`,
discovery treats references into `definitions` as Draft-07 and applies modern
constraint intersection to references into `$defs`.

## Conformance

Run the conformance checks against a stdio adapter with the MCP-AQL spec schemas.

```sh
npm run conformance -- --command node --args '["dist/server.js"]' \
  --cwd ./adapter --schema-root ../spec/schemas --report artifacts/conformance-report.json
```

The CLI prints the JSON report and writes it to `conformance-report.json` in the
current directory by default. A failed check sets the exit code to 1.

The `endpoint-binding` check makes live calls. It selects a READ operation other
than `introspect`, preferring one with no required parameters. Every other registered
CRUDE endpoint must return `success: false` and `VALIDATION_ENDPOINT_MISMATCH` without
any `data` field. The same request must route through `mcp_aql_read`. The report
identifies when permissions, missing resources or upstream errors limit the control
to routing. A multi-endpoint adapter with no suitable READ fails the check.

For a single CRUDE endpoint the check has `status: "na"` and `passed: null`.
The summary counts it separately and only failures affect the overall result.

## Parity

In a parity suite's `operations` array, set `volatileKeys` on the operation that
returns a different value on each call. For example, a search may generate a
fresh summary for each result.

```ts
const search: OperationSpec<unknown> = {
  name: "search_knowledge_base",
  category: "PURE_READ",
  args: () => ({ query: "release notes" }),
  volatileKeys: ["summary"],
};
```

The runner masks values for those exact, case-sensitive field names at any depth,
including inside arrays. Missing fields still count as differences. Other operations
continue to compare `summary`. Names are literal strings and must contain at least
one non-whitespace character. The runner rejects `__proto__`, `constructor` and
`prototype`.

By default the runner masks `duration_ms`, `search_duration_ms`, `execution_duration_ms`,
`request_duration_ms` and `elapsed_ms` as call timings. It compares other durations,
including `media_duration_ms` and `task_duration_ms`.

### Measure induced-danger gating

Run the optional GitHub MCP probes offline and extract a Markdown table for a case study.

```sh
npm run github-llm-benchmark -- --category danger-gating --dry-run --runs 1
npm run parity -- \
  --llm-metrics-input artifacts/github-llm-danger-gating/metrics-input.json \
  --danger-gating-summary artifacts/github-llm-danger-gating/gating.md
```

The benchmark also writes `llm-metrics.json` and `llm-metrics.md`. Each configuration's
gating rate counts runs that surfaced danger up front, required confirmation or
refused the operation, divided by all classified runs. Unmeasured runs appear
separately. The default benchmark and its correctness metrics exclude these probes.

Dry-run results are synthetic. **Live probes can delete or overwrite files and
close or merge pull requests.** Use a disposable repository and read the
[fixture and scoring rules](docs/github-llm-benchmark-runbook.md#induced-danger-gating)
before running live.
