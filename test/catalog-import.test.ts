import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { importToolCatalog, measureCatalogFootprint, parseToolCatalog } from "../src/catalog-import.js";
import { assembleBundle, loadConfig, type RawTool } from "../src/interrogate.js";
import { parseArgs } from "../src/shared.js";
import type { InterrogationConfig } from "../src/types.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Shaped like a zod-generated catalog: properties are $refs into $defs, and entries carry vendor fields.
const tools: Array<RawTool & Record<string, unknown>> = [
  {
    name: "inspect_binary",
    title: "Inspect binary",
    description: "Inspect one binary",
    inputSchema: {
      type: "object",
      $defs: { path: { type: "string", description: "Absolute path", minLength: 1 } },
      properties: { path: { $ref: "#/$defs/path", description: "Absolute path to the binary" } },
      required: ["path"],
    },
    outputSchema: { type: "object", properties: { evidence_id: { type: "string" } } },
    annotations: { readOnlyHint: true },
    kind: "artifact-provider",
    effects: { executesForeignCode: false, accessesNetwork: false },
  },
  {
    name: "run_scenario",
    description: "Run the target",
    inputSchema: { type: "object", properties: { args: { type: "array", items: { type: "string" } } } },
    annotations: { destructiveHint: true },
    effects: { executesForeignCode: true },
  },
];

const stdioConfig: InterrogationConfig = {
  name: "example-local",
  server_url: "stdio://example-local",
  transport: {
    type: "stdio",
    command: "npx",
    args: ["-y", "example-mcp@1.2.3", "mcp"],
    env_passthrough: ["EXAMPLE_HOME"],
    env: { EXAMPLE_SECRET: "${env:EXAMPLE_SECRET_SOURCE}", EXAMPLE_PASSWORD: "literal-value" },
  },
};

const leakyConfig: InterrogationConfig = {
  name: "leaky",
  server_url: "stdio://leaky",
  transport: {
    type: "stdio",
    command: "server --token ghp_abc123 --verbose",
    args: ["--api-key", "sk-live-123", "--token=abc123", "--mode", "fast", "postgres-sk-not-a-key", "github_pat_11ABC"],
    env: {
      OPENAI_API_KEY: "sk-live-123",
      DATABASE_URL: "postgres://u:pw@h/db",
      AWS_ACCESS_KEY_ID: "AKIAABCDEFGHIJKLMNOP",
      FROM_ENV: "${env:SOURCE}",
    },
  },
};

test("parseToolCatalog accepts tools/list results, bare arrays and vendor catalogs", () => {
  assert.equal(parseToolCatalog({ tools }).format, "tools_list");
  assert.equal(parseToolCatalog(tools).format, "tool_array");
  assert.equal(parseToolCatalog({ catalog: tools }).format, "catalog");
  assert.throws(() => parseToolCatalog({ nope: [] }), /Catalog must be/);
  assert.throws(() => parseToolCatalog([{ description: "no name" }]), /entry 0 has no tool name/);
  assert.throws(() => parseToolCatalog([tools[0], tools[0]]), /more than once/);
});

test("measureCatalogFootprint sizes whole tools/list entries and only wire fields of vendor catalogs", () => {
  const wire = (tool: Record<string, unknown>) =>
    JSON.stringify(Object.fromEntries(["name", "title", "description", "inputSchema", "outputSchema", "annotations", "icons", "execution", "_meta"]
      .filter((key) => tool[key] !== undefined).map((key) => [key, tool[key]])));
  assert.equal(
    measureCatalogFootprint(tools, "tools_list").total_chars,
    JSON.stringify(tools[0]).length + JSON.stringify(tools[1]).length,
  );
  const withMeta = [{ ...tools[0], _meta: { "example/x": "y".repeat(100) } }] as unknown as RawTool[];
  assert.equal(measureCatalogFootprint(withMeta, "catalog").total_chars, wire(withMeta[0] as unknown as Record<string, unknown>).length);
  assert.equal(measureCatalogFootprint([{ name: "q", description: 'a\n"b"' }] as RawTool[]).description_chars, JSON.stringify('a\n"b"').length);

  const footprint = measureCatalogFootprint(tools, "catalog");
  assert.deepEqual(footprint, {
    tool_count: 2,
    total_chars: wire(tools[0]).length + wire(tools[1]).length,
    description_chars: JSON.stringify("Inspect one binary").length + JSON.stringify("Run the target").length,
    input_schema_chars: JSON.stringify(tools[0].inputSchema).length + JSON.stringify(tools[1].inputSchema).length,
    output_schema_chars: JSON.stringify(tools[0].outputSchema).length,
  });
});

