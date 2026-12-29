import { createHash } from "node:crypto";
import path from "node:path";
import { ToolSchema } from "@modelcontextprotocol/sdk/types.js";

import { assembleBundle, type RawTool } from "./interrogate.js";
import type { CatalogFormat } from "./measure.js";
import type { DiscoveryBundle, InterrogationConfig } from "./types.js";

export { measureCatalogFootprint, type CatalogFormat } from "./measure.js";
export type { CatalogFootprint } from "./types.js";

type ServerInfo = DiscoveryBundle["source"]["server"];
interface ToolCatalog {
  format: CatalogFormat;
  tools: RawTool[];
  server?: ServerInfo;
  nextCursor?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function serverInfo(value: unknown): ServerInfo {
  if (!isRecord(value)) throw new Error("Catalog server metadata must be an object.");
  const server: ServerInfo = {};
  for (const key of ["name", "version", "title"] as const) {
    if (!Object.hasOwn(value, key)) continue;
    const field = value[key];
    if (typeof field !== "string" || !field.trim()) throw new Error(`Invalid catalog server ${key}.`);
    server[key] = field;
  }
  return server;
}

// Some existing vendor exports omit inputSchema. Validate all advertised MCP
// fields, but keep the original entry, including vendor effects and schema keys.
const catalogEntry = ToolSchema.partial({ inputSchema: true });

export function parseToolCatalog(value: unknown): ToolCatalog {
  let format: CatalogFormat = "tool_array";
  let entries = value;
  let server: ServerInfo | undefined;
  let nextCursor: string | undefined;
  if (!Array.isArray(value)) {
    const invalid = "Catalog must be an array, { tools }, { result: { tools } }, { catalog: [...] } or { catalog: { tools } }.";
    if (!isRecord(value) || Object.hasOwn(value, "error")
      || (Object.hasOwn(value, "jsonrpc") && value.jsonrpc !== "2.0")) throw new Error(invalid);
    const keys = ["tools", "result", "catalog"].filter((key) => Object.hasOwn(value, key));
    if (keys.length !== 1) throw new Error(invalid);
    const [key] = keys;
    format = key === "catalog" ? "catalog" : "tools_list";
    entries = value[key];
    const wrappers = [value];
    if (key === "result" || (key === "catalog" && !Array.isArray(entries))) {
      const payload = entries;
      if (!isRecord(payload) || !Object.hasOwn(payload, "tools")
        || ["error", "catalog", "result"].some((field) => Object.hasOwn(payload, field))) {
        throw new Error(invalid);
      }
      wrappers.push(payload);
      entries = payload.tools;
    }
    for (const wrapper of wrappers) {
      for (const field of ["server", "serverInfo"]) {
        if (Object.hasOwn(wrapper, field)) server = { ...server, ...serverInfo(wrapper[field]) };
      }
      if (Object.hasOwn(wrapper, "nextCursor")) {
        if (typeof wrapper.nextCursor !== "string") throw new Error("Catalog nextCursor must be a string.");
        nextCursor = wrapper.nextCursor;
      }
    }
  }
  if (!Array.isArray(entries)) throw new Error("Catalog tools must be an array.");

  const seen = new Set<string>();
  for (const [index, tool] of entries.entries()) {
    if (!isRecord(tool) || !Object.hasOwn(tool, "name") || typeof tool.name !== "string" || !tool.name.trim()) {
      throw new Error(`Catalog entry ${index} has no tool name.`);
    }
    if (seen.has(tool.name)) throw new Error(`Catalog lists tool '${tool.name}' more than once.`);
    seen.add(tool.name);
    const validation = catalogEntry.safeParse(tool);
    if (!validation.success) {
      const { path } = validation.error.issues[0];
      if (path[0] === "inputSchema" && path[1] === "properties" && path.length === 3) {
        throw new Error(`Tool '${tool.name}' has a non-object schema for input property '${String(path[2])}'.`);
      }
      throw new Error(`Invalid catalog entry ${index} at ${path.join(".")}.`);
    }
  }
  return { format, tools: entries, ...(server && { server }), ...(nextCursor && { nextCursor }) };
}

export function parseCatalogText(contents: string | Uint8Array): ToolCatalog {
  let parsed: unknown;
  try {
    const text = typeof contents === "string" ? contents : new TextDecoder("utf-8", { fatal: true }).decode(contents);
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""), (key, value) => {
      if (key === "__proto__" || key === "prototype" || key === "constructor") {
        throw new Error(`Unsafe catalog key '${key}'.`);
      }
      return value;
    });
  } catch (error) {
    throw new Error(`Catalog is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return parseToolCatalog(parsed);
}

/**
 * Build a discovery bundle from a static tool catalog without contacting or executing
 * the upstream. Normalization is shared with live interrogation.
 */
export function importToolCatalog(options: {
  config: InterrogationConfig;
  /** Raw catalog file contents; hashed as given, then decoded as UTF-8. */
  catalogText: string | Uint8Array;
  catalogPath?: string;
  server?: DiscoveryBundle["source"]["server"];
  capturedAt?: string;
}): DiscoveryBundle {
  const { format, tools, nextCursor, server } = parseCatalogText(options.catalogText);
  const bundle = assembleBundle({
    config: options.config,
    tools,
    format,
    server: { ...server, ...options.server },
    capturedAt: options.capturedAt,
    rawCaptureExtras: {
      catalog_source: {
        format,
        // Basename only: committed bundles must not carry machine-specific paths.
        file: options.catalogPath ? path.basename(options.catalogPath) : undefined,
        sha256: createHash("sha256").update(options.catalogText).digest("hex"),
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
      },
    },
  });
  if (nextCursor) {
    bundle.normalized_bundle.warnings.push({
      code: "CATALOG_PARTIAL",
      severity: "warning",
      message: `Catalog is one page of a paginated tools/list (nextCursor '${nextCursor}'); later pages are missing.`,
    });
  }
  return bundle;
}
