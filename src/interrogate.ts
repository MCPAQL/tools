import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { ListToolsResultSchema, PaginatedResultSchema } from "@modelcontextprotocol/sdk/types.js";

import type {
  DangerLevel,
  DiscoveryBundle,
  DiscoveryParam,
  DiscoveryWarning,
  EndpointCategory,
  InferenceSource,
  InterrogationConfig,
  NormalizedOperation,
} from "./types.js";
import { resolveParamSchema, type InputSchema } from "./input-schema.js";
import { discoveryStdioTransport, validateStdioConfig } from "./discovery-stdio.js";
import { measureCatalogFootprint, type CatalogFormat } from "./measure.js";
import { annotationConflicts, classifyFromEffects, moreSevere, readEffectFlags } from "./effects-classification.js";
import {
  DEFAULT_TIMEOUT_MS, deepRedact, normalizeSnakeCase, parseJsonText, redactStdioTransport, redactUrlUserinfo,
  resolveHeaderEnv, withTimeout, writeJsonFile,
} from "./shared.js";

const execFileAsync = promisify(execFile);
// Distinct cursors can otherwise grow the captured catalog indefinitely.
const MAX_TOOLS_LIST_PAGES = 500;

export interface RawTool {
  name: string;
  description?: string;
  annotations?: Record<string, unknown>;
  inputSchema?: InputSchema;
  outputSchema?: Record<string, unknown>;
}

function serverUrl(config: InterrogationConfig): string {
  if (config.server_url === undefined && config.transport.type === "stdio") {
    return `stdio://${encodeURIComponent(config.name)}`;
  }
  if (typeof config.server_url !== "string" || !config.server_url.trim()) {
    throw new Error("Interrogation config requires a non-empty 'server_url'.");
  }
  return config.server_url;
}

function validateConfig(config: InterrogationConfig): void {
  if (typeof config?.name !== "string" || !config.name.trim()) {
    throw new Error("Interrogation config requires a non-empty 'name'.");
  }

  const { transport } = config;
  if (transport?.type === "stdio") {
    validateStdioConfig(transport);
  } else if (transport?.type !== "streamable_http") {
    throw new Error(`Unsupported transport type '${String((transport as { type?: unknown })?.type)}'.`);
  }
  serverUrl(config);

  if (config.auth?.type === "bearer" && !config.auth.token_env && !config.auth.token_command) {
    throw new Error("Bearer auth requires either 'token_env' or 'token_command'.");
  }
}

export function classifyEndpoint(tool: RawTool): {
  endpoint: EndpointCategory;
  confidence: "high" | "medium" | "low";
  reviewReasons: string[];
} {
  const name = tool.name;
  const description = `${tool.description ?? ""} ${String(tool.annotations?.title ?? "")}`.toLowerCase();
  const reviewReasons: string[] = [];

  const strongPrefix = (prefixes: string[]): boolean => prefixes.some((prefix) => name.startsWith(prefix));
  const contains = (needles: string[]): boolean => needles.some((needle) => description.includes(needle));

  if (strongPrefix(["get_", "list_", "search_"]) || name.endsWith("_read")) {
    return { endpoint: "READ", confidence: "high", reviewReasons };
  }

  if (strongPrefix(["delete_", "remove_"])) {
    return { endpoint: "DELETE", confidence: "high", reviewReasons };
  }

  if (contains(["delete", "remove", "destroy"])) {
    reviewReasons.push("Description implies destructive behavior.");
    return { endpoint: "DELETE", confidence: "medium", reviewReasons };
  }

  if (strongPrefix(["update_"]) || name.endsWith("_write")) {
    if (name.endsWith("_write")) {
      reviewReasons.push("Write suffix is semantically broad and may hide create/update behavior.");
      return { endpoint: "UPDATE", confidence: "medium", reviewReasons };
    }
    return { endpoint: "UPDATE", confidence: "high", reviewReasons };
  }

  if (strongPrefix(["assign_"])) {
    reviewReasons.push("Assignment semantics treated as UPDATE on an existing resource.");
    return { endpoint: "UPDATE", confidence: "medium", reviewReasons };
  }

  if (strongPrefix(["create_", "add_", "fork_"])) {
    if (name.startsWith("create_or_update_")) {
      reviewReasons.push("Tool name spans both create and update semantics.");
      return { endpoint: "UPDATE", confidence: "low", reviewReasons };
    }
    return { endpoint: "CREATE", confidence: "high", reviewReasons };
  }

  if (strongPrefix(["merge_", "request_", "push_"])) {
    reviewReasons.push("Action-oriented tool classified as EXECUTE conservatively.");
    return { endpoint: "EXECUTE", confidence: "medium", reviewReasons };
  }

  if (contains(["merge", "request review", "run", "execute"])) {
    reviewReasons.push("Description implies workflow execution.");
    return { endpoint: "EXECUTE", confidence: "medium", reviewReasons };
  }

  reviewReasons.push("No strong semantic signal found in tool name or description; defaulting conservatively to EXECUTE.");
  return { endpoint: "EXECUTE", confidence: "low", reviewReasons };
}