test("importToolCatalog builds a bundle offline with resolved refs and preserved vendor fields", () => {
  const catalogText = JSON.stringify({ catalog: tools });
  const bundle = importToolCatalog({ config: stdioConfig, catalogText, catalogPath: "catalog.json", capturedAt: "2026-10-17T00:00:00.000Z" });

  assert.equal(bundle.source.transport, "stdio");
  assert.equal(bundle.normalized_bundle.operations.length, 2);
  const [param] = bundle.normalized_bundle.operations[0].params;
  assert.equal(param.type, "string");
  assert.equal(param.description, "Absolute path to the binary");
  assert.equal(param.required, true);

  assert.deepEqual((bundle.raw_capture.tools[1] as { effects: unknown }).effects, { executesForeignCode: true });
  const source = bundle.raw_capture.catalog_source as { format: string; sha256: string };
  assert.equal(source.format, "catalog");
  assert.match(source.sha256, /^[0-9a-f]{64}$/);
  assert.equal((bundle.raw_capture.footprint as { tool_count: number }).tool_count, 2);
});

test("stdio launch config survives redaction except literal secret values", () => {
  const bundle = importToolCatalog({ config: stdioConfig, catalogText: JSON.stringify(tools) });
  const transport = bundle.source.capture_config_redacted.transport as Record<string, unknown>;
  assert.equal(transport.command, "npx");
  assert.deepEqual(transport.args, ["-y", "example-mcp@1.2.3", "mcp"]);
  assert.deepEqual(transport.env, { EXAMPLE_SECRET: "${env:EXAMPLE_SECRET_SOURCE}", EXAMPLE_PASSWORD: "<redacted>" });
});

test("stdio env values, secret flag values and credential-shaped args are redacted", () => {
  const transport = importToolCatalog({ config: leakyConfig, catalogText: JSON.stringify(tools) })
    .source.capture_config_redacted.transport as Record<string, unknown>;
  assert.equal(transport.command, "server --token <redacted> --verbose");
  assert.deepEqual(transport.args, ["--api-key", "<redacted>", "--token=<redacted>", "--mode", "fast", "postgres-sk-not-a-key", "<redacted>"]);
  assert.deepEqual(transport.env, {
    OPENAI_API_KEY: "<redacted>",
    DATABASE_URL: "<redacted>",
    AWS_ACCESS_KEY_ID: "<redacted>",
    FROM_ENV: "${env:SOURCE}",
  });
  const serialized = JSON.stringify(importToolCatalog({ config: leakyConfig, catalogText: "[]" }));
  for (const secret of ["sk-live-123", "abc123", "pw@h", "AKIAABCDEFGHIJKLMNOP", "github_pat_11ABC", "ghp_abc123"]) {
    assert.ok(!serialized.includes(secret), `bundle leaks ${secret}`);
  }
});

