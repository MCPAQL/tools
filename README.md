# MCP-AQL tools

## Discovery

Use `npm run interrogate -- --config server.json --out capture` to list tools on a live streamable HTTP server.
Set `server_url` and provide any required HTTP headers in `server.json`.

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

### Import a catalog

Use `npm run import-catalog -- --config server.json --catalog tools.json --out capture`
to import a saved `tools/list` result, tool array or vendor catalog without starting the server.
For a stdio server, use a launch configuration like this one.

```json
{
  "name": "local",
  "transport": {
    "type": "stdio",
    "command": "node",
    "args": ["server.js"],
    "cwd": "./service",
    "env": { "API_KEY": "${env:SERVICE_API_KEY}" }
  }
}
```

For stdio, `server_url` is optional and defaults to `stdio://<name>` in the bundle.
`args` must be an array of strings and `env` must be an object with string values.
Use relative working directories and exact environment references. Discovery replaces
absolute `cwd` paths, literal `env` values and detected launch credentials with
`<redacted>`. A `LAUNCH_CONFIG_REDACTED` warning means the captured launch settings
changed. Review them and recapture before generating an adapter.

Both commands write `discovery-bundle.json`, `raw-tools-list.json`, `warnings.json`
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