function classifyDanger(endpoint: EndpointCategory): DangerLevel {
  switch (endpoint) {
    case "READ":
      return "safe";
    case "CREATE":
    case "UPDATE":
      return "reversible";
    case "DELETE":
      return "destructive";
    case "EXECUTE":
      return "dangerous";
  }
}

function normalizeParams(tool: RawTool): DiscoveryParam[] {
  const root = tool.inputSchema ?? {};
  const properties = root.properties ?? {};
  const required = new Set(root.required ?? []);

  return Object.entries(properties).map(([name, schema]) => {
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
      throw new Error(`Tool '${tool.name}' has a non-object schema for input property '${name}'.`);
    }
    return {
      name: normalizeSnakeCase(name),
      original_name: name,
      required: required.has(name),
      ...resolveParamSchema(schema, root),
      source_path: `inputSchema.properties.${name}`,
    };
  });
}

export interface NormalizeOptions {
  /** Field holding per-tool effect flags. Defaults to "effects". */
  effectsField?: string;
}

const effectNote = (message: string) => ({ message, heuristic: "effect_classification" });
const endpointNote = (message: string) => ({ message, heuristic: "endpoint_classification" });

// Effect flags, when the upstream publishes them, decide the endpoint and danger level.
// Otherwise the name and description heuristic applies. Either way, MCP annotations
// that disagree with the result are surfaced for review.
function classifyTool(tool: RawTool, options: NormalizeOptions) {
  const effects = readEffectFlags(tool as unknown as Record<string, unknown>, options.effectsField);
  if (effects?.complete) {
    const { endpoint, danger, reviewReasons } = classifyFromEffects(effects.flags);
    return {
      endpoint,
      danger,
      confidence: "high" as const,
      reviewReasons: reviewReasons.map(effectNote),
      conflicts: annotationConflicts(tool.annotations, endpoint, danger),
      source: "direct_source_metadata" as InferenceSource,
    };
  }
  const heuristic = classifyEndpoint(tool);
  const fromName = { endpoint: heuristic.endpoint, danger: classifyDanger(heuristic.endpoint) };
  if (!effects) {
    return {
      ...fromName,
      reviewReasons: heuristic.reviewReasons.map(endpointNote),
      confidence: heuristic.confidence,
      conflicts: annotationConflicts(tool.annotations, fromName.endpoint, fromName.danger),
      source: "heuristic_classification" as InferenceSource,
    };
  }
  // Incomplete effects never lower a classification: flags the upstream did publish still
  // count, so take the more severe of the name heuristic and the published flags.
  const published = classifyFromEffects(effects.flags);
  const chosen = moreSevere(fromName, published);
  return {
    endpoint: chosen.endpoint,
    danger: chosen.danger,
    confidence: "low" as const,
    reviewReasons: [
      effectNote(`Effect flags are incomplete (unknown: ${effects.unknown.join(", ")}). The more severe classification applies.`),
      ...heuristic.reviewReasons.map(endpointNote),
      ...published.reviewReasons.map(effectNote),
    ],
    conflicts: annotationConflicts(tool.annotations, chosen.endpoint, chosen.danger),
    source: (chosen === published ? "direct_source_metadata" : "heuristic_classification") as InferenceSource,
  };
}

