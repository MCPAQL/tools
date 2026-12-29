/**
 * Native JavaScript for Automation overrides for sdef class members.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
  classifyPropertyAccess,
  describeElement,
  indexSdefClasses,
  mapSdefTypeToJsonType,
  type SdefClass,
  type SdefParseResult,
} from "./sdef-parser.js";
import { normalizeSnakeCase } from "./shared.js";

// The subset of @mcpaql/adapter-generator-core's native template contract
// emitted here. The adapter derives requiredness from optional/default.
export interface TemplateParamDef {
  type: "text" | "integer" | "boolean" | "real";
  optional?: boolean;
  default?: unknown;
  description?: string;
}

export interface TemplateOverride {
  language: "JavaScript";
  script: string;
  params: Record<string, TemplateParamDef>;
  endpoint: "READ" | "UPDATE";
  description: string;
  performance?: Record<string, unknown>;
}

export interface TemplateOverridesDocument {
  schema_version: "1.0.0-draft";
  templates: Record<string, TemplateOverride>;
}

function accessor(term: string): string {
  const name = normalizeSnakeCase(term).replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(name) || ["constructor", "prototype", "whose"].includes(name)) {
    throw new Error(`Unsupported JXA accessor for '${term}'.`);
  }
  return name;
}

interface Target {
  expression: string;
  params: Record<string, TemplateParamDef>;
}

function indexedTarget(parent: Target, cls: SdefClass): Target {
  const index = `${normalizeSnakeCase(cls.name)}_index`;
  if (!/^[a-z]/.test(index) || Object.hasOwn(parent.params, index)) {
    throw new Error(`Invalid or ambiguous class index '${index}'.`);
  }
  return {
    expression: `${parent.expression}.${accessor(cls.plural)}[{{${index}}}]`,
    params: {
      ...parent.params,
      [index]: { type: "integer", description: `Zero-based index of the ${cls.name}.` },
    },
  };
}

/**
 * Visit children in declaration order, keeping the first path to each class.
 * For Mail this prefers account → mailbox over the later top-level mailbox.
 * Store the path before following any edges, including self-containment.
 */
function resolveTargets(classes: Map<string, SdefClass>): Map<string, Target> {
  const targets = new Map<string, Target>();
  const app: Target = { expression: "app", params: {} };

  function visit(root: string, start: Target) {
    const stack = [{ key: root, target: start }];
    while (stack.length) {
      const { key, target } = stack.pop()!;
      const cls = classes.get(key);
      if (!cls || targets.has(key)) continue;
      targets.set(key, target);
      for (let i = cls.elements.length - 1; i >= 0; i--) {
        const element = cls.elements[i];
        const childKey = element.type.toLowerCase();
        const child = classes.get(childKey);
        if (element.access !== "w" && child && !targets.has(childKey)) {
          stack.push({ key: childKey, target: indexedTarget(target, child) });
        }
      }
    }
  }

  visit("application", app);
  // Some objects are only reachable through a property, e.g. Mail's rich
  // text via message.content. Iterate newly discovered targets as well.
  for (const [key, target] of targets) {
    for (const prop of classes.get(key)!.properties) {
      const type = prop.type.toLowerCase();
      if (prop.access !== "w" && classes.has(type) && !targets.has(type)) {
        visit(type, { expression: `${target.expression}.${accessor(prop.name)}`, params: target.params });
      }
    }
  }

  // Partial dictionaries can omit application or contain disconnected cycles.
  const children = new Set<string>();
  for (const [key, cls] of classes) {
    for (const element of cls.elements) {
      const child = element.type.toLowerCase();
      if (element.access !== "w" && key !== child) children.add(child);
    }
  }
  const roots = [...classes.keys()].filter((key) => !children.has(key));
  for (const key of [...roots, ...classes.keys()]) {
    if (!targets.has(key)) visit(key, indexedTarget(app, classes.get(key)!));
  }
  return targets;
}

