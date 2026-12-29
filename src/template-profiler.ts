/**
 * Measure native JXA templates one invocation at a time.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import childProcess from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";

import { DEFAULT_TIMEOUT_MS, deepRedact, withTimeout } from "./shared.js";
import type { TemplateOverride, TemplateOverridesDocument, TemplateParamDef } from "./template-generator.js";

const DEFAULT_SCALES = [1, 5, 10, 50, 100] as const;
const TOKEN = /\{\{[^{}]*\}\}/;
type Params = Record<string, string | number | boolean>;

export interface ExecutionOptions {
  operation: string;
  scale: number;
  timeoutMs: number;
  warmup: boolean;
  signal: AbortSignal;
}

/** Omit latencyMs to use the elapsed monotonic time. Executors may also throw. */
export type ScriptExecutor = (script: string, options: ExecutionOptions) => Promise<
  void | { status: "ok"; latencyMs?: number } | { status: "timeout" } | { status: "error"; error: string }
>;

export interface ProfileOptions {
  app?: string;
  targetOs?: string;
  params?: Params;
  scales?: readonly number[];
  warmup?: boolean;
  timeoutMs?: number;
  timeoutMsByScale?: Readonly<Record<number, number>>;
  continueOnTimeout?: boolean;
  executor?: ScriptExecutor;
}

export type ScaleResult = { scale: number } & (
  | { status: "ok"; latency_ms: number }
  | { status: "timeout"; latency_ms: null; timeout_ms: number }
  | { status: "error"; latency_ms: null; error: string }
);

export interface TemplateProfile {
  operation: string;
  profiled_at: string;
  target_app: string;
  target_os: string;
  params: Params;
  account?: string;
  mailbox?: string;
  warmup_failure?: ScaleResult;
  results: ScaleResult[];
  failure_threshold: number | null;
  recommendation: {
    max_safe_limit: number;
    latency_per_item_ms: number | null;
    pattern_viable: boolean;
  };
  eliminated_alternatives: { pattern: string; failed_at_scale: number; reason: string }[];
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function validateTimeout(ms: number) {
  if (!isPositiveInteger(ms) || ms > 2_147_483_647) {
    throw new Error("Timeout must be a positive integer within the Node timer range.");
  }
}

export function validateProfileOptions(options: ProfileOptions) {
  const scales = options.scales ?? DEFAULT_SCALES;
  if (!scales.length || scales.some((scale, i) => !isPositiveInteger(scale) || (i > 0 && scale <= scales[i - 1]))) {
    throw new Error("Scales must be strictly increasing positive integers.");
  }
  if (options.timeoutMs !== undefined) validateTimeout(options.timeoutMs);
  for (const [scale, ms] of Object.entries(options.timeoutMsByScale ?? {})) {
    if (!isPositiveInteger(Number(scale)) || String(Number(scale)) !== scale) {
      throw new Error(`Invalid timeout scale '${scale}'.`);
    }
    validateTimeout(ms);
  }
  if (Object.hasOwn(options.params ?? {}, "limit")) throw new Error("Use scales to set limit.");
  return scales;
}

function parameterValue(operation: string, key: string, def: TemplateParamDef, supplied: unknown) {
  // CLI strings are converted according to the declaration. Text such as "001"
  // must survive, even when a different template uses a numeric parameter.
  let value = supplied === undefined ? def.default : supplied;
  if (value === undefined) {
    if (def.optional) return;
    throw new Error(`Operation '${operation}' is missing required parameter '${key}'.`);
  }
  if (typeof supplied === "string") {
    if (def.type === "boolean" && /^(true|false)$/.test(supplied)) value = supplied === "true";
    if (def.type === "integer" && /^-?\d+$/.test(supplied)) value = Number(supplied);
    if (def.type === "real" && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(supplied)) value = Number(supplied);
  }
  if (def.type === "text" && typeof value === "string") {
    // Never reinterpret a token introduced by data on a later replacement pass.
    if (TOKEN.test(value)) throw new Error(`Unresolved placeholder in '${key}' for '${operation}'.`);
    return value;
  }
  if (def.type === "boolean" && typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (def.type === "integer" && Number.isSafeInteger(value)) return value;
    if (def.type === "real" && Number.isFinite(value)) return value;
  }
  throw new Error(`Invalid parameter '${key}' for '${operation}': expected ${def.type}.`);
}

function prepare(operation: string, template: TemplateOverride, params: Params) {
  if (!operation.trim() || template?.language !== "JavaScript" || typeof template.script !== "string"
    || !template.script.trim() || !template.params || typeof template.params !== "object" || Array.isArray(template.params)) {
    throw new Error(`Expected a JavaScript template with a script and params for '${operation}'.`);
  }
  const values: Params = Object.create(null);
  let script = template.script;
  for (const [key, def] of Object.entries(template.params)) {
    if (!/^[a-zA-Z_]\w*$/.test(key) || !["text", "boolean", "integer", "real"].includes(def?.type)
      || (def.optional !== undefined && typeof def.optional !== "boolean")) {
      throw new Error(`Invalid parameter declaration '${key}' for '${operation}'.`);
    }
    if (key === "limit") {
      if (def.type !== "integer") throw new Error(`Expected an integer limit for '${operation}'.`);
      continue;
    }
    const alias = key === "account_name" ? params.account : key === "mailbox_name" ? params.mailbox : undefined;
    const supplied = Object.hasOwn(params, key) ? params[key] : alias;
    const value = parameterValue(operation, key, def, supplied);
    if (value !== undefined) {
      values[key] = value;
      script = script.replaceAll(`{{${key}}}`, () => JSON.stringify(value));
    }
  }

  // Validate the complete selection before the first script can have side effects.
  const scalable = Object.hasOwn(template.params, "limit") && script.includes("{{limit}}");
  const render = (scale: number) => scalable ? script.replaceAll("{{limit}}", () => JSON.stringify(scale)) : script;
  const unresolved = TOKEN.exec(render(1));
  if (unresolved) throw new Error(`Unresolved placeholder ${unresolved[0]} in '${operation}'.`);
  return { operation, template, scalable, render, params: deepRedact({ ...params, ...values }) };
}

// execFile's timeout kills the interpreter and waits for its close callback.
// A Promise deadline alone would leave the AppleEvent running in the child.
function runJxa(script: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let inputError: Error | undefined;
    const child = childProcess.execFile("/usr/bin/osascript", ["-l", "JavaScript", "-"], {
      shell: false, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024,
    }, (error) => {
      if (error?.killed && error.signal === "SIGKILL") reject(new Error("osascript timed out"));
      else if (error || inputError) reject(error ?? inputError);
      else resolve();
    });
    // A timeout can close the pipe mid-write. Wait for the process result
    // so an EPIPE cannot mask a timeout or let the next invocation overlap.
    child.stdin!.on("error", (error) => { inputError = error; });
    child.stdin!.end(script);
  });
}

