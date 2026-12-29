import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";

import type { ConformanceCheck, ConformanceReport } from "./types.js";
import { connectStdioAdapter } from "./adapter-client.js";
import { checkEndpointBinding, type CallOperation, type Envelope, type OperationRequest } from "./endpoint-binding.js";
import {
  firstTextContent,
  parseJsonText,
  READ_ENDPOINT_TOOL_NAME,
  SYNTHETIC_INTROSPECT_OPERATION,
  withTimeout,
} from "./shared.js";

const require = createRequire(import.meta.url);
const AjvCtor = require("ajv/dist/2020").default as new (options?: Record<string, unknown>) => {
  compile(schema: unknown): {
    (value: unknown): boolean;
    errors?: unknown[];
  };
  errorsText(errors?: unknown[] | null | undefined): string;
};
const addFormatsFn = require("ajv-formats").default as (ajv: {
  compile(schema: unknown): {
    (value: unknown): boolean;
    errors?: unknown[];
  };
}) => void;

function check(name: string, passed: boolean | null, detail: string): ConformanceCheck {
  if (passed === null) return { name, status: "na", passed, detail };
  return passed ? { name, status: "pass", passed, detail } : { name, status: "fail", passed, detail };
}

function report(checks: ConformanceCheck[]): ConformanceReport {
  const summary = {
    passed: checks.filter((item) => item.status === "pass").length,
    failed: checks.filter((item) => item.status === "fail").length,
    na: checks.filter((item) => item.status === "na").length,
  };
  return { passed: summary.failed === 0, summary, checks };
}

async function loadJson(filePath: string): Promise<unknown> {
  return parseJsonText(await readFile(filePath, "utf8"), `schema file '${filePath}'`);
}

export async function runConformanceValidation(options: {
  server: {
    command: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
  };
  schemaRoot: string;
}): Promise<ConformanceReport> {
  const inputSchema = await loadJson(`${options.schemaRoot}/operation-input.schema.json`);
  const resultSchema = await loadJson(`${options.schemaRoot}/operation-result.schema.json`);
  const introspectionSchema = await loadJson(`${options.schemaRoot}/introspection-response.schema.json`);

  // Scope schema IDs to this run so repeated validations can use the same schema root.
  const ajv = new AjvCtor({ allErrors: true, strict: false });
  addFormatsFn(ajv);
  const validateInput = ajv.compile(inputSchema);
  const validateResult = ajv.compile(resultSchema);
  const validateIntrospection = ajv.compile(introspectionSchema);

  const { client, transport } = await connectStdioAdapter(options.server);
  const checks: ConformanceCheck[] = [];
  const call: CallOperation = async (name, request) => {
    const label = `conformance ${request.operation} via ${name}`;
    const result = await withTimeout(client.callTool({ name, arguments: request }), undefined, label);
    return { payload: parseJsonText<Envelope>(firstTextContent(result), label), isError: result.isError === true };
  };

  try {
    const toolNames = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await withTimeout(client.listTools(cursor ? { cursor } : undefined), undefined, "conformance tools/list");
      for (const tool of page.tools) toolNames.add(tool.name);
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error("conformance tools/list repeated a pagination cursor.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    const hasRead = toolNames.has(READ_ENDPOINT_TOOL_NAME);
    checks.push(check("tool-registration", hasRead, `Registered tools: ${[...toolNames].join(", ")}`));

    let request: OperationRequest = { operation: SYNTHETIC_INTROSPECT_OPERATION, params: { query: "operations" } };
    let payload: Envelope | undefined;
    let failure: string | undefined;
    try {
      if (!hasRead) throw new Error("mcp_aql_read is not registered.");
      payload = (await call(READ_ENDPOINT_TOOL_NAME, request)).payload;
      // Some adapters list all operations by default and reject the query parameter.
      if (payload?.success === false && payload.error?.code === "VALIDATION_UNKNOWN_PARAM") {
        request = { ...request, params: {} };
        payload = (await call(READ_ENDPOINT_TOOL_NAME, request)).payload;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }

    checks.push(check(
      "operation-input-schema",
      validateInput(request),
      validateInput.errors ? ajv.errorsText(validateInput.errors) : "Request matches schema.",
    ));
    if (failure !== undefined) {
      checks.push(check("operation-result-schema", false, failure));
      checks.push(check("introspection-response-schema", false, "Could not read the introspection response."));
    } else {
      checks.push(check(
        "operation-result-schema",
        validateResult(payload),
        validateResult.errors ? ajv.errorsText(validateResult.errors) : "Response envelope matches schema.",
      ));
      checks.push(check(
        "introspection-response-schema",
        validateIntrospection(payload),
        validateIntrospection.errors ? ajv.errorsText(validateIntrospection.errors) : "Introspection response matches schema.",
      ));
    }

    const binding = await checkEndpointBinding(toolNames, payload, call);
    checks.push(check("endpoint-binding", binding.passed, binding.detail));
    return report(checks);
  } finally {
    await transport.close();
  }
}