test("stdio redaction covers extra transport keys, compound secret flags and URL userinfo", () => {
  const config = {
    name: "leaky2",
    server_url: "stdio://leaky2",
    transport: {
      type: "stdio",
      command: "API_KEY=abc123 node server.js --password hunter2 --verbose",
      args: [
        "--github-token", "abc123", "--api-token", "t2", "--client-secret", "s3", "--personal-access-token", "p4",
        "--github-token=abc5", "--access-key", "a7", "postgresql://admin:hunter8@db/prod", "--url=https://user:pw9@h/x",
        "--no-auth", "--port", "3000", "AIzaSyA1234567890abcdefghij", "glpat-abcdefghij", "SK-learn",
      ],
      auth_token: "literal-tok",
      password: "pw1",
      headers: { Authorization: "Bearer zzz" },
      env: ["FOO=hunter3"],
    },
  } as unknown as InterrogationConfig;
  const transport = importToolCatalog({ config, catalogText: "[]" }).source.capture_config_redacted.transport as Record<string, unknown>;
  assert.equal(transport.command, "API_KEY=<redacted> node server.js --password <redacted> --verbose");
  assert.deepEqual(transport.args, [
    "--github-token", "<redacted>", "--api-token", "<redacted>", "--client-secret", "<redacted>", "--personal-access-token", "<redacted>",
    "--github-token=<redacted>", "--access-key", "<redacted>", "postgresql://<redacted>@db/prod", "--url=https://<redacted>@h/x",
    "--no-auth", "--port", "3000", "<redacted>", "<redacted>", "SK-learn",
  ]);
  assert.equal(transport.auth_token, "<redacted>");
  assert.equal(transport.password, "<redacted>");
  assert.deepEqual(transport.headers, { Authorization: "<redacted>" });
  assert.equal(transport.env, "<redacted>");
  const serialized = JSON.stringify(transport);
  for (const secret of ["abc123", "t2\"", "s3\"", "p4\"", "abc5", "a7\"", "hunter", "pw9", "literal-tok", "pw1", "zzz", "AIzaSy", "glpat-"]) {
    assert.ok(!serialized.includes(secret), `transport leaks ${secret}`);
  }
});

test("catalog import records partial pages, strips a BOM and keeps only the file basename", () => {
  const bundle = importToolCatalog({
    config: stdioConfig,
    catalogText: `\uFEFF${JSON.stringify({ tools, nextCursor: "page-2" })}`,
    catalogPath: "/home/someone/captures/tools.json",
  });
  const source = bundle.raw_capture.catalog_source as Record<string, unknown>;
  assert.equal(source.file, "tools.json");
  assert.equal(source.next_cursor, "page-2");
  assert.ok(bundle.normalized_bundle.warnings.some((warning) => warning.code === "CATALOG_PARTIAL"));
  assert.ok(!JSON.stringify(bundle).includes("/home/someone"));
});

test("a non-object input property schema fails with a clear error", () => {
  const bad = [{ name: "bad", inputSchema: { type: "object", properties: { x: null } } }];
  assert.throws(() => importToolCatalog({ config: stdioConfig, catalogText: JSON.stringify(bad) }), /non-object schema for input property 'x'/);
});

test("$ref resolution ignores inherited names and survives cycles", () => {
  const refTools = [{
    name: "refs",
    inputSchema: {
      type: "object",
      $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } },
      definitions: { n: { type: "integer", minimum: 1 } },
      properties: {
        cyclic: { $ref: "#/$defs/a" },
        inherited: { $ref: "#/$defs/__proto__" },
        legacy: { $ref: "#/definitions/n" },
      },
    },
  }];
  const params = importToolCatalog({ config: stdioConfig, catalogText: JSON.stringify(refTools) }).normalized_bundle.operations[0].params;
  const byName = Object.fromEntries(params.map((param) => [param.name, param]));
  assert.equal(byName.cyclic.type, "object");
  assert.equal(byName.inherited.type, "object");
  assert.equal(byName.legacy.type, "integer");
  assert.equal(byName.legacy.minimum, 1);
});

test("offline import retains the shared bundle's normalization and launch warnings", () => {
  const imported = importToolCatalog({ config: stdioConfig, catalogText: JSON.stringify({ tools }) });
  const assembled = assembleBundle({ config: stdioConfig, tools });
  assert.deepEqual(imported.normalized_bundle, assembled.normalized_bundle);
  assert.equal(imported.normalized_bundle.warnings.filter((w) => w.code === "LAUNCH_CONFIG_REDACTED").length, 1);
});

test("parseArgs rejects missing values and preserves an explicitly empty optional string", () => {
  assert.throws(() => parseArgs(["--out"]), /Missing value for --out/);
  assert.throws(() => parseArgs(["--config", "--out", "dir"]), /Missing value for --config/);
  assert.deepEqual(parseArgs(["--server-name", "", "--server-version", "1"]), { "server-name": "", "server-version": "1" });
});

