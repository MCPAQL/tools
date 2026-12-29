/**
 * Offline suggestions for a domain-oriented surface over sdef discovery.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
  classifyPropertyAccess,
  describeElement,
  indexSdefClasses,
  mapSdefTypeToJsonType,
  type SdefClass,
  type SdefCommand,
  type SdefParseResult,
  type SdefProperty,
} from "./sdef-parser.js";
import { normalizeSnakeCase } from "./shared.js";
import type { DiscoveryParam } from "./types.js";

type Param = Pick<DiscoveryParam, "name" | "type" | "required" | "default" | "format">;

interface Proposal {
  name: string;
  class_name: string;
  params: Param[];
  /** Names in the original discovery bundle, before composition or renaming. */
  source_operations: string[];
}

export type ProposedOperation = Proposal & (
  | { kind: "get" | "summary"; endpoint: "READ"; properties: string[] }
  | { kind: "list"; endpoint: "READ"; parent_class: string; properties: string[] }
  | { kind: "recent"; endpoint: "READ"; parent_class: string; properties: string[]; date_property: string }
  | { kind: "workflow"; endpoint: "EXECUTE" | "DELETE"; command: string }
);

type Reasons = Record<string, string>;

export interface OperationDesign {
  core_classes: string[];
  excluded_classes: string[];
  proposed_operations: ProposedOperation[];
  curation: {
    schema_version: "1.0.0-draft";
    mode: "include";
    operations: string[];
    rationale: Reasons;
  };
  rationale: { classes: Reasons; operations: Reasons };
}

const FORMATTING = new Set(["rich_text", "paragraph", "word", "character", "attribute_run"]);
const UI = new Set(["window", "viewer", "message_viewer"]);
const DOCUMENT_STATE = new Set(["name", "id", "file", "path", "modified", "visible", "bounds", "index"]);
const SUMMARY_LIMIT = 5;
const SUMMARY_KEYS = [
  "id", "name", "title", "subject", "sender", "date_received", "read_status", "date_sent",
  "date", "status", "unread_count", "enabled", "address", "full_name",
];

function isDate(prop: SdefProperty): boolean {
  return prop.type.toLowerCase() === "date";
}

function dateNamed(prop: SdefProperty): boolean {
  return /(^|_)date(_|$)/.test(normalizeSnakeCase(prop.name));
}

function dateField(fields: SdefProperty[]): SdefProperty | undefined {
  return fields.find(isDate) ?? fields.find(dateNamed);
}

// Prefer identifiers and short labels, then any remaining date or status.
function summaryRank(field: SdefProperty): number {
  const key = normalizeSnakeCase(field.name);
  const rank = SUMMARY_KEYS.indexOf(key);
  if (rank >= 0) return rank;
  return isDate(field) || dateNamed(field) || key.endsWith("_status") ? SUMMARY_KEYS.length : -1;
}

function summary(fields: SdefProperty[]): SdefProperty[] {
  const selected = fields.filter((field) => summaryRank(field) >= 0);
  selected.sort((a, b) => summaryRank(a) - summaryRank(b));
  return selected.length ? selected.slice(0, SUMMARY_LIMIT) : fields.slice(0, 3);
}

function commandClass(classes: Map<string, SdefClass>, type?: string): SdefClass | undefined {
  return type ? classes.get(type.trim().toLowerCase().replace(/^list of /, "")) : undefined;
}

function internalReason(cls: SdefClass, parents: SdefClass[]): string | undefined {
  const name = normalizeSnakeCase(cls.name);
  if (FORMATTING.has(name)) return "Text formatting internals.";
  // A bare attachment may belong to a domain object or solely to styled text.
  if (name === "attachment" && parents.length && parents.every((p) => FORMATTING.has(normalizeSnakeCase(p.name)))) {
    return "Inline text attachment used only by formatting classes.";
  }
  if (UI.has(name)) return "Window or viewer state.";
  if (name === "document" && cls.properties.every((p) => DOCUMENT_STATE.has(normalizeSnakeCase(p.name)))
    && cls.elements.every((e) => UI.has(normalizeSnakeCase(e.type)))) {
    return "Document only exposes window or file state.";
  }
  if (/\b(deprecated|do not use)\b/i.test(cls.description)) return "Deprecated in the dictionary.";
}