function normalizeTool(tool: RawTool, warnings: DiscoveryWarning[], options: NormalizeOptions = {}): NormalizedOperation {
  const classification = classifyTool(tool, options);
  const { endpoint, confidence } = classification;
  const reviewReasons = [...classification.reviewReasons.map((reason) => reason.message), ...classification.conflicts];
  const params = normalizeParams(tool);
  const normalizedOperationName = normalizeSnakeCase(tool.name);
  const operationNameSource: InferenceSource =
    tool.name === normalizedOperationName ? "direct_source_metadata" : "deterministic_normalization";
  const descriptionSource: InferenceSource = tool.description ? "direct_source_metadata" : "heuristic_classification";

  if (tool.name !== normalizedOperationName) {
    warnings.push({
      code: "NAME_NORMALIZED",
      severity: "info",
      message: `Tool '${tool.name}' was normalized to snake_case operation name '${normalizedOperationName}'.`,
      tool: tool.name,
      heuristic: "snake_case_normalization",
    });
  }

  for (const reason of classification.reviewReasons) {
    warnings.push({
      code: "REVIEW_REQUIRED",
      severity: confidence === "low"
        || (classification.source === "direct_source_metadata" && (classification.danger === "destructive" || classification.danger === "dangerous"))
        ? "warning"
        : "info",
      ...reason,
      tool: tool.name,
    });
  }

  for (const conflict of classification.conflicts) {
    warnings.push({
      code: "ANNOTATION_CONFLICT",
      severity: "warning",
      message: conflict,
      tool: tool.name,
      heuristic: "annotation_comparison",
    });
  }

  for (const param of params) {
    if (param.name !== param.original_name) {
      warnings.push({
        code: "PARAM_NAME_NORMALIZED",
        severity: "info",
        message: `Parameter '${param.original_name}' was normalized to '${param.name}'.`,
        tool: tool.name,
        field: param.original_name,
        heuristic: "snake_case_normalization",
      });
    }
  }

  return {
    source_tool_name: tool.name,
    operation_name: normalizedOperationName,
    title: typeof tool.annotations?.title === "string" ? tool.annotations.title : undefined,
    description: tool.description ?? `Proxy for upstream MCP tool '${tool.name}'.`,
    endpoint,
    endpoint_confidence: confidence,
    danger_level: classification.danger,
    needs_review: reviewReasons.length > 0,
    review_reasons: reviewReasons,
    params,
    maps_to: `tool:${tool.name}`,
    returns: {
      type: "object",
      name: "WrappedToolResult",
      description: "Wrapped upstream MCP tool result preserving content and structured payloads.",
    },
    provenance: {
      name: "name",
      description: tool.description ? "description" : undefined,
      annotations: tool.annotations ? Object.keys(tool.annotations) : undefined,
      input_schema_present: Boolean(tool.inputSchema),
      inference_sources: {
        operation_name: operationNameSource,
        description: descriptionSource,
        endpoint: classification.source,
        danger_level: classification.source,
        maps_to: "deterministic_normalization",
      },
    },
  };
}

export function normalizeTools(
  tools: RawTool[],
  options: NormalizeOptions = {},
): { operations: NormalizedOperation[]; warnings: DiscoveryWarning[] } {
  const warnings: DiscoveryWarning[] = [];
  const operations = tools.map((tool) => normalizeTool(tool, warnings, options));
  if (options.effectsField && tools.length > 0
    && !tools.some((tool) => readEffectFlags(tool as unknown as Record<string, unknown>, options.effectsField))) {
    warnings.push({
      code: "EFFECTS_FIELD_UNUSED",
      severity: "warning",
      message: `classification.effects_field '${options.effectsField}' matched no tool; every tool was classified by name heuristic.`,
      heuristic: "effect_classification",
    });
  }
  return { operations, warnings };
}

