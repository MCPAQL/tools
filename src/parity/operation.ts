import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { callMcpaql, callOfficial } from "./calls.js";
import {
  classify,
  extractMcpaqlPayload,
  extractOfficialPayload,
  maskVariantTokens,
  WRITE_VARIANT_NORMALIZE_OPTIONS,
} from "./comparison.js";
import type { NormalizeOptions } from "./comparison.js";
import type { CallTimeouts, Endpoint, OpResult, OperationSpec, VerifyCallResult, VerifySpec } from "./types.js";

type UntimedOpResult = Omit<OpResult, "ms">;

export function validateVolatileKeys<F>({ name, volatileKeys }: OperationSpec<F>): void {
  if (volatileKeys === undefined) return;
  if (!Array.isArray(volatileKeys)) {
    throw new TypeError(`Operation "${name}": volatileKeys must be an array of strings.`);
  }
  for (const [index, key] of volatileKeys.entries()) {
    if (typeof key !== "string" || !key.trim()) {
      throw new TypeError(`Operation "${name}": volatileKeys[${index}] must be a non-empty string.`);
    }
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new TypeError(`Operation "${name}": volatileKeys[${index}] cannot be "${key}".`);
    }
  }
}

export function applyParamMappings(
  obj: Record<string, unknown>,
  mappings: Record<string, string> | undefined,
): Record<string, unknown> {
  if (!mappings || Object.keys(mappings).length === 0) return obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[mappings[k] ?? k] = v;
  return out;
}

export function resolveUpstreamToolName(
  operationName: string,
  upstreamToolNames: Record<string, string> | undefined,
): string {
  return upstreamToolNames?.[operationName] ?? operationName;
}

export function isExpectedVerifyResult<F>(
  verify: Pick<VerifySpec<F>, "expect" | "isExpected">,
  result: VerifyCallResult,
  fixtures: F,
): boolean {
  if (verify.isExpected) return verify.isExpected(result, fixtures);
  return verify.expect === "error" ? !result.ok : result.ok;
}

export async function runOperation<F>(
  spec: OperationSpec<F>,
  endpoint: Endpoint,
  fixtures: F,
  official: Client,
  mcpaql: Client,
  upstreamToolNames: Record<string, string>,
  mapping: Record<string, string> | undefined,
  allMappings: Record<string, Record<string, string>>,
  timeouts: CallTimeouts | number,
  normalizeOptions: NormalizeOptions = {},
): Promise<UntimedOpResult> {
  const cat = spec.category;
  if (cat === "SKIP") return { name: spec.name, endpoint, category: cat, cls: "SKIPPED" };

  validateVolatileKeys(spec);
  const comparisonOptions = {
    ...normalizeOptions,
    volatileKeys: spec.volatileKeys && new Set(spec.volatileKeys),
  };
  const upstreamToolName = resolveUpstreamToolName(spec.name, upstreamToolNames);

  if (cat === "PURE_READ" || cat === "PUBLIC_READ" || cat === "TEST_REPO_READ" || cat === "ORG_READ") {
    const argsOff = spec.args(fixtures, "official");
    const argsMcp = spec.args(fixtures, "mcpaql");
    if (!argsOff || !argsMcp) return { name: spec.name, endpoint, category: cat, cls: "SKIPPED", detail: "missing fixture" };
    const [off, mcp] = await Promise.all([
      callOfficial(official, upstreamToolName, applyParamMappings(argsOff, mapping), timeouts),
      callMcpaql(mcpaql, endpoint, spec.name, argsMcp, timeouts),
    ]);
    const offP = extractOfficialPayload(off.raw);
    const mcpP = extractMcpaqlPayload(mcp.envelope);
    const { cls, detail } = classify(off.ok, mcp.ok, offP, mcpP, comparisonOptions, { official: off.error, mcpaql: mcp.error });
    return { name: spec.name, endpoint, category: cat, cls, detail, officialOk: off.ok, mcpaqlOk: mcp.ok };
  }

  if (cat === "PAIRED_WRITE" || cat === "COPILOT") {
    const argsOff = spec.args(fixtures, "official");
    const argsMcp = spec.args(fixtures, "mcpaql");
    if (!argsOff || !argsMcp) return { name: spec.name, endpoint, category: cat, cls: "SKIPPED", detail: "missing fixture" };
    const off = await callOfficial(official, upstreamToolName, applyParamMappings(argsOff, mapping), timeouts);
    const mcp = await callMcpaql(mcpaql, endpoint, spec.name, argsMcp, timeouts);
    const offP = extractOfficialPayload(off.raw);
    const mcpP = extractMcpaqlPayload(mcp.envelope);
    const offM = maskVariantTokens(offP), mcpM = maskVariantTokens(mcpP);
    const { cls, detail } = classify(off.ok, mcp.ok, offM, mcpM, {
      ...comparisonOptions,
      extraVolatileKeyPatterns: [
        ...(WRITE_VARIANT_NORMALIZE_OPTIONS.extraVolatileKeyPatterns ?? []),
        ...(normalizeOptions.extraVolatileKeyPatterns ?? []),
      ],
    }, { official: off.error, mcpaql: mcp.error });
    return { name: spec.name, endpoint, category: cat, cls, detail, officialOk: off.ok, mcpaqlOk: mcp.ok };
  }

  if (cat === "ONESHOT_WRITE") {
    const argsMcp = spec.args(fixtures, "mcpaql");
    if (!argsMcp) return { name: spec.name, endpoint, category: cat, cls: "SKIPPED", detail: "missing fixture" };
    const mcp = await callMcpaql(mcpaql, endpoint, spec.name, argsMcp, timeouts);
    if (!mcp.ok) {
      const detail = mcp.error ?? (JSON.stringify(extractMcpaqlPayload(mcp.envelope)) ?? "<undefined>").slice(0, 200);
      return { name: spec.name, endpoint, category: cat, cls: "MCPAQL_ERROR", detail, mcpaqlOk: false };
    }
    if (spec.verify) {
      const vArgs = spec.verify.args(fixtures, "official");
      if (vArgs) {
        const verifyUpstreamToolName = resolveUpstreamToolName(spec.verify.name, upstreamToolNames);
        const v = await callOfficial(official, verifyUpstreamToolName, applyParamMappings(vArgs, allMappings[spec.verify.name]), timeouts);
        const verifyResult: VerifyCallResult = {
          ok: v.ok,
          raw: v.raw,
          payload: extractOfficialPayload(v.raw),
          error: v.error,
        };
        const verified = isExpectedVerifyResult(spec.verify, verifyResult, fixtures);
        const expectation = spec.verify.isExpected ? "predicate" : (spec.verify.expect ?? "success");
        return {
          name: spec.name,
          endpoint,
          category: cat,
          cls: verified ? "STRUCTURAL_PARITY" : "MCPAQL_ERROR",
          detail: verified ? `verified via ${spec.verify.name} (${expectation})` : `verify call did not match expected ${expectation}${v.error ? `: ${v.error}` : ""}`,
          officialOk: v.ok,
          mcpaqlOk: true,
        };
      }
      return { name: spec.name, endpoint, category: cat, cls: "UNVERIFIED_WRITE", detail: "verify args returned null", mcpaqlOk: true };
    }
    return { name: spec.name, endpoint, category: cat, cls: "UNVERIFIED_WRITE", detail: "no verify configured", mcpaqlOk: true };
  }

  return { name: spec.name, endpoint, category: cat, cls: "SKIPPED", detail: "unhandled category" };
}