function classifyClasses(classes: Map<string, SdefClass>, commands: SdefCommand[]) {
  const application = classes.get("application");
  const parents = new Map<SdefClass, SdefClass[]>();
  for (const parent of classes.values()) {
    for (const element of parent.elements) {
      const child = classes.get(element.type.toLowerCase());
      if (child && child !== parent && element.access !== "w") {
        const incoming = parents.get(child) ?? [];
        incoming.push(parent);
        parents.set(child, incoming);
      }
    }
  }
  const references = new Map<SdefClass, string>();
  for (const cmd of commands) {
    for (const param of [cmd.directParameter, ...cmd.parameters, cmd.result]) {
      const cls = commandClass(classes, param?.type);
      if (cls && !references.has(cls)) references.set(cls, cmd.name);
    }
  }

  const excluded = new Map<SdefClass, string>();
  const core = new Map<SdefClass, string>();
  for (const cls of classes.values()) {
    if (cls === application) continue;
    const reason = internalReason(cls, parents.get(cls) ?? []);
    if (reason) excluded.set(cls, reason);
  }

  // Consider relationships only after removing UI and formatting edges. Every
  // remaining container is a root for its children, even in partial dictionaries.
  for (const cls of classes.values()) {
    if (cls === application || excluded.has(cls)) continue;
    const incoming = (parents.get(cls) ?? []).filter((p) => !excluded.has(p));
    const command = references.get(cls);
    const child = cls.elements.find((e) => {
      const target = classes.get(e.type.toLowerCase());
      return e.access !== "w" && target && target !== application && !excluded.has(target);
    });
    // Collapse sibling specializations such as "cc recipient" under "recipient"
    // when they have no identity, command or children of their own.
    const base = incoming.flatMap((p) => p.elements).find((e) => {
      const sibling = classes.get(e.type.toLowerCase());
      return e.access !== "w" && sibling && !excluded.has(sibling)
        && cls.name.toLowerCase().endsWith(" " + e.type.toLowerCase());
    });
    if (command) {
      core.set(cls, `Referenced by command '${command}'.`);
    } else if (child) {
      core.set(cls, `Contains ${child.type} and declares ${cls.properties.length} properties.`);
    } else if (base && !cls.properties.some((p) => p.access !== "w" && summaryRank(p) >= 0)) {
      excluded.set(cls, `Specialization of sibling '${base.type}' without independent identity.`);
    } else if (application && incoming.includes(application)) {
      core.set(cls, "Top-level application collection.");
    } else if (incoming.length) {
      core.set(cls, `Element of ${incoming[0].name}.`);
    } else if (cls.properties.length >= 3) {
      core.set(cls, `Standalone record with ${cls.properties.length} properties.`);
    } else {
      excluded.set(cls, "Few properties and no domain relationships or command references.");
    }
  }
  return { application, core, excluded };
}

function specifier(cls: SdefClass): Param {
  return { name: `${normalizeSnakeCase(cls.name)}_specifier`, type: "string", required: true };
}

// Standard Suite's move often takes a generic specifier. Prefer a child of
// the declared destination, then a dated collection, then a nested collection.
function inferMoveTarget(
  destination: SdefClass | undefined,
  classes: Map<string, SdefClass>,
  readable: Map<SdefClass, SdefProperty[]>,
): SdefClass | undefined {
  const candidates = new Set<SdefClass>();
  for (const parent of [...readable.keys(), classes.get("application")]) {
    if (!parent || (destination && parent !== destination)) continue;
    for (const element of parent.elements) {
      const child = classes.get(element.type.toLowerCase());
      if (element.access !== "w" && child && child !== parent && readable.has(child)) candidates.add(child);
    }
  }
  return [...candidates].find((cls) => dateField(readable.get(cls)!)) ?? candidates.values().next().value;
}

