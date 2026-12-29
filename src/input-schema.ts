import type { DiscoveryParam } from "./types.js";

type Schema = Record<string, unknown>;

export interface InputSchema {
  $schema?: string;
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  $defs?: Record<string, Schema>;
  definitions?: Record<string, Schema>;
}

function isSchema(value: unknown): value is Schema {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Decode the URI fragment before splitting the pointer, then unescape each token exactly once.
function localTarget(root: InputSchema, ref: string) {
  if (!ref.startsWith("#")) return;
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    return;
  }
  if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) return;
  let target: unknown = root;
  for (const token of pointer.slice(1).split("/")) {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!target || typeof target !== "object" || !Object.hasOwn(target, key)) return;
    target = (target as Schema)[key];
  }
  if (!isSchema(target)) return;

  // Without an explicit dialect, use the conventional draft associated with the definitions key.
  const legacy = root.$schema
    ? /\/draft-0[467]\/schema#?$/.test(root.$schema)
    : pointer.startsWith("/definitions/");
  return { target, legacy };
}

type ParamSchema = Pick<DiscoveryParam, "type" | "description" | "default" | "minimum" | "maximum" | "enum" | "pattern" | "format">;

/** Project the constraints representable in a discovery parameter. Keep the original schema in raw_capture. */
export function resolveParamSchema(entry: Schema, root: InputSchema): ParamSchema {
  const result: Partial<ParamSchema> = {};
  const patterns = new Set<string>();
  const seen = new Set<Schema>();

  function visit(schema: Schema, depth: number): void {
    // Shared targets and cycles can occur through composition as well as direct reference chains.
    if (depth > 64 || seen.has(schema)) return;
    seen.add(schema);
    if (typeof schema.$ref === "string") {
      const resolved = localTarget(root, schema.$ref);
      if (resolved) {
        visit(resolved.target, depth + 1);
        if (resolved.legacy) return;
      }
    }

    if (Array.isArray(schema.allOf)) {
      for (const branch of schema.allOf) {
        if (isSchema(branch)) visit(branch, depth + 1);
      }
    }
    // Pydantic wraps nullable fields in anyOf. Never select an arbitrary arm of a wider union.
    if (Array.isArray(schema.anyOf) && schema.anyOf.every(isSchema)) {
      const choices = schema.anyOf.filter((branch) => branch.type !== "null" && branch.type !== null);
      if (choices.length === 1) visit(choices[0], depth + 1);
    }

    // Local annotations take precedence, but a sibling cannot relax a referenced constraint.
    if (typeof schema.description === "string") result.description = schema.description;
    if (Object.hasOwn(schema, "default")) result.default = schema.default;
    if (typeof schema.type === "string" && !(result.type === "integer" && schema.type === "number")) {
      result.type = schema.type;
    }
    if (typeof schema.minimum === "number") result.minimum = Math.max(result.minimum ?? -Infinity, schema.minimum);
    if (typeof schema.maximum === "number") result.maximum = Math.min(result.maximum ?? Infinity, schema.maximum);
    if (Array.isArray(schema.enum)) {
      const values = schema.enum.filter((value): value is string => typeof value === "string");
      result.enum = result.enum ? result.enum.filter((value) => values.includes(value)) : values;
    }
    if (typeof schema.pattern === "string") patterns.add(schema.pattern);
    if (typeof schema.format === "string") result.format = schema.format;
  }

  visit(entry, 0);
  // JSON Schema patterns search anywhere in the string. Require each search to succeed independently.
  if (patterns.size === 1) result.pattern = [...patterns][0];
  if (patterns.size > 1) result.pattern = "^" + [...patterns].map((pattern) => `(?=[\\s\\S]*(?:${pattern}))`).join("");
  return { ...result, type: result.type ?? "object" };
}
