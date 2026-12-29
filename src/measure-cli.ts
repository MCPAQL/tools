#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { measureCatalogFootprint, parseCatalogText } from "./catalog-import.js";
import { parseArgs } from "./shared.js";

async function main(): Promise<void> {
  const { catalog } = parseArgs(process.argv.slice(2));
  if (!catalog) throw new Error("Usage: mcpaql-measure --catalog <tools.json>");
  const { tools, format } = parseCatalogText(await readFile(catalog));
  console.log(JSON.stringify(measureCatalogFootprint(tools, format), null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