function redactCaptureConfig(config: InterrogationConfig, warnings: DiscoveryWarning[]) {
  const { transport, ...rest } = config;
  // Omit credentials entirely here so the source URL remains a valid URI.
  const server_url = redactUrlUserinfo(serverUrl(config), "");
  const launch = transport.type === "stdio" ? redactStdioTransport({ ...transport }) : deepRedact(transport);
  if (transport.type === "stdio" && !isDeepStrictEqual(launch, transport)) {
    warnings.push({
      code: "LAUNCH_CONFIG_REDACTED",
      severity: "warning",
      message: "Stdio launch settings were redacted. Use environment references for secrets and a relative cwd before generating the adapter.",
    });
  }
  return { ...deepRedact(rest), server_url, transport: launch };
}

/** Shared by live interrogation and offline catalog import, so both produce the same bundle for the same tools. */
export function assembleBundle(options: {
  config: InterrogationConfig;
  tools: RawTool[];
  format?: CatalogFormat;
  server?: DiscoveryBundle["source"]["server"];
  capturedAt?: string;
  rawCaptureExtras?: Record<string, unknown>;
}): DiscoveryBundle {
  const { config, tools } = options;
  const normalized = normalizeTools(tools, { effectsField: config.classification?.effects_field });
  const capture = redactCaptureConfig(config, normalized.warnings);
  return {
    schema_version: "1.0.0-draft",
    source: {
      name: config.name,
      server_url: capture.server_url,
      transport: config.transport.type,
      captured_at: options.capturedAt ?? new Date().toISOString(),
      server: options.server ?? {},
      auth: {
        type: config.auth?.type ?? "none",
        header: config.auth?.header ?? "Authorization",
        prefix: config.auth?.prefix ?? "Bearer ",
        token_env: config.auth?.token_env,
        // Preserve the operator-provided command here for reproducibility; capture_config_redacted is the secrecy boundary.
        token_command: config.auth?.token_command,
      },
      capture_config_redacted: capture,
    },
    raw_capture: {
      tools,
      footprint: measureCatalogFootprint(tools, options.format),
      ...options.rawCaptureExtras,
    },
    normalized_bundle: normalized,
  };
}

async function resolveAuthHeaders(config: InterrogationConfig): Promise<Record<string, string>> {
  const configuredHeaders = config.headers ?? {};
  if (config.auth?.type !== "bearer") {
    return resolveHeaderEnv(configuredHeaders);
  }

  const header = config.auth.header ?? "Authorization";
  // Drop every casing of the header bearer auth replaces before resolving placeholders.
  const lowerHeader = header.toLowerCase();
  const otherHeaders = Object.entries(configuredHeaders).filter(([name]) => name.toLowerCase() !== lowerHeader);
  const headers = resolveHeaderEnv(Object.fromEntries(otherHeaders));
  const prefix = config.auth.prefix ?? "Bearer ";
  let token: string | undefined;

  if (config.auth.token_env) {
    token = process.env[config.auth.token_env];
  }

  if (!token && config.auth.token_command) {
    // token_command is shell-interpreted and must come from trusted operator-controlled config.
    const { stdout } = await execFileAsync("/bin/sh", ["-lc", config.auth.token_command], {
      env: process.env,
    });
    token = stdout.trim();
  }

  if (!token) {
    throw new Error("No bearer token resolved from token_env or token_command.");
  }

  headers[header] = `${prefix}${token}`;
  return headers;
}

export async function loadConfig(configPath: string): Promise<InterrogationConfig> {
  const content = await readFile(configPath, "utf8");
  const config = parseJsonText<InterrogationConfig>(content, `config file '${configPath}'`);
  validateConfig(config);
  return config;
}

