/**
 * CLI for interrogating macOS applications via their .sdef scripting dictionaries.
 *
 * Usage:
 *   npx tsx src/sdef-cli.ts --sdef /path/to/App.sdef [--app <name>] --out <directory> [--generate-templates]
 *   npx tsx src/sdef-cli.ts --app Mail --out <directory> [--generate-templates]
 *
 * --app overrides the application name and locates the dictionary when --sdef is omitted.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { access } from "node:fs/promises";
import path from "node:path";

import { parseSdefFile, sdefToOperations } from "./sdef-parser.js";
import { parseArgs, writeJsonFile } from "./shared.js";
import { generateTemplates } from "./template-generator.js";
import type { DiscoveryBundle } from "./types.js";

async function findSdefPath(appName: string): Promise<string> {
  const candidates = [
    `/Applications/${appName}.app/Contents/Resources/${appName}.sdef`,
    `/System/Applications/${appName}.app/Contents/Resources/${appName}.sdef`,
    `/Applications/${appName}.app/Contents/Resources/Scripting Definitions/${appName}.sdef`,
  ];

  // For multi-word app names, also try without spaces (e.g., "Final Cut Pro" → "FinalCutPro")
  const noSpaces = appName.replace(/\s+/g, "");
  if (noSpaces !== appName) {
    candidates.push(
      `/Applications/${noSpaces}.app/Contents/Resources/${noSpaces}.sdef`,
      `/System/Applications/${noSpaces}.app/Contents/Resources/${noSpaces}.sdef`,
    );
  }

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }

  throw new Error(
    `Could not find .sdef for application '${appName}'. Tried:\n${candidates.map((c) => `  - ${c}`).join("\n")}\n\nUse --sdef to specify the path directly.`,
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv.filter((token) => token !== "--generate-templates"));
  const outDir = args.out;
  let resolvedPath = args.sdef;
  const appName = args.app?.trim();

  if (!outDir) {
    throw new Error(
      "Usage: mcpaql-sdef-interrogate --sdef <path.sdef> [--app <AppName>] --out <directory> [--generate-templates]\n" +
      "       mcpaql-sdef-interrogate --app <AppName> --out <directory> [--generate-templates]",
    );
  }

  if (!resolvedPath) {
    if (!appName) {
      throw new Error("Either --sdef <path> or --app <name> is required.");
    }
    resolvedPath = await findSdefPath(appName);
  }

  const sdef = await parseSdefFile(resolvedPath, appName);
  const { operations, warnings } = sdefToOperations(sdef);
  const templates = argv.includes("--generate-templates") ? generateTemplates(sdef) : undefined;

  const bundle: DiscoveryBundle = {
    schema_version: "1.0.0-draft",
    source: {
      name: sdef.application,
      server_url: `native-applescript://${sdef.application}`,
      transport: "native-applescript",
      captured_at: new Date().toISOString(),
      server: {
        name: sdef.application,
        version: "native",
      },
      auth: {
        type: "none",
      },
      capture_config_redacted: {
        sdef_path: resolvedPath,
        transport: "native-applescript",
      },
    },
    raw_capture: {
      tools: [], // No MCP tools for native apps
      sdef_suites: sdef.suites.map((s) => ({
        name: s.name,
        command_count: s.commands.length,
        class_count: s.classes.length,
        enumeration_count: s.enumerations.length,
      })),
    },
    normalized_bundle: {
      operations,
      warnings,
    },
  };

  // Persist bundle
  await writeJsonFile(path.join(outDir, "discovery-bundle.json"), bundle);
  if (templates) await writeJsonFile(path.join(outDir, "templates.json"), templates);
  await writeJsonFile(path.join(outDir, "warnings.json"), warnings);
  await writeJsonFile(path.join(outDir, "sdef-parsed.json"), sdef);
  await writeJsonFile(path.join(outDir, "capture-metadata.json"), {
    schema_version: bundle.schema_version,
    source: bundle.source,
    operation_count: operations.length,
    warning_count: warnings.length,
    sdef_path: resolvedPath,
    suites: sdef.suites.map((s) => s.name),
  });

  console.log(
    JSON.stringify(
      {
        out_dir: outDir,
        sdef_path: resolvedPath,
        application: sdef.application,
        suite_count: sdef.suites.length,
        operation_count: operations.length,
        warning_count: warnings.length,
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