function writeValue(sdefType: string): { param: TemplateParamDef; conversion?: string } {
  const type = mapSdefTypeToJsonType(sdefType);
  switch (type) {
    case "boolean":
    case "integer":
      return { param: { type } };
    case "number":
      return { param: { type: "real" } };
    case "array":
    case "object": {
      const invalid = type === "array"
        ? "!Array.isArray(value)"
        : "!value || typeof value !== 'object' || Array.isArray(value)";
      return {
        param: { type: "text", description: `JSON ${type} encoded as text.` },
        conversion: `value = JSON.parse(value);\nif (${invalid}) throw new Error('Expected JSON ${type}');`,
      };
    }
    default:
      if (sdefType.toLowerCase() === "date") {
        return {
          param: { type: "text", description: "ISO 8601 date or timestamp." },
          conversion: "value = new Date(value);\nif (isNaN(value.getTime())) throw new Error('Invalid date');",
        };
      }
      return { param: { type: "text" } };
  }
}

// Keep listings small. Never request whole property records, message bodies
// or credentials. Even an opaque element can be addressed by its returned index.
const SUMMARY_FIELDS = new Set(["id", "name", "title", "subject", "unreadCount"]);

function listing(collection: string, child?: SdefClass): string {
  const fields = ["index: i"];
  for (const prop of child?.properties ?? []) {
    if (prop.access === "w") continue;
    const name = accessor(prop.name);
    if (SUMMARY_FIELDS.has(name)) fields.push(`${name}: items[i].${name}()`);
  }
  return [
    `var items = ${collection};`,
    "var limit = {{limit}};",
    "var result = [];",
    "for (var i = 0; i < Math.min(items.length, limit); i++) {",
    ...(fields.length === 1 ? ["  if (!items[i].exists()) continue;"] : []),
    `  result.push({ ${fields.join(", ")} });`,
    "}",
    "JSON.stringify(result);",
  ].join("\n");
}

export function generateTemplates(sdef: SdefParseResult): TemplateOverridesDocument {
  const classes = indexSdefClasses(sdef);
  const targets = resolveTargets(classes);
  const templates: Record<string, TemplateOverride> = {};
  // A dictionary title is data, even when it contains a template token.
  const application = JSON.stringify(sdef.application).replaceAll("{", "\\u007b");
  const init = `var app = Application(${application});`;

  for (const suite of sdef.suites) {
    for (const cls of suite.classes) {
      const { expression, params } = targets.get(cls.name.toLowerCase())!;
      for (const prop of cls.properties) {
        const { readOp, writeOp } = classifyPropertyAccess(cls.name, prop);
        const member = `${expression}.${accessor(prop.name)}`;
        if (readOp) {
          templates[readOp.operation_name] = {
            language: "JavaScript",
            endpoint: "READ",
            description: readOp.description,
            params,
            script: `${init}\nJSON.stringify(${member}());`,
          };
        }
        if (writeOp) {
          const { param, conversion } = writeValue(prop.type);
          // Keep value last in params, after integer selectors, so sequential
          // interpolation cannot substitute a {{token}} introduced by user text.
          // Templates require literal replacement, e.g. replaceAll(token, () => literal),
          // to preserve $&, $$, $` and $' verbatim (MCPAQL/adapter-generator#77).
          templates[writeOp.operation_name] = {
            language: "JavaScript",
            endpoint: "UPDATE",
            description: writeOp.description,
            params: { ...params, value: param },
            script: [
              "var value = {{value}};",
              ...(conversion ? [conversion] : []),
              init,
              `${member} = value;`,
              "JSON.stringify({ success: true });",
            ].join("\n"),
          };
        }
      }

      for (const element of cls.elements) {
        if (element.access === "w") continue;
        const { operationName, plural, child } = describeElement(classes, cls, element);
        templates[operationName] = {
          language: "JavaScript",
          endpoint: "READ",
          description: `List ${element.type} elements of ${cls.name}.`,
          params: { ...params, limit: { type: "integer", default: 50 } },
          script: `${init}\n${listing(`${expression}.${accessor(plural)}`, child)}`,
        };
      }
    }
  }

  return { schema_version: "1.0.0-draft", templates };
}
