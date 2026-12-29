#!/usr/bin/env node
/**
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { readFile } from "node:fs/promises";

import { designOperations } from "./operation-designer.js";
import { parseSdefFile, type SdefClass, type SdefCommand, type SdefParseResult } from "./sdef-parser.js";
import { parseJsonText, writeJsonFile } from "./shared.js";

function parsePaths(argv: string[]) {
  const paths = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!["--sdef", "--sdef-parsed", "--out"].includes(flag)) throw new Error(`Unknown argument '${flag}'.`);
    if (paths.has(flag)) throw new Error(`Duplicate argument ${flag}.`);
    const value = argv[i + 1];
    if (!value?.trim() || value.startsWith("-")) throw new Error(`Missing value for ${flag}.`);
    paths.set(flag, value);
  }
  const parsed = paths.get("--sdef-parsed");
  const xml = paths.get("--sdef");
  if (Boolean(parsed) === Boolean(xml)) {
    throw new Error("Usage: mcpaql-design-operations (--sdef-parsed <path.json> | --sdef <path.sdef>) [--out <path>]");
  }
  return { parsed, xml, out: paths.get("--out") };
}

function validClass(cls: SdefClass): boolean {
  return typeof cls?.name === "string" && (!cls.plural || typeof cls.plural === "string")
    && Array.isArray(cls.properties) && cls.properties.every((p) =>
      typeof p?.name === "string" && typeof p.type === "string" && ["r", "w", "rw"].includes(p.access))
    && Array.isArray(cls.elements) && cls.elements.every((e) =>
      typeof e?.type === "string" && ["r", "w", "rw"].includes(e.access));
}

function validCommand(cmd: SdefCommand): boolean {
  return typeof cmd?.name === "string" && (!cmd.directParameter || typeof cmd.directParameter.type === "string")
    && (!cmd.result || typeof cmd.result.type === "string")
    && Array.isArray(cmd.parameters) && cmd.parameters.every((p) =>
      typeof p?.name === "string" && typeof p.type === "string");
}

async function readParsed(file: string): Promise<SdefParseResult> {
  const sdef = parseJsonText<SdefParseResult>(await readFile(file, "utf8"), file);
  if (typeof sdef?.application !== "string" || !Array.isArray(sdef.suites) || !sdef.suites.every((suite) =>
    Array.isArray(suite?.classes) && suite.classes.every(validClass) &&
    Array.isArray(suite.commands) && suite.commands.every(validCommand)
  )) {
    throw new Error(`Expected a parsed sdef dictionary in ${file}.`);
  }
  return sdef;
}

async function main(): Promise<void> {
  const { parsed, xml, out } = parsePaths(process.argv.slice(2));
  const sdef = parsed ? await readParsed(parsed) : await parseSdefFile(xml!);
  const design = designOperations(sdef);
  if (out) await writeJsonFile(out, design);
  else console.log(JSON.stringify(design, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