async function listAllTools(client: Client, nextOptions: () => RequestOptions) {
  const tools: RawTool[] = [];
  const pages: Array<{ cursor: string | null; next_cursor: string | null; tool_count: number }> = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;

  for (;;) {
    if (pages.length >= MAX_TOOLS_LIST_PAGES) {
      throw new Error(`tools/list exceeded the limit of ${MAX_TOOLS_LIST_PAGES} pages.`);
    }
    const response = await client.request(
      { method: "tools/list", params: cursor ? { cursor } : undefined },
      PaginatedResultSchema,
      nextOptions(),
    );
    // Validate with the SDK, but keep the original definitions. listTools()
    // strips vendor fields and compiles output schemas for future tools/call.
    ListToolsResultSchema.parse(response);
    const page = response.tools as RawTool[];
    for (const tool of page) tools.push(tool);
    pages.push({
      cursor: cursor ?? null,
      next_cursor: response.nextCursor ?? null,
      tool_count: page.length,
    });

    cursor = response.nextCursor;
    if (!cursor) break;
    if (cursors.has(cursor)) throw new Error("tools/list returned a repeated cursor.");
    cursors.add(cursor);
  }
  return { tools, pages };
}

export async function interrogateServer(config: InterrogationConfig, signal?: AbortSignal): Promise<DiscoveryBundle> {
  validateConfig(config);
  signal?.throwIfAborted();
  const client = new Client({ name: "mcpaql-interrogate", version: "0.1.0" });
  const transport = config.transport.type === "stdio"
    ? discoveryStdioTransport(config.transport)
    : new StreamableHTTPClientTransport(new URL(serverUrl(config)), {
        requestInit: { headers: await resolveAuthHeaders(config) },
      });

  // The SDK keeps a timer and an abort listener per RPC. Give only the
  // outstanding request a live signal, even across a long list of pages.
  let active = new AbortController();
  // Race fatal errors instead of aborting on the wire. In particular the
  // initialize request must never receive notifications/cancelled.
  let cancel: (() => void) | undefined;
  const failed = new Promise<never>((_, reject) => {
    if (config.transport.type === "stdio") client.onerror = reject;
    cancel = () => reject(signal?.reason);
    signal?.addEventListener("abort", cancel, { once: true });
  });
  const timeoutMs = config.transport.type === "stdio" ? config.transport.timeout_ms ?? DEFAULT_TIMEOUT_MS : undefined;
  async function discover() {
    const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
    // Client.connect performs initialize and notifications/initialized.
    await client.connect(transport, { signal: active.signal, timeout: timeoutMs });
    return listAllTools(client, () => {
      // HTTP keeps its per-page timeout. All stdio RPCs share one deadline.
      const remainingMs = deadline === undefined ? DEFAULT_TIMEOUT_MS : Math.ceil(deadline - performance.now());
      if (remainingMs <= 0) throw new Error(`stdio interrogation timed out after ${timeoutMs}ms.`);
      active = new AbortController();
      return { signal: active.signal, timeout: remainingMs };
    });
  }

  try {
    const result = Promise.race([discover(), failed]);
    const capture = timeoutMs !== undefined
      ? await withTimeout(result, timeoutMs, "stdio interrogation")
      : await result;
    const server = client.getServerVersion();
    return assembleBundle({
      config,
      tools: capture.tools,
      server: server && {
        name: server.name,
        version: server.version,
        ...(server.title !== undefined && { title: server.title }),
      },
      rawCaptureExtras: {
        list_tools_page_count: capture.pages.length,
        list_tools_pages: capture.pages,
      },
    });
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    await transport.close();
    // Closing a transport rejects outstanding RPCs but does not clear the
    // SDK request timer. Abort after close to avoid sending another message.
    active.abort();
  }
}

export async function persistBundle(bundle: DiscoveryBundle, outDir: string): Promise<void> {
  await writeJsonFile(`${outDir}/raw-tools-list.json`, bundle.raw_capture.tools);
  await writeJsonFile(`${outDir}/discovery-bundle.json`, bundle);
  await writeJsonFile(`${outDir}/warnings.json`, bundle.normalized_bundle.warnings);
  await writeJsonFile(`${outDir}/capture-metadata.json`, {
    schema_version: bundle.schema_version,
    source: bundle.source,
    tool_count: bundle.normalized_bundle.operations.length,
    warning_count: bundle.normalized_bundle.warnings.length,
  });
}