function isTimeout(error: unknown): boolean {
  const { code, name } = (error ?? {}) as { code?: string | number; name?: string };
  const message = error instanceof Error ? error.message : String(error);
  return code === "ETIMEDOUT" || code === -1712 || name === "TimeoutError"
    || /\btimed\s+out\b|\bAppleEvent timeout\b|^timeout\b|-1712\b/i.test(message);
}

async function measure(
  script: string, operation: string, scale: number, warmup: boolean, options: ProfileOptions,
): Promise<ScaleResult> {
  const timeoutMs = options.timeoutMsByScale?.[scale] ?? options.timeoutMs
    ?? (scale >= 100 ? 60_000 : DEFAULT_TIMEOUT_MS);
  const timeout = { scale, status: "timeout", latency_ms: null, timeout_ms: timeoutMs } as const;
  const controller = new AbortController();
  const start = performance.now();
  try {
    const result = options.executor
      ? await withTimeout(options.executor(script, {
        operation, scale, timeoutMs, warmup, signal: controller.signal,
      }), timeoutMs, operation)
      : await runJxa(script, timeoutMs);
    if (result && result.status === "timeout") return timeout;
    if (result && result.status === "error") return { scale, status: "error", latency_ms: null, error: result.error };
    const latency = (result && result.latencyMs) ?? performance.now() - start;
    if (!Number.isFinite(latency) || latency < 0) throw new Error("Invalid executor latency.");
    return { scale, status: "ok", latency_ms: Math.round(latency * 100) / 100 };
  } catch (error) {
    controller.abort();
    if (isTimeout(error)) return timeout;
    return { scale, status: "error", latency_ms: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function patternOf(script: string): string | undefined {
  if (/\.whose\s*\(/.test(script)) return "whose_filter";
  if (/\b(?:items|messages|msgs|mailboxes|accounts)\.\w+\s*\(\s*\)/.test(script)) return "batch_property_read";
  if (/\.(?:messages|mailboxes|accounts)\s*\(\s*\)/.test(script)) return "full_enumeration";
  if (/\b\w+\[i\]\.\w+\s*\(/.test(script)) return "index_iterator";
}

function applicationName(script: string): string {
  const literal = /\bApplication\(\s*("(?:[^"\\]|\\.)*")\s*\)/.exec(script);
  if (literal) {
    try { return JSON.parse(literal[1]); } catch { /* Non-JSON JXA literal. */ }
  }
  return /\bApplication\(\s*'([^']+)'\s*\)/.exec(script)?.[1] ?? "unknown";
}

async function systemName(): Promise<string> {
  if (process.platform === "darwin") {
    const plist = await readFile("/System/Library/CoreServices/SystemVersion.plist", "utf8").catch(() => "");
    const version = /<key>ProductVersion<\/key>\s*<string>([\d.]+)<\/string>/.exec(plist);
    if (version) return `macOS ${version[1]}`;
  }
  return `${os.type()} ${os.release()}`;
}

async function profile(
  prepared: ReturnType<typeof prepare>, limits: readonly number[], targetOs: string, options: ProfileOptions,
): Promise<TemplateProfile> {
  const { operation, template, render, params } = prepared;
  // A property read or write has no variable item count. Don't report a
  // hundred-item throughput for a script that always touches one property.
  const scales = prepared.scalable ? limits : [1];
  const profiled_at = new Date().toISOString();
  const warmup = options.warmup === false ? undefined : await measure(render(scales[0]), operation, scales[0], true, options);
  const results: ScaleResult[] = [];
  let failure: Exclude<ScaleResult, { status: "ok" }> | undefined;
  let safe: Extract<ScaleResult, { status: "ok" }> | undefined;
  for (const scale of scales) {
    const result = await measure(render(scale), operation, scale, false, options);
    results.push(result);
    // A later success cannot raise the safe limit through an observed failure.
    if (result.status === "ok") {
      if (!failure) safe = result;
      continue;
    }
    failure ??= result;
    if (result.status === "error" || !options.continueOnTimeout) break;
  }

  const pattern = patternOf(template.script);
  const eliminated: TemplateProfile["eliminated_alternatives"] = [];
  if (failure && pattern && pattern !== "index_iterator") {
    eliminated.push({
      pattern, failed_at_scale: failure.scale,
      reason: failure.status === "timeout" ? `Timeout (${failure.timeout_ms}ms deadline)` : failure.error,
    });
  }
  return {
    operation, profiled_at, target_app: options.app ?? applicationName(template.script), target_os: targetOs,
    params,
    ...(typeof params.account === "string" && { account: params.account }),
    ...(typeof params.mailbox === "string" && { mailbox: params.mailbox }),
    ...(warmup && warmup.status !== "ok" && { warmup_failure: warmup }),
    results, failure_threshold: failure?.scale ?? null,
    recommendation: {
      max_safe_limit: safe?.scale ?? 0,
      latency_per_item_ms: safe ? Math.round(safe.latency_ms / safe.scale * 100) / 100 : null,
      pattern_viable: !!safe,
    },
    eliminated_alternatives: eliminated,
  };
}

/** Run serially in document order so concurrent AppleEvents cannot skew the measurements. */
export async function profileTemplates(
  doc: TemplateOverridesDocument, options: ProfileOptions & { operation?: string } = {},
): Promise<TemplateProfile[]> {
  if (doc?.schema_version !== "1.0.0-draft" || !doc.templates || typeof doc.templates !== "object"
    || Array.isArray(doc.templates)) throw new Error("Expected a template overrides document.");
  const scales = validateProfileOptions(options);
  const names = options.operation === undefined ? Object.keys(doc.templates) : [options.operation];
  if (!names.length) throw new Error("No templates to profile.");
  const selection = names.map((name) => {
    if (!Object.hasOwn(doc.templates, name)) throw new Error(`Unknown operation '${name}'.`);
    return prepare(name, doc.templates[name], options.params ?? {});
  });
  if (!options.executor && process.platform !== "darwin") throw new Error("Running JXA templates requires macOS.");
  const targetOs = options.targetOs ?? await systemName();
  const reports: TemplateProfile[] = [];
  for (const entry of selection) {
    reports.push(await profile(entry, scales, targetOs, options));
  }
  return reports;
}

export async function profileTemplate(
  doc: TemplateOverridesDocument, operation: string, options: ProfileOptions = {},
): Promise<TemplateProfile> {
  if (!operation?.trim()) throw new Error("An operation name is required.");
  const [report] = await profileTemplates(doc, { ...options, operation });
  return report;
}

export function attachPerformanceMetadata(
  doc: TemplateOverridesDocument, reports: readonly TemplateProfile[],
): TemplateOverridesDocument {
  const templates = { ...doc.templates };
  for (const report of reports) {
    const { operation, recommendation } = report;
    if (!Object.hasOwn(templates, operation)) throw new Error(`Unknown operation '${operation}'.`);
    const template = templates[operation];
    const pattern = patternOf(template.script);
    const previous = template.performance?.eliminated_patterns;
    const alternatives = Array.isArray(previous) ? previous.filter((entry) => entry?.pattern !== pattern) : [];
    templates[operation] = {
      ...template,
      performance: {
        ...template.performance,
        profiled_at: report.profiled_at,
        target: `${report.target_app}, ${report.target_os}`,
        viable_pattern: recommendation.pattern_viable ? pattern ?? "custom" : null,
        eliminated_patterns: [...alternatives, ...report.eliminated_alternatives],
        scaling: Object.fromEntries(report.results.map((r) => [`${r.scale}_items`,
          r.status === "ok" ? `${r.latency_ms} ms` : r.status])),
        failure_threshold: report.failure_threshold,
        recommendation,
      },
    };
  }
  return { ...doc, templates };
}