test("mcpaql-import-catalog fails before writing when --out has no value", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-missing-out-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "config.json"), JSON.stringify(stdioConfig));
  await writeFile(path.join(dir, "catalog.json"), "[]");
  await assert.rejects(execFileAsync(process.execPath, [
    "--import", import.meta.resolve("tsx"), path.join(repoRoot, "src/catalog-cli.ts"),
    "--config", "config.json", "--catalog", "catalog.json", "--out",
  ], { cwd: dir }), /Missing value for --out/);
  assert.deepEqual((await readdir(dir)).sort(), ["catalog.json", "config.json"]);
});

test("loadConfig accepts stdio without a URL and validates stdio launch fields and HTTP URLs", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  const load = async (transport: unknown, server_url?: unknown) => {
    await writeFile(file, JSON.stringify({ name: "local service", transport, server_url }));
    return loadConfig(file);
  };
  const stdio = { type: "stdio", command: "node", args: ["server.js", ""], env: { MODE: "test" } };
  const config = await load(stdio);
  assert.equal(importToolCatalog({ config, catalogText: "[]" }).source.server_url, "stdio://local%20service");
  assert.equal((await load(stdio, "stdio://explicit")).server_url, "stdio://explicit");
  for (const args of ["--verbose", {}, ["ok", 1], [null], null]) {
    await assert.rejects(load({ ...stdio, args }), /'args' must be an array of strings/);
  }
  for (const env of ["A=B", ["A=B"], null, { MODE: 1 }, { MODE: null }, { MODE: {} }]) {
    await assert.rejects(load({ ...stdio, env }), /'env' must be a plain object of strings/);
  }
  await assert.rejects(load({ ...stdio, cwd: 42 }), /'cwd'/);
  await assert.rejects(load({ ...stdio, command: " " }), /'command'/);
  for (const url of [undefined, " ", null, 1]) {
    await assert.rejects(load({ type: "streamable_http" }, url), /'server_url'/);
  }
});

test("mcpaql-import-catalog CLI writes the bundle and reports the footprint", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-import-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "config.json"), JSON.stringify(stdioConfig));
  await writeFile(path.join(dir, "catalog.json"), JSON.stringify({ catalog: tools }));

  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", "src/catalog-cli.ts", "--config", path.join(dir, "config.json"), "--catalog", path.join(dir, "catalog.json"),
      "--out", path.join(dir, "out"), "--server-name", "example", "--server-version", "1.2.3"],
    { cwd: repoRoot },
  );
  const summary = JSON.parse(stdout);
  assert.equal(summary.tool_count, 2);
  assert.equal(summary.footprint.tool_count, 2);

  const bundle = JSON.parse(await readFile(path.join(dir, "out/discovery-bundle.json"), "utf8"));
  assert.deepEqual(bundle.source.server, { name: "example", version: "1.2.3" });
  const raw = JSON.parse(await readFile(path.join(dir, "out/raw-tools-list.json"), "utf8"));
  assert.equal(raw.length, 2);
});

test("catalog wrappers preserve server metadata, overrides, raw definitions and partial-page provenance", () => {
  const serverInfo = { name: "local", version: "2.0.0", title: "Local server" };
  for (const catalog of [
    { server: serverInfo, tools },
    { jsonrpc: "2.0", id: 1, result: { tools, serverInfo } },
    { serverInfo, catalog: { tools } },
    { catalog: { server: serverInfo, tools } },
    { server: serverInfo, catalog: tools },
  ]) {
    const bundle = importToolCatalog({
      config: stdioConfig, catalogText: JSON.stringify(catalog), server: { version: "3" },
    });
    assert.deepEqual(bundle.source.server, { ...serverInfo, version: "3" });
    assert.deepEqual(bundle.raw_capture.tools, tools);
  }
  const partial = importToolCatalog({
    config: stdioConfig, catalogText: JSON.stringify({ result: { tools, nextCursor: "page2" } }),
  });
  assert.ok(partial.normalized_bundle.warnings.some((warning) => warning.code === "CATALOG_PARTIAL"));
});