function workflow(
  command: SdefCommand,
  classes: Map<string, SdefClass>,
  readable: Map<SdefClass, SdefProperty[]>,
): { operation: ProposedOperation; reason: string } | undefined {
  const verb = normalizeSnakeCase(command.name);
  if (!["send", "reply", "forward", "move", "delete", "remove"].includes(verb)) return;
  const destination = verb === "move"
    ? command.parameters.find((p) => /^(to|destination|into)$/i.test(p.name))
    : undefined;
  const source = command.directParameter ? undefined : command.parameters.find((p) =>
    p !== destination && (/^(source|from|target|object|item)$/i.test(p.name)
      || normalizeSnakeCase(p.name) === normalizeSnakeCase(p.type)));
  const type = command.directParameter?.type ?? source?.type;
  const declared = commandClass(classes, type);
  let target = declared;
  if (!target && (!type || /^(specifier|any|object)$/i.test(type))) {
    if (verb === "move") target = inferMoveTarget(commandClass(classes, destination?.type), classes, readable);
    if (verb === "send") target = classes.get("outgoing message") ?? classes.get("email") ?? classes.get("message");
    if (verb === "reply" || verb === "forward") target = classes.get("message");
  }
  if (!target || !readable.has(target)) return;

  const noun = normalizeSnakeCase(target.name);
  const compose = verb === "send" && (noun === "outgoing_message" || noun === "email");
  const name = compose ? "send_email" : verb === "reply" ? `reply_to_${noun}` : `${verb}_${noun}`;
  const params: Param[] = [];
  let reason = `Use the '${command.name}' command on ${target.name}.`;
  if (verb === "move") {
    params.push({ name: "source", type: "string", required: true });
    params.push({ name: "destination", type: "string", required: true });
    if (!declared) reason = `Inferred ${target.name} for generic move from readable collections, preferring dated elements.`;
  } else if (compose) {
    params.push({ name: "to", type: "array", required: true });
    params.push({ name: "subject", type: "string", required: true });
    params.push({ name: "content", type: "string", required: true });
    reason = `Create a new ${target.name} and send it.`;
  } else {
    params.push(specifier(target));
  }
  for (const p of command.parameters) {
    if (p === destination || p === source) continue;
    const key = normalizeSnakeCase(p.name);
    if (key && !params.some((param) => param.name === key)) {
      params.push({ name: key, type: mapSdefTypeToJsonType(p.type), required: !p.optional });
    }
  }
  return {
    operation: {
      name, kind: "workflow", class_name: target.name, command: command.name, params,
      endpoint: verb === "delete" || verb === "remove" ? "DELETE" : "EXECUTE",
      source_operations: [verb],
    },
    reason,
  };
}

