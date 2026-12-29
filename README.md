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
