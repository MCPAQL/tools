import assert from "node:assert/strict";
import test from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { importToolCatalog } from "../src/catalog-import.js";
import { interrogateServer } from "../src/interrogate.js";
import type { InterrogationConfig } from "../src/types.js";

test("interrogateServer captures a paginated streamable HTTP server and preserves header references", async (t) => {
  const identity = { name: "fixture", version: "1.2.3", title: "Discovery fixture" };
  const tools = [
    {
      name: "get_limit",
      inputSchema: {
        type: "object",
        $defs: { Limit: { type: "integer", minimum: 5 } },
        properties: { count: { $ref: "#/$defs/Limit", minimum: 1 } },
      },
    },
    {
      name: "list_devices",
      inputSchema: { type: "object", properties: {} },
      _meta: { "example.org/effects": { mutatesDevice: true } },
    },
  ];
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
  const imported = importToolCatalog({ config, catalogText: JSON.stringify({ tools }) });
  assert.deepEqual(live.normalized_bundle, imported.normalized_bundle);
});
