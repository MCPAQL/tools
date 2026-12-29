import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const mode = process.argv[2];
const server = new Server({ name: "conformance-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
const operations = [
  { name: "introspect", endpoint: "READ", description: "Available on every tool" },
  { name: "lookup", endpoint: "READ", description: "Look up a record by ID" },
  { name: "list_records", endpoint: "READ", description: "List all records" },
];

// A runner that checks just the first page would see a read-only adapter.
server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
  const more = mode !== "single" && !params?.cursor;
  const names = params?.cursor
    ? ["mcp_aql_create", "mcp_aql_update", "mcp_aql_delete", "mcp_aql_execute"]
    : ["mcp_aql_read", "mcp_aql_other", "unrelated"];
  return {
    tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
    nextCursor: more ? "writes" : undefined,
  };
});

function respond(payload) {
  return { isError: !payload.success, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: args } }) => {
  const { operation, params } = args;
  if (operation === "introspect" && params.query === "operations") {
    if (!params.name) return respond({ success: true, data: { operations } });
    const info = operations.find((op) => op.name === params.name);
    const parameters = info.name === "lookup" ? [{ name: "id", type: "string", required: true }] : [];
    return respond({ success: true, data: { operation: { ...info, mcpTool: "mcp_aql_read", parameters } } });
  }
  if (operation !== "list_records" || Object.keys(params).length) {
    return respond({ success: false, error: { code: "VALIDATION_INVALID_REQUEST" } });
  }
  if (name === "mcp_aql_read" || (mode === "executes" && ["mcp_aql_create", "mcp_aql_delete"].includes(name))) {
    return respond({ success: true, data: { records: ["private fixture value"] } });
  }
  const code = mode === "wrong-code" && name === "mcp_aql_update"
    ? "VALIDATION_WRONG_ENDPOINT"
    : "VALIDATION_ENDPOINT_MISMATCH";
  return respond({ success: false, error: { code, message: "Use mcp_aql_read" } });
});

await server.connect(new StdioServerTransport());
