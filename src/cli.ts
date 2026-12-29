#!/usr/bin/env node
import { parseArgs } from "./shared.js";
import { interrogateServer, loadConfig, persistBundle } from "./interrogate.js";

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const configPath = args.config;
  const outDir = args.out;

  if (!configPath || !outDir) {
    throw new Error("Usage: mcpaql-interrogate --config <server-config.json> --out <directory>");
  }

  const config = await loadConfig(configPath);
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (config.transport.type === "stdio") {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }
  const bundle = await interrogateServer(config, controller.signal).finally(() => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  });
  await persistBundle(bundle, outDir);

  console.log(
    JSON.stringify(
      {
        out_dir: outDir,
        tool_count: bundle.normalized_bundle.operations.length,
        warning_count: bundle.normalized_bundle.warnings.length,
        footprint: bundle.raw_capture.footprint,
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
