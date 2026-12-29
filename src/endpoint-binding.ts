import { READ_ENDPOINT_TOOL_NAME, SYNTHETIC_INTROSPECT_OPERATION } from "./shared.js";

const CRUDE_TOOLS = [
  READ_ENDPOINT_TOOL_NAME, "mcp_aql_create", "mcp_aql_update", "mcp_aql_delete", "mcp_aql_execute",
];
const MISMATCH = "VALIDATION_ENDPOINT_MISMATCH";

type Params = Record<string, unknown>;
export type OperationRequest = { operation: string; params: Params };

interface Operation {
  name: string;
  endpoint?: string;
  semantic_category?: string;
  semanticCategory?: string;
  mcpTool?: string;
  mcp_tool?: string;
  permissions?: { readOnly?: boolean; destructive?: boolean };
  danger_level?: string;
  parameters?: Array<{ name: string; required?: boolean; sensitive?: boolean; default?: unknown }>;
  examples?: Array<{ request?: OperationRequest }>;
}

export interface Envelope {
  success?: boolean;
  error?: { code?: string };
  data?: { operations?: Operation[]; operation?: Operation; is_error?: boolean };
}

export type CallOperation = (tool: string, request: OperationRequest) => Promise<{ payload: Envelope; isError: boolean }>;

function isSafeRead(op: Operation): boolean {
  const endpoint = op.endpoint === READ_ENDPOINT_TOOL_NAME ? "READ" : op.endpoint;
  const categories = [endpoint, op.semantic_category, op.semanticCategory].filter((value) => value !== undefined);
  if (!categories.length || !categories.every((value) => typeof value === "string" && value.toUpperCase() === "READ")) {
    return false;
  }
  return [op.mcpTool, op.mcp_tool].every((tool) => tool === undefined || tool === READ_ENDPOINT_TOOL_NAME)
    && op.permissions?.readOnly !== false
    && op.permissions?.destructive !== true
    && (op.danger_level === undefined || op.danger_level === "safe");
}

// Send only documented required values. Generated examples can contain placeholders like "<id>".
function minimalParams(op: Operation): Params | undefined {
  if (!Array.isArray(op.parameters)) return undefined;
  const example = Array.isArray(op.examples)
    ? op.examples.find((item) => item?.request?.operation === op.name)?.request?.params
    : undefined;
  const entries: [string, unknown][] = [];
  for (const param of op.parameters) {
    if (!param || typeof param.name !== "string") return undefined;
    if (!param.required) continue;
    const value = param.default ?? example?.[param.name];
    if (param.sensitive || value == null || (typeof value === "string" && /^<.*>$/.test(value))) return undefined;
    entries.push([param.name, value]);
  }
  return Object.fromEntries(entries);
}

async function selectRead(operations: Operation[], call: CallOperation): Promise<OperationRequest | { detail: string }> {
  let best: OperationRequest | undefined;
  let summaryOnly: OperationRequest | undefined;
  let reason = "No safe, callable READ operation found other than introspect.";
  // A name also advertised as a write could execute that write on a different endpoint.
  const excluded = new Set(operations.filter((op) => op && !isSafeRead(op)).map((op) => op.name));
  for (const op of operations) {
    // Discovery may be served on every endpoint, even when ordinary operations are bound.
    if (typeof op?.name !== "string" || !op.name.trim() || op.name === SYNTHETIC_INTROSPECT_OPERATION) continue;
    if (excluded.has(op.name)) continue;
    let candidate = op;
    if (op.parameters === undefined) {
      // Spec list responses contain only summaries. Ask for parameters before choosing a probe.
      let payload: Envelope;
      try {
        const result = await call(READ_ENDPOINT_TOOL_NAME, {
          operation: SYNTHETIC_INTROSPECT_OPERATION,
          params: { query: "operations", name: op.name },
        });
        payload = result.payload;
      } catch (error) {
        reason = `Cannot inspect READ '${op.name}': ${error instanceof Error ? error.message : String(error)}`;
        continue;
      }
      const detail = payload?.data?.operation;
      if (!detail) {
        // Some adapters return the same list for a named query. Try no arguments only as a last resort.
        if (payload?.success === true && Array.isArray(payload.data?.operations)) {
          summaryOnly ??= { operation: op.name, params: {} };
        }
        continue;
      }
      if (payload.success !== true || (detail.name !== undefined && detail.name !== op.name)) continue;
      candidate = { ...op, ...detail };
      if (!isSafeRead(candidate)) continue;
    }
    const params = minimalParams(candidate);
    if (!params) continue;
    if (!Object.keys(params).length) return { operation: op.name, params };
    if (!best || Object.keys(params).length < Object.keys(best.params).length) best = { operation: op.name, params };
  }
  return best ?? summaryOnly ?? { detail: reason };
}

export async function checkEndpointBinding(
  toolNames: Set<string>,
  discovery: Envelope | undefined,
  call: CallOperation,
): Promise<{ passed: boolean | null; detail: string }> {
  const endpoints = CRUDE_TOOLS.filter((name) => toolNames.has(name));
  if (endpoints.length === 1) {
    return { passed: null, detail: `n/a (single endpoint): ${endpoints[0]}` };
  }
  if (!toolNames.has(READ_ENDPOINT_TOOL_NAME)) {
    return { passed: false, detail: "Cannot probe endpoint binding without mcp_aql_read." };
  }
  if (discovery?.success !== true || !Array.isArray(discovery.data?.operations)) {
    return { passed: false, detail: "Introspection did not return an operation list." };
  }

  const request = await selectRead(discovery.data.operations, call);
  if ("detail" in request) return { passed: false, detail: request.detail };

  const failures: string[] = [];
  const others = endpoints.filter((tool) => tool !== READ_ENDPOINT_TOOL_NAME);
  let control = "succeeded";
  for (const tool of [...others, READ_ENDPOINT_TOOL_NAME]) {
    try {
      const { payload, isError } = await call(tool, request);
      const code = payload?.error?.code;
      const hasData = payload != null && Object.hasOwn(payload, "data");
      const observed = `success=${payload?.success}, error.code=${code ?? "missing"}, data ${hasData ? "present" : "absent"}`;
      if (tool !== READ_ENDPOINT_TOOL_NAME) {
        if (payload?.success !== false || code !== MISMATCH || hasData) {
          failures.push(`${tool} expected success=false, ${MISMATCH} and no data, got ${observed}`);
        }
      } else if (payload?.success === true && !payload.error && !isError && hasData) {
        if (payload.data?.is_error) control = "routed (upstream tool reported an error)";
      } else if (payload?.success === false && !hasData && (code === "PERMISSION_DENIED" || code === "NOT_FOUND_RESOURCE")) {
        control = `routed (${code}, routing only)`;
      } else {
        failures.push(`${tool} positive control failed, got ${observed}, isError=${isError}`);
      }
    } catch (error) {
      failures.push(`${tool} call failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    passed: failures.length === 0,
    detail: `READ '${request.operation}': ` + (failures.length
      ? failures.join("; ")
      : `${others.join(", ")} rejected with ${MISMATCH} and no data. ${READ_ENDPOINT_TOOL_NAME} ${control}.`),
  };
}