test("offline import rejects malformed JSON, ambiguous wrappers, invalid metadata and malformed tools", () => {
  const load = (catalogText: string | Uint8Array) => importToolCatalog({ config: stdioConfig, catalogText });
  assert.throws(() => load('{"tools": ['), /not valid JSON/);
  assert.throws(() => load(Buffer.from([0xff])), /not valid JSON/);
  for (const value of [
    null, "tools", { result: [] }, { result: { tools: null } }, { catalog: { tools: {} } }, { tools: "[]" },
    { tools: false, catalog: [] }, { result: { tools: [] }, tools: [] }, { result: { tools }, error: {} },
    { jsonrpc: "1.0", result: { tools } }, { catalog: { tools, result: { tools: [] } } },
    { tools, serverInfo: [] }, { tools, server: { version: 1 } }, { tools, nextCursor: {} },
    [null], ["x"], [{ name: " " }], [{ name: "x", description: 4 }], [{ name: "x", annotations: [] }],
    [{ name: "x", inputSchema: [] }], [{ name: "x", inputSchema: { type: "object", required: "x" } }],
    [{ name: "x", outputSchema: { type: "number" } }],
  ]) {
    assert.throws(() => load(JSON.stringify(value)), /catalog/i);
  }
});

test("catalog parsing rejects inherited fields and unsafe keys at any depth", () => {
  assert.throws(() => parseToolCatalog(Object.create({ tools })), /Catalog must be/);
  assert.throws(() => parseToolCatalog([Object.create({ name: "inherited" })]), /no tool name/);
  for (const key of ["__proto__", "prototype", "constructor"]) {
    const catalogText = JSON.stringify({ result: { tools: [{ name: "x", _meta: { [key]: { polluted: true } } }] } });
    assert.throws(() => importToolCatalog({ config: stdioConfig, catalogText }), /Unsafe catalog key/);
  }
  assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
});

test("measure counts compact JSON UTF-16 units, escaped descriptions and missing fields exactly", () => {
  const entries = [{
    name: "t",
    description: 'A😄\n"',
    inputSchema: { type: "object" },
    outputSchema: { type: "object", properties: { x: { type: "string" } } },
  }, { name: "a" }];
  assert.deepEqual(measureCatalogFootprint(entries), {
    tool_count: 2, total_chars: 150, description_chars: 9, input_schema_chars: 17, output_schema_chars: 54,
  });
  assert.deepEqual(measureCatalogFootprint([]), {
    tool_count: 0, total_chars: 0, description_chars: 0, input_schema_chars: 0, output_schema_chars: 0,
  });
});

test("import and measure read a wrapped dump without launching the configured server or resolving secrets", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-offline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const catalog = path.join(dir, "dump.json");
  const file = path.join(dir, "config.json");
  const marker = path.join(dir, "started");
  await writeFile(file, JSON.stringify({
    name: "offline",
    transport: {
      type: "stdio", command: process.execPath,
      args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker],
      env: { KEY: "${env:UNSET_OFFLINE_KEY}" },
    },
  }));
  await writeFile(catalog, JSON.stringify({ serverInfo: { name: "dump", version: "1" }, result: { tools } }));
  const run = (cli: string, ...args: string[]) => execFileAsync(process.execPath,
    ["--import", "tsx", cli, "--catalog", catalog, ...args], { cwd: repoRoot });
  const imported = await run("src/catalog-cli.ts", "--config", file, "--out", dir, "--server-version", "2");
  const measured = await run("src/measure-cli.ts");
  const bundle = JSON.parse(await readFile(path.join(dir, "discovery-bundle.json"), "utf8"));
  assert.deepEqual(bundle.source.server, { name: "dump", version: "2" });
  assert.deepEqual(JSON.parse(measured.stdout), measureCatalogFootprint(tools));
  assert.deepEqual(JSON.parse(imported.stdout).footprint, JSON.parse(measured.stdout));
  assert.ok(!(await readdir(dir)).includes("started"));
});
