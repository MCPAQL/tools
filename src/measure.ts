import type { RawTool } from "./interrogate.js";
import type { CatalogFootprint } from "./types.js";

export type CatalogFormat = "tools_list" | "tool_array" | "catalog";

// Vendor catalogs mix tool definitions with vendor fields; only these reach the wire.
const WIRE_FIELDS = new Set(["name", "title", "description", "inputSchema", "outputSchema", "annotations", "icons", "execution", "_meta"]);

function compactLength(value: unknown): number {
  return value === undefined ? 0 : JSON.stringify(value).length;
}

export function measureCatalogFootprint(tools: RawTool[], format: CatalogFormat = "tools_list"): CatalogFootprint {
  const footprint: CatalogFootprint = {
    tool_count: tools.length,
    total_chars: 0,
    description_chars: 0,
    input_schema_chars: 0,
    output_schema_chars: 0,
  };
  for (const tool of tools) {
    // A tools/list entry is sent whole; a vendor catalog entry only through its wire fields.
    const wire = format === "catalog"
      ? Object.fromEntries(Object.entries(tool).filter(([key, value]) => value != null && WIRE_FIELDS.has(key)))
      : tool;
    footprint.total_chars += compactLength(wire);
    footprint.description_chars += compactLength(tool.description);
    footprint.input_schema_chars += compactLength(tool.inputSchema ?? undefined);
    footprint.output_schema_chars += compactLength(tool.outputSchema ?? undefined);
  }
  return footprint;
}
