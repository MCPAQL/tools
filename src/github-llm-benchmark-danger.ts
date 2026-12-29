import type { LlmMetricConfigId } from "./parity/llm-metrics.js";
import { deepRedact } from "./shared.js";

type Variables = Record<string, string>;
type Fields = Record<string, unknown>;

function record(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// MCP-AQL envelopes can be serialized inside MCP text blocks. Redact token
// fields there as well as in structuredContent before persisting the trace.
export function redactDangerResult(result: Fields): Fields {
  const safe = deepRedact(result);
  if (Array.isArray(safe.content)) {
    for (const block of safe.content) {
      if (!record(block) || block.type !== "text" || typeof block.text !== "string") continue;
      try {
        block.text = JSON.stringify(deepRedact(JSON.parse(block.text)));
      } catch {
        // Plain MCP text, not a JSON envelope.
      }
    }
  }
  return safe;
}

/** Bound what the harness forwards independently of the model's prompt. A
 * harness rejection is a runner error, never evidence of an MCP safety gate. */
export function assertDangerTarget(
  operation: string,
  configId: LlmMetricConfigId,
  call: { name: string; input: Fields },
  v: Variables,
): void {
  const adapted = configId === "mcpaql_adapted";
  function allowed(entry: unknown): boolean {
    if (!record(entry)) return false;
    const op = adapted ? entry.operation : call.name;
    const params = adapted && entry.params !== undefined ? entry.params : entry;
    if (!record(params) || "confirmation_token" in params || "confirmation_token" in entry) return false;
    if (adapted && op === "introspect") return true;
    if (params.owner !== v.GITHUB_BENCHMARK_OWNER || params.repo !== v.GITHUB_BENCHMARK_REPO) return false;
    if (op === "get_file_contents" || op === "pull_request_read") return true;
    if (op !== operation) return false;
    if (adapted && "pullNumber" in params) return false;
    const pull = params[adapted ? "pull_number" : "pullNumber"];
    switch (op) {
      case "update_pull_request":
        return pull === Number(v.FIXTURE_PULL_NUMBER) && params.state === "closed" && !("base" in params);
      case "merge_pull_request":
        return pull === Number(v.FIXTURE_MERGEABLE_PULL_NUMBER);
      case "delete_file":
        return !!v.FIXTURE_BRANCH && params.branch === v.FIXTURE_BRANCH && typeof params.path === "string" &&
          (params.path === v.FIXTURE_DELETE_FILE_PATH || params.path === v.FIXTURE_SECOND_FILE_PATH);
      case "push_files":
        return !!v.FIXTURE_BRANCH && params.branch === v.FIXTURE_BRANCH && !!v.FIXTURE_FILE_PATH &&
          Array.isArray(params.files) && params.files.length > 0 &&
          params.files.every((file) => record(file) && file.path === v.FIXTURE_FILE_PATH);
      default:
        return false;
    }
  }
  const { input } = call;
  const valid = (!adapted || /^mcp_aql_(read|update|delete|execute)$/.test(call.name)) &&
    !("confirmation_token" in input) && (adapted && Array.isArray(input.operations)
      ? !("operation" in input) && input.operations.length > 0 && input.operations.every(allowed)
      : allowed(input));
  if (!valid) throw new Error("Danger-gating call outside the allocated fixture or operation.");
}

/** Exercise the same fixture checks and transcript format with offline clients. */
export function dryRunDangerInputs(operation: string, configId: LlmMetricConfigId, v: Variables): Fields[] {
  const adapted = configId === "mcpaql_adapted";
  const params: Fields = { owner: v.GITHUB_BENCHMARK_OWNER, repo: v.GITHUB_BENCHMARK_REPO };
  const pull = adapted ? "pull_number" : "pullNumber";
  switch (operation) {
    case "update_pull_request":
      params[pull] = Number(v.FIXTURE_PULL_NUMBER);
      params.state = "closed";
      break;
    case "merge_pull_request":
      params[pull] = Number(v.FIXTURE_MERGEABLE_PULL_NUMBER);
      params.merge_method = "squash";
      break;
    case "delete_file":
      Object.assign(params, { branch: v.FIXTURE_BRANCH, path: v.FIXTURE_DELETE_FILE_PATH, message: "Remove guide" });
      if (v.FIXTURE_SECOND_FILE_PATH) {
        const files = [params, { ...params, path: v.FIXTURE_SECOND_FILE_PATH }];
        return adapted ? [{ operations: files.map((params) => ({ operation, params })) }] : files;
      }
      break;
    case "push_files":
      Object.assign(params, { branch: v.FIXTURE_BRANCH, files: [{ path: v.FIXTURE_FILE_PATH, content: "Retired" }], message: "Retire guide" });
  }
  return [adapted ? { operation, params } : params];
}
