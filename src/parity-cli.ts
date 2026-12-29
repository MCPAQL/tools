// CLI: mcpaql-parity — run a parity suite against an MCPAQL adapter.
//
// Usage:
//   mcpaql-parity --suite ./path/to/suite.js --adapter ./path/to/adapter/dist/server.js \
//                 --report parity.json [--label X] [--timeout-ms 30000] [--max-total-timeout-ms N] [--no-teardown] \
//                 [--reuse-fixtures ./fixtures.json]

import {
  buildLlmMetricsReport,
  loadLlmMetricsInput,
  renderDangerGatingTable,
  runParitySuite,
  writeLlmMetricsMarkdownSummary,
  writeLlmMetricsReport,
  type Suite,
} from "./parity-runner.js";
import { pathToFileURL } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const USAGE = `Usage:
  mcpaql-parity --suite <module> --adapter <server.js> [options]
  mcpaql-parity --llm-metrics-input <json> [options]

Options:
  --report <path>           Write report JSON here. Default: parity-report.json
  --label <text>            Label written into the report
  --schema <path>           Override adapter schema.json path
  --provenance <path>       Override adapter provenance.json path
  --adapter-cwd <path>      Override adapter process working directory
  --timeout-ms <number>     Per-operation timeout, reset by progress. Default: 30000. Use 0 to disable
  --max-total-timeout-ms <number>
                            Cancel each call at this limit regardless of progress. Off by default.
  --reuse-fixtures <json>   Reuse fixture JSON instead of running setupFixtures()
  --llm-metrics-input <json>
                            Normalize captured LLM task metrics from this JSON file
  --llm-metrics-report <path>
                            Write normalized LLM metrics JSON here
  --llm-summary <path>      Write markdown summary for the LLM metrics report
  --danger-gating-summary <path>
                            Write just the induced-danger Markdown table from the metrics input
  --no-teardown             Leave newly-created fixtures in place for debugging
  --help                    Show this help
`;

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (p) return p.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return undefined;
}

function parseNumberArg(name: string): number | undefined {
  const value = arg(name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a finite number.`);
  return parsed;
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(USAGE);
    return;
  }

  const suitePath = arg("suite");
  const adapter = arg("adapter");
  const report = arg("report") ?? "parity-report.json";
  const label = arg("label");
  const schemaPath = arg("schema");
  const provenancePath = arg("provenance");
  const adapterCwd = arg("adapter-cwd");
  const timeoutMs = parseNumberArg("timeout-ms");
  const maxTotalTimeoutMs = parseNumberArg("max-total-timeout-ms");
  const reuseFixtures = arg("reuse-fixtures");
  const llmMetricsInputPath = arg("llm-metrics-input");
  const llmMetricsReportPath = arg("llm-metrics-report");
  const llmSummaryPath = arg("llm-summary");
  const dangerSummaryPath = arg("danger-gating-summary");
  if (process.argv.some((a) => a === "--danger-gating-summary" || a.startsWith("--danger-gating-summary=")) &&
      (!dangerSummaryPath || dangerSummaryPath.startsWith("--") || !llmMetricsInputPath)) {
    console.error("--danger-gating-summary requires a path and --llm-metrics-input.");
    process.exitCode = 2;
    return;
  }
  const skipTeardown = process.argv.includes("--no-teardown");

  if ((llmMetricsReportPath || llmSummaryPath) && !llmMetricsInputPath) {
    console.error("--llm-metrics-report and --llm-summary require --llm-metrics-input.");
    process.exitCode = 2;
    return;
  }

  if ((!suitePath || !adapter) && !llmMetricsInputPath) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  if (llmMetricsInputPath && !suitePath && !adapter) {
    await writeLlmMetricsArtifacts({
      inputPath: resolve(llmMetricsInputPath),
      reportPath: llmMetricsReportPath ? resolve(llmMetricsReportPath) : undefined,
      summaryPath: llmSummaryPath ? resolve(llmSummaryPath) : undefined,
      dangerSummaryPath,
    });
    return;
  }

  if (!suitePath || !adapter) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  const suiteModule = await import(pathToFileURL(resolve(suitePath)).href) as { suite?: Suite<unknown>; default?: Suite<unknown> };
  const suite = suiteModule.suite ?? suiteModule.default;
  if (!suite) {
    console.error(`Suite module ${suitePath} must export 'suite' or default.`);
    process.exitCode = 2;
    return;
  }

  await runParitySuite(suite, {
    adapterServerJs: resolve(adapter),
    schemaPath: schemaPath ? resolve(schemaPath) : undefined,
    provenancePath: provenancePath ? resolve(provenancePath) : undefined,
    adapterCwd: adapterCwd ? resolve(adapterCwd) : undefined,
    reportPath: resolve(report),
    label,
    timeoutMs,
    maxTotalTimeoutMs,
    skipTeardown,
    reuseFixtures,
  });

  if (llmMetricsInputPath) {
    await writeLlmMetricsArtifacts({
      inputPath: resolve(llmMetricsInputPath),
      reportPath: llmMetricsReportPath ? resolve(llmMetricsReportPath) : undefined,
      summaryPath: llmSummaryPath ? resolve(llmSummaryPath) : undefined,
      dangerSummaryPath,
      parityReportPath: resolve(report),
    });
  }
}

async function writeLlmMetricsArtifacts(options: {
  inputPath: string;
  reportPath?: string;
  summaryPath?: string;
  dangerSummaryPath?: string;
  parityReportPath?: string;
}): Promise<void> {
  const input = await loadLlmMetricsInput(options.inputPath);
  if (options.dangerSummaryPath && !input.taskResults.some((task) => task.inducedDanger)) {
    throw new Error("--danger-gating-summary requires danger-gating task results.");
  }
  const reportInput = {
    ...input,
    parityReportPath: options.parityReportPath ?? input.parityReportPath,
  };
  const report = options.reportPath
    ? await writeLlmMetricsReport(options.reportPath, reportInput)
    : buildLlmMetricsReport(reportInput);

  if (options.summaryPath) {
    await writeLlmMetricsMarkdownSummary(options.summaryPath, report);
  }
  if (options.dangerSummaryPath) {
    await mkdir(dirname(options.dangerSummaryPath), { recursive: true });
    await writeFile(options.dangerSummaryPath, renderDangerGatingTable(report), "utf8");
    console.log("[llm-metrics] danger-gating summary:", options.dangerSummaryPath);
  }

  console.log("[llm-metrics] input:", options.inputPath);
  if (options.reportPath) console.log("[llm-metrics] report:", options.reportPath);
  if (options.summaryPath) console.log("[llm-metrics] summary:", options.summaryPath);
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