/** Preserve dictionary order and use a single proposal per normalized name. */
export function designOperations(sdef: SdefParseResult): OperationDesign {
  const classes = indexSdefClasses(sdef);
  const commands = sdef.suites.flatMap((suite) => suite.commands);
  const { application, core, excluded } = classifyClasses(classes, commands);
  const classReasons = new Map<string, string>();
  const reasons = new Map<string, string>();
  const proposals = new Map<string, ProposedOperation>();
  const readable = new Map<SdefClass, SdefProperty[]>();

  function omit(name: string, reason: string) {
    if (!reasons.has(name)) reasons.set(name, `EXCLUDED: ${reason}`);
  }
  function propose(op: ProposedOperation, reason: string) {
    if (proposals.has(op.name)) return;
    proposals.set(op.name, op);
    reasons.set(op.name, reason);
  }

  for (const cls of classes.values()) {
    const exclusion = cls === application ? "Application is the collection root." : excluded.get(cls);
    classReasons.set(cls.name, core.get(cls) ?? exclusion!);
    const name = `get_${normalizeSnakeCase(cls.name)}`;
    const fields: SdefProperty[] = [];
    const sources = new Map<SdefProperty, string>();
    for (const prop of cls.properties) {
      const { readOp, writeOp } = classifyPropertyAccess(cls.name, prop);
      if (writeOp) omit(writeOp.operation_name, exclusion ?? "Standalone property write.");
      if (!readOp) continue;
      // Mail's password fields omit access="w" but explicitly forbid reads.
      if (prop.access === "rw" && /\b(?:can be set,? but not read|write[- ]only|cannot be read)\b/i.test(prop.description)) {
        omit(readOp.operation_name, "Dictionary describes this property as write-only.");
        continue;
      }
      omit(readOp.operation_name, exclusion ?? `Combined into ${name}.`);
      fields.push(prop);
      sources.set(prop, readOp.operation_name);
    }
    if (exclusion) continue;
    readable.set(cls, fields);
    if (!fields.length) {
      omit(name, "No readable properties.");
      continue;
    }
    function composite(kind: "get" | "summary", selected: SdefProperty[], reason: string) {
      propose({
        name: kind === "get" ? name : `${name}_summary`,
        kind, class_name: cls.name, endpoint: "READ", params: [specifier(cls)],
        properties: selected.map((p) => p.name),
        source_operations: selected.map((p) => sources.get(p)!),
      }, reason);
    }
    composite("get", fields, `All ${fields.length} readable properties of ${cls.name}.`);
    if (fields.length > SUMMARY_LIMIT) {
      const selected = summary(fields);
      composite("summary", selected, `Short view of ${cls.name} using ${selected.map((p) => p.name).join(", ")}.`);
    }
  }

  // The application wins for recent_* when multiple parents expose the same
  // collection. Otherwise the first readable core relationship wins.
  for (const parent of new Set([application, ...classes.values()])) {
    if (!parent) continue;
    for (const element of parent.elements) {
      const { child, plural, operationName } = describeElement(classes, parent, element);
      const exclusion = excluded.get(parent) ?? (child && excluded.get(child));
      if (exclusion || element.access === "w" || !child || !readable.has(child)) {
        omit(operationName, exclusion ?? (element.access === "w" ? "Write-only collection." : "No domain class."));
        continue;
      }
      const fields = readable.get(child)!;
      const topLevel = parent === application;
      const name = topLevel ? `list_${normalizeSnakeCase(plural)}` : operationName;
      const params: Param[] = topLevel ? [] : [specifier(parent)];
      params.push({ name: "limit", type: "integer", required: false, default: 50 });
      const list = {
        name, class_name: child.name, parent_class: parent.name, params,
        properties: summary(fields).map((p) => p.name), source_operations: [operationName],
      };
      if (topLevel) omit(operationName, `Exposed as ${name} at the application root.`);
      propose({ ...list, kind: "list", endpoint: "READ" }, `Bounded listing of ${plural} in ${parent.name}.`);
      const date = dateField(fields);
      if (date) {
        propose({
          ...list, name: `recent_${normalizeSnakeCase(plural)}`, kind: "recent", endpoint: "READ",
          date_property: date.name,
          params: [...params, { name: "cutoff", type: "string", format: "date-time", required: true }],
        }, `Filter ${name} by ${date.name} on or after the cutoff.`);
      }
    }
  }

  for (const command of commands) {
    const suggestion = workflow(command, classes, readable);
    const verb = normalizeSnakeCase(command.name);
    if (!suggestion) {
      omit(verb, "No supported workflow with a core target.");
      continue;
    }
    omit(verb, `Suggested as ${suggestion.operation.name}.`);
    propose(suggestion.operation, suggestion.reason);
  }

  const operations = Object.fromEntries(reasons);
  return {
    core_classes: [...core.keys()].map((cls) => cls.name),
    excluded_classes: [...excluded.keys()].map((cls) => cls.name),
    proposed_operations: [...proposals.values()],
    curation: {
      schema_version: "1.0.0-draft", mode: "include", operations: [...proposals.keys()], rationale: operations,
    },
    rationale: { classes: Object.fromEntries(classReasons), operations },
  };
}
