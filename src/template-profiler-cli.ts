#!/usr/bin/env node
/**
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import { parseJsonText, writeJsonFile } from "./shared.js";
import type { TemplateOverridesDocument } from "./template-generator.js";
import {
  attachPerformanceMetadata, profileTemplates, validateProfileOptions, type ScriptExecutor,
} from "./template-profiler.js";

const SWITCHES = ["--all", "--no-warmup", "--continue-on-timeout"];
const VALUES = [
  "--template", "--operation", "--scales", "--timeout", "--app", "--param",
  "--account", "--mailbox", "--out", "--write-metadata",
];

function positiveInteger(value: string, flag: string) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`Expected a positive integer for ${flag}.`);
  }
  return Number(value);
}

export function parseProfilerArgs(argv: string[]) {
  const flags = new Map<string, string>();
  const params = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flags.has(flag) && flag !== "--param") throw new Error(`Duplicate argument ${flag}.`);
    if (SWITCHES.includes(flag)) {
      flags.set(flag, "");
      continue;
    }
    if (!VALUES.includes(flag)) throw new Error(`Unknown argument '${flag}'.`);
    const value = argv[++i];
    if (!value?.trim() || value.startsWith("-")) throw new Error(`Missing value for ${flag}.`);
    flags.set(flag, value);
    if (flag === "--param" || flag === "--account" || flag === "--mailbox") {
      const entry = flag === "--param" ? value : `${flag.slice(2)}=${value}`;
      const match = /^([a-zA-Z_]\w*)=([\s\S]+)$/.exec(entry);
      if (!match || !match[2].trim()) throw new Error("Expected --param key=value.");
      const [, key, text] = match;
      if (params.has(key)) throw new Error(`Duplicate parameter '${key}'.`);
      params.set(key, text);
    }
  }
  const template = flags.get("--template");
  const operation = flags.get("--operation");
  if (!template || Boolean(operation) === flags.has("--all")) {
    throw new Error("Usage: mcpaql-profile-template --template <path> (--operation <name> | --all) [options]");
  }
  const out = flags.get("--out");
  const metadata = flags.get("--write-metadata");
  if (out && (path.resolve(out) === path.resolve(template) || (metadata && path.resolve(out) === path.resolve(metadata)))) {
    throw new Error("--out must be distinct from --template and --write-metadata.");
  }
  const timeout = flags.get("--timeout");
  const options = {
    operation, app: flags.get("--app"), params: Object.fromEntries(params),
    scales: flags.get("--scales")?.split(",").map((value) => positiveInteger(value, "--scales")),
    timeoutMs: timeout ? positiveInteger(timeout, "--timeout") : undefined,
    warmup: !flags.has("--no-warmup"), continueOnTimeout: flags.has("--continue-on-timeout"),
  };
  validateProfileOptions(options);
  return { template, out, metadata, options };
}

export async function runProfilerCli(argv: string[], executor?: ScriptExecutor): Promise<void> {
  const { template, out, metadata, options } = parseProfilerArgs(argv);
  const doc = parseJsonText<TemplateOverridesDocument>(await readFile(template, "utf8"), template);
  const reports = await profileTemplates(doc, { ...options, executor });
  const output = options.operation ? reports[0] : reports;
  if (metadata) await writeJsonFile(metadata, attachPerformanceMetadata(doc, reports));
  if (out) await writeJsonFile(out, output);
  else console.log(JSON.stringify(output, null, 2));
}

if (import.meta.main) {
  runProfilerCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
