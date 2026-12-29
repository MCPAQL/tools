import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { importToolCatalog } from "../src/catalog-import.js";
import { interrogateServer } from "../src/interrogate.js";
import type { DiscoveryBundle, InterrogationConfig } from "../src/types.js";

// The generator needs the true transport, launch settings and capture provenance.
// Everything else, including server identity, raw tools, footprint and all warnings,
// must match across captures.
function canonical(bundle: DiscoveryBundle) {
  const {
    transport: _transport, captured_at: _time, server_url: _url, capture_config_redacted: _config, ...source
  } = bundle.source;
  const {
    list_tools_page_count: _count, list_tools_pages: _pages, catalog_source: _file, ...raw_capture
  } = bundle.raw_capture;
  return { ...bundle, source, raw_capture };
}

test("HTTP, stdio and a static tools/list dump produce identical canonical discovery bundles", async (t) => {
  const catalogText = await readFile(new URL("./fixtures/discovery-tools.json", import.meta.url));
  const { serverInfo: identity, tools } = JSON.parse(catalogText.toString("utf8"));
  const server = new Server(identity, { capabilities: { tools: {} } });
  const cursors: Array<string | undefined> = [];
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
    cursors.push(params?.cursor);
    return params?.cursor === undefined
      ? { tools: [tools[0]], nextCursor: "page2" }
      : { tools: [tools[1]] };
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "fixture-session" });
  await server.connect(transport);
  t.after(() => server.close());

  const config: InterrogationConfig = {
    name: "live",
    server_url: "https://fixture.invalid/mcp",
    transport: { type: "streamable_http" },
    classification: { effects_field: "_meta.example.org/effects" },
    headers: { Authorization: "${env:MCPAQL_FIXTURE_AUTH}" },
  };
  const originalEnv = process.env;
  process.env = { ...originalEnv, MCPAQL_FIXTURE_AUTH: "Bearer fixture-credential" };
  t.after(() => { process.env = originalEnv; });

  // Route HTTP in process. Both SDK transports handle the actual handshake, session and SSE bodies.
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", (url: URL, init: RequestInit) => {
    const request = new Request(url, init);
    requests.push(request);
    return transport.handleRequest(request);
  });

  const live = await interrogateServer(config);
  assert.deepEqual(cursors, [undefined, "page2"]);
  assert.ok(requests.every((request) => request.url === config.server_url
    && request.headers.get("Authorization") === "Bearer fixture-credential"));
  assert.equal(requests.at(-1)?.headers.get("mcp-session-id"), "fixture-session");
  assert.deepEqual(live.source.server, identity);
  assert.deepEqual(live.source.capture_config_redacted.headers, config.headers);
  assert.ok(!JSON.stringify(live).includes("fixture-credential"));
  assert.equal(live.raw_capture.list_tools_page_count, 2);
  assert.deepEqual(live.raw_capture.list_tools_pages, [
    { cursor: null, next_cursor: "page2", tool_count: 1 },
    { cursor: "page2", next_cursor: null, tool_count: 1 },
  ]);
  assert.deepEqual(live.raw_capture.tools, tools);
  assert.equal(live.normalized_bundle.operations[0].params[0].minimum, 5);
  assert.equal(live.normalized_bundle.operations[1].endpoint, "EXECUTE");

  const stdioConfig: InterrogationConfig = {
    name: config.name,
    classification: config.classification,
    transport: {
      type: "stdio",
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/discovery-stdio.mjs", import.meta.url))],
    },
  };
  const stdio = await interrogateServer(stdioConfig);
  assert.equal(stdio.source.transport, "stdio");
  assert.deepEqual(stdio.raw_capture, live.raw_capture);
  const imported = importToolCatalog({ config: stdioConfig, catalogText });
  assert.deepEqual(canonical(stdio), canonical(live));
  assert.deepEqual(canonical(imported), canonical(live));
  assert.equal(JSON.stringify(canonical(imported)), JSON.stringify(canonical(live)));
  assert.equal(JSON.stringify(canonical(stdio)), JSON.stringify(canonical(live)));
  assert.deepEqual(live.raw_capture.footprint, {
    tool_count: 2, total_chars: 425, description_chars: 27, input_schema_chars: 159, output_schema_chars: 80,
  });
});
