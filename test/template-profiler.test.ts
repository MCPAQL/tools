/**
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type ExecFileOptions } from "node:child_process";
import { access, constants, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Script } from "node:vm";

import { parseSdefFile, parseSdefXml } from "../src/sdef-parser.js";
import { generateTemplates, type TemplateOverride, type TemplateOverridesDocument } from "../src/template-generator.js";
import { parseProfilerArgs, runProfilerCli } from "../src/template-profiler-cli.js";
import {
  attachPerformanceMetadata, profileTemplate, profileTemplates, type ProfileOptions, type ScriptExecutor, type TemplateProfile,
} from "../src/template-profiler.js";

function document(script = "JSON.stringify({{limit}})", params: TemplateOverride["params"] = {}): TemplateOverridesDocument {
  return {
    schema_version: "1.0.0-draft",
    templates: {
      list: {
        language: "JavaScript", script, params: { ...params, limit: { type: "integer", default: 50 } },
        description: "Test listing", endpoint: "READ",
      },
    },
  };
}

const synthetic: ScriptExecutor = async (_, { scale }) => ({ status: "ok", latencyMs: 10 * scale });

test("warms up once, then profiles default limits, context, deadlines and per-item latency", async () => {
  const calls: unknown[] = [];
  const report = await profileTemplate(document(), "list", {
    app: "Mail.app 16.0", targetOs: "macOS 15.4", params: { account: "Work", mailbox: "Inbox" },
    executor: async (script, { scale, timeoutMs, warmup, operation }) => {
      calls.push([operation, script, scale, timeoutMs, warmup]);
      return { status: "ok", latencyMs: warmup ? 5000 : 25 + 7 * scale };
    },
  });
  const scales = [1, 5, 10, 50, 100];
  assert.deepEqual(calls, [1, ...scales].map((n, i) => ["list", `JSON.stringify(${n})`, n, n === 100 ? 60000 : 30000, i === 0]));
  assert.deepEqual(report.results, scales.map((scale) => ({ scale, latency_ms: 25 + 7 * scale, status: "ok" })));
  assert.deepEqual(report.recommendation, { max_safe_limit: 100, latency_per_item_ms: 7.25, pattern_viable: true });
  assert.equal(report.operation, "list");
  assert.equal(new Date(report.profiled_at).toISOString(), report.profiled_at);
  assert.equal(report.target_app, "Mail.app 16.0");
  assert.equal(report.target_os, "macOS 15.4");
  assert.equal(report.account, "Work");
  assert.equal(report.mailbox, "Inbox");
  assert.equal(report.failure_threshold, null);
  assert.deepEqual(report.eliminated_alternatives, []);
});

test("a timeout at 100 leaves 50 safe and excludes warm-up latency", async () => {
  const report = await profileTemplate(document(), "list", {
    executor: async (script, options) => options.scale === 100 ? { status: "timeout" } : synthetic(script, options),
  });
  assert.deepEqual(report.results.at(-1), { status: "timeout", scale: 100, timeout_ms: 60000, latency_ms: null });
  assert.equal(report.failure_threshold, 100);
  assert.deepEqual(report.recommendation, { max_safe_limit: 50, latency_per_item_ms: 10, pattern_viable: true });
});

test("AppleEvent timeout stops at 50, with per-scale overrides taking priority over the global deadline", async () => {
  const doc = document("box.messages.subject().slice(0, {{limit}})");
  const calls: number[][] = [];
  const options = {
    warmup: false, timeoutMs: 5000, timeoutMsByScale: { 50: 8000 },
    executor: (async (script, info) => {
      calls.push([info.scale, info.timeoutMs]);
      if (info.scale === 50) throw new Error("AppleEvent timed out. (-1712)");
      return synthetic(script, info);
    }) satisfies ScriptExecutor,
  };
  const report = await profileTemplate(doc, "list", options);
  assert.deepEqual(calls, [[1, 5000], [5, 5000], [10, 5000], [50, 8000]]);
  assert.deepEqual(report.results.at(-1), { scale: 50, status: "timeout", timeout_ms: 8000, latency_ms: null });
  assert.equal(report.failure_threshold, 50);
  assert.equal(report.recommendation.max_safe_limit, 10);
  assert.deepEqual(report.eliminated_alternatives, [
    { pattern: "batch_property_read", failed_at_scale: 50, reason: "Timeout (8000ms deadline)" },
  ]);

  const continued = await profileTemplate(doc, "list", { ...options, continueOnTimeout: true });
  assert.deepEqual(continued.results.at(-1), { scale: 100, status: "ok", latency_ms: 1000 });
  assert.equal(continued.failure_threshold, 50);
  assert.deepEqual(continued.recommendation, report.recommendation);
});

test("a whose filter that times out at scale one is non-viable even after a later success", async () => {
  const report = await profileTemplate(document("messages.whose({}).slice(0, {{limit}})"), "list", {
    scales: [1, 7], continueOnTimeout: true,
    executor: async (_, { scale }) => {
      if (scale === 1) throw Object.assign(new Error("unresponsive"), { code: "ETIMEDOUT" });
    },
  });
  assert.deepEqual(report.warmup_failure, report.results[0]);
  assert.equal(report.results[1].status, "ok");
  assert.equal(report.failure_threshold, 1);
  assert.equal(report.eliminated_alternatives[0].pattern, "whose_filter");
  assert.deepEqual(report.recommendation, { max_safe_limit: 0, latency_per_item_ms: null, pattern_viable: false });
});

test("an unresponsive injected executor is timed out and its signal is aborted", async () => {
  let signal: AbortSignal | undefined;
  const report = await profileTemplate(document(), "list", {
    warmup: false, timeoutMs: 30,
    executor: (_, info) => {
      signal = info.signal;
      return new Promise<never>(() => {});
    },
  });
  assert.equal(signal?.aborted, true);
  assert.deepEqual(report.results, [{ scale: 1, status: "timeout", latency_ms: null, timeout_ms: 30 }]);
});

test("batch profiles stay serial, distinguish script errors and continue with the next operation", async () => {
  const doc = document();
  doc.templates.other = { ...doc.templates.list };
  const calls: string[] = [];
  const reports = await profileTemplates(doc, {
    scales: [2, 9], warmup: false,
    executor: async (_, { operation, scale }) => {
      calls.push(`${operation}-${scale}`);
      if (operation === "list") throw new Error("Unknown timeout property (-1728)");
      if (scale === 9) return { status: "error", error: "Denied" };
      return { status: "ok", latencyMs: 5 };
    },
  });
  assert.deepEqual(calls, ["list-2", "other-2", "other-9"]);
  assert.deepEqual(reports.map((report) => report.operation), ["list", "other"]);
  assert.deepEqual(reports[0].results, [{ scale: 2, status: "error", latency_ms: null, error: "Unknown timeout property (-1728)" }]);
  assert.equal(reports[0].recommendation.pattern_viable, false);
  assert.equal(reports[1].failure_threshold, 9);
  assert.equal(reports[1].recommendation.latency_per_item_ms, 2.5);
  assert.deepEqual(reports[1].results[1], { scale: 9, status: "error", latency_ms: null, error: "Denied" });
});

test("literal substitution handles repeated dollar patterns, quotes, defaults and typed values", async () => {
  const doc = document("JSON.stringify([{{name}}, {{name}}, {{i}}, {{read}}, {{ratio}}, {{limit}}])", {
    name: { type: "text" }, i: { type: "integer" }, read: { type: "boolean" }, ratio: { type: "real", default: 1.25 },
    optional: { type: "text", optional: true },
  });
  const name = "$& $$ $` $' \"); fail(); //\n\\";
  const report = await profileTemplate(doc, "list", {
    params: { name, i: "0", read: "false" }, scales: [3], warmup: false,
    executor: async (script) => {
      const json = new Script(script).runInNewContext({});
      assert.deepEqual(JSON.parse(json), [name, name, 0, false, 1.25, 3]);
    },
  });
  assert.equal(report.results[0].status, "ok", JSON.stringify(report.results));
  assert.deepEqual(report.params, { name, i: 0, read: false, ratio: 1.25 });
});

test("scalar templates measure one item and keep credentials out of report context", async () => {
  const doc = document("JSON.stringify([{{account_name}}, {{mailbox_name}}, {{token}}])", {
    account_name: { type: "text" }, mailbox_name: { type: "text" }, token: { type: "text" },
  });
  delete doc.templates.list.params.limit;
  const scripts: string[] = [];
  const report = await profileTemplate(doc, "list", {
    params: { account: "Letters", mailbox: "001", token: "example" },
    executor: async (script, info) => {
      scripts.push(script);
      return synthetic(script, info);
    },
  });
  assert.deepEqual(scripts, Array(2).fill('JSON.stringify(["Letters", "001", "example"])'));
  assert.deepEqual(report.results, [{ scale: 1, status: "ok", latency_ms: 10 }]);
  assert.equal(report.recommendation.max_safe_limit, 1);
  assert.equal(report.params.token, "<redacted>");
});

test("missing, malformed and unresolved inputs fail before even the first warm-up in a batch", async () => {
  const doc = document();
  doc.templates.second = document("[{{name}}, {{limit}}]", { name: { type: "text" } }).templates.list;
  let calls = 0;
  const executor: ScriptExecutor = async () => { calls++; };
  await assert.rejects(profileTemplates(doc, { executor }), /second.*missing required parameter 'name'/);
  await assert.rejects(profileTemplates(doc, { executor, params: { name: 33 } }), /expected text/);
  await assert.rejects(profileTemplates(doc, { executor, params: { name: "{{limit}}" } }), /Unresolved placeholder/);
  await assert.rejects(profileTemplate(doc, "constructor", { executor }), /Unknown operation/);
  await assert.rejects(profileTemplate(doc, "", { executor }), /operation name/);
  await assert.rejects(profileTemplates(document("{{undeclared}}"), { executor, params: { undeclared: "x" } }), /Unresolved.*undeclared/);
  await assert.rejects(profileTemplates(document("{{opt}}", { opt: { type: "text", optional: true } }), { executor }), /Unresolved.*opt/);
  await assert.rejects(profileTemplates(document("{{n}}", { n: { type: "integer" } }), { executor, params: { n: "1.2" } }), /expected integer/);
  await assert.rejects(profileTemplates(document(" "), { executor }), /Expected a JavaScript template/);
  await assert.rejects(profileTemplates({ ...doc, templates: {} }, { executor }), /No templates/);
  const invalid: ProfileOptions[] = [
    { timeoutMs: 0 }, { timeoutMsByScale: { 5: -1 } }, { timeoutMsByScale: { 0: 1 } },
    { scales: [] }, { scales: [0] }, { scales: [1.5] }, { scales: [5, 1] }, { scales: [1, 1] },
  ];
  for (const options of invalid) {
    await assert.rejects(profileTemplates(doc, { ...options, executor }), /positive integer|Invalid timeout scale/);
  }
  assert.equal(calls, 0);
});

test("metadata merges into selected templates without changing scripts, unrelated fields or the input", async () => {
  const doc = document("items[i].subject(); {{limit}}");
  const eliminated = [{ pattern: "whose_filter", reason: "AppleEvent timeout" }];
  doc.templates.list.performance = { note: "keep this", target: "old", eliminated_patterns: eliminated };
  doc.templates.other = { ...doc.templates.list, params: { value: { type: "text" } } };
  const original = structuredClone(doc);
  const report = await profileTemplate(doc, "list", {
    app: "Test", targetOs: "test OS", scales: [1, 5], executor: synthetic,
  });
  const updated = attachPerformanceMetadata(doc, [report]);
  assert.deepEqual(doc, original);
  assert.deepEqual(updated.templates.other, original.templates.other);
  assert.deepEqual(updated.templates.list, {
    ...doc.templates.list,
    performance: {
      note: "keep this", profiled_at: report.profiled_at, target: "Test, test OS",
      viable_pattern: "index_iterator", eliminated_patterns: eliminated, scaling: { "1_items": "10 ms", "5_items": "50 ms" },
      failure_threshold: null, recommendation: report.recommendation,
    },
  });
  assert.throws(() => attachPerformanceMetadata(doc, [{ ...report, operation: "absent" }]), /Unknown operation/);
});

test("strict CLI arguments reject missing values, ambiguous selection, duplicates and invalid integers", () => {
  const file = ["--template", "input.json"];
  const valid = [...file, "--operation", "list"];
  for (const [args, expected] of [
    [[], /Usage:/], [file, /Usage:/], [["--all"], /Usage:/], [[...valid, "--all"], /Usage:/],
    [[...file, "--operation", " "], /Missing value/], [[...file, "--operation", "--all"], /Missing value/],
    [[...valid, "--all", "--all"], /Duplicate argument/], [[...valid, "--template", "x"], /Duplicate argument/],
    [[...valid, "--no-warmup", "--no-warmup"], /Duplicate argument/], [[...valid, "--timeout", "1", "--timeout", "2"], /Duplicate argument/],
    [[...valid, "--bad"], /Unknown argument/], [[...valid, "extra"], /Unknown argument/],
    [[...valid, "--param", "name"], /key=value/], [[...valid, "--param", "=bad"], /key=value/],
    [[...valid, "--param", "x="], /key=value/], [[...valid, "--param", "limit=2"], /scales/],
    [[...valid, "--param", "x=1", "--param", "x=2"], /Duplicate parameter/],
    [[...valid, "--param", "account=one", "--account", "two"], /Duplicate parameter/],
    [[...valid, "--out", "input.json"], /distinct/], [[...valid, "--out", "x", "--write-metadata", "./x"], /distinct/],
    [[...valid, "--scales", "1,2,2"], /increasing/], [[...valid, "--scales", "5,2"], /increasing/],
    [[...valid, "--timeout", "2147483648"], /timer range/],
  ] as const) {
    assert.throws(() => parseProfilerArgs([...args]), expected, args.join(" "));
  }
  for (const flag of ["--template", "--operation", "--scales", "--timeout", "--app", "--account", "--mailbox",
    "--out", "--param", "--write-metadata"]) {
    assert.throws(() => parseProfilerArgs([flag]), /Missing value/);
  }
  for (const bad of ["0", "-2", "+1", "3.5", "10ms", "0x10", "01", "1e3", "9007199254740992", "NaN"]) {
    assert.throws(() => parseProfilerArgs([...valid, "--scales", `1,${bad}`]), /positive integer/);
    assert.throws(() => parseProfilerArgs([...valid, "--timeout", bad]), /positive integer|Missing value/);
  }
  for (const csv of [",1", "1,", "1,,2", "1, 2"]) {
    assert.throws(() => parseProfilerArgs([...valid, "--scales", csv]), /positive integer/);
  }
});

test("CLI emits one report on stdout or an ordered batch file plus an annotated copy", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-profile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "templates.json");
  const out = path.join(dir, "nested", "reports.json");
  const metadata = path.join(dir, "annotated.json");
  const doc = document("JSON.stringify([{{account}}, {{mailbox}}, {{i}}, {{limit}}])", {
    account: { type: "text" }, mailbox: { type: "text" }, i: { type: "integer" },
  });
  doc.templates.other = document().templates.list;
  await writeFile(file, JSON.stringify(doc));
  const args = ["--template", file, "--app", "Letters", "--account", "Work", "--mailbox", "Inbox",
    "--param", "i=0", "--param", "context=x=y", "--scales", "1,3", "--no-warmup", "--timeout", "987"];
  const log = t.mock.method(console, "log", () => {});
  const calls: string[] = [];
  await runProfilerCli([...args, "--operation", "list"], async (script, info) => {
    calls.push(script);
    return synthetic(script, info);
  });
  assert.deepEqual(calls, ['JSON.stringify(["Work", "Inbox", 0, 1])', 'JSON.stringify(["Work", "Inbox", 0, 3])']);
  const one: TemplateProfile = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(one.operation, "list");
  assert.equal(one.target_app, "Letters");
  assert.equal(one.params.context, "x=y");
  assert.deepEqual(one.results.map((r) => r.scale), [1, 3]);
  await runProfilerCli([...args, "--all", "--continue-on-timeout", "--out", out, "--write-metadata", metadata],
    async (script, info) => info.scale === 1 ? { status: "timeout" } : synthetic(script, info));
  assert.equal(log.mock.callCount(), 1);
  const batch: TemplateProfile[] = JSON.parse(await readFile(out, "utf8"));
  assert.deepEqual(batch.map((r) => r.operation), ["list", "other"]);
  assert.deepEqual(batch[0].results, [
    { scale: 1, status: "timeout", timeout_ms: 987, latency_ms: null }, { scale: 3, status: "ok", latency_ms: 30 },
  ]);
  assert.deepEqual(JSON.parse(await readFile(metadata, "utf8")), attachPerformanceMetadata(doc, batch));
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), doc);
  await writeFile(file, "{");
  await assert.rejects(runProfilerCli([...args, "--all"], synthetic), /malformed JSON/);
  await writeFile(file, "[]");
  await assert.rejects(runProfilerCli([...args, "--all"], synthetic), /template overrides document/);
});

test("the CLI entry point exits nonzero on a missing operation value before reading a file", async () => {
  await assert.rejects(promisify(childProcess.execFile)(process.execPath, [
    "--import", "tsx", "src/template-profiler-cli.ts", "--template", "missing.json", "--operation",
  ]), /Missing value for --operation/);
});

test("the native runner uses stdin and reaps a timed-out child (Node stand-in only)", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const realExecFile = childProcess.execFile;
  const children: ChildProcess[] = [];
  const commands: unknown[] = [];
  t.mock.method(childProcess, "execFile", (file: string, args: string[], options: ExecFileOptions, done: () => void) => {
    commands.push([file, args, options.shell, options.timeout, options.killSignal]);
    // Replace the interpreter completely. Even the fixture source contains no JXA application access.
    const child = realExecFile(process.execPath, ["-"], options, done);
    children.push(child);
    return child;
  });
  const options = { scales: [1], warmup: false, timeoutMs: 100 };
  const hang = await profileTemplate(document("setInterval(() => {}, 1000)"), "list", options);
  assert.deepEqual(commands, [["/usr/bin/osascript", ["-l", "JavaScript", "-"], false, 100, "SIGKILL"]]);
  assert.deepEqual(hang.results, [{ scale: 1, status: "timeout", latency_ms: null, timeout_ms: 100 }]);
  assert.equal(children[0].signalCode, "SIGKILL");
  assert.equal(children[0].killed, true);

  const fail = await profileTemplate(document('throw new Error("synthetic error")'), "list", { ...options, timeoutMs: 3000 });
  assert.equal(fail.results[0].status, "error");
  assert.match(fail.results[0].error, /synthetic error/);
  const ok = await profileTemplate(document("JSON.stringify({{limit}})"), "list", { ...options, timeoutMs: 3000 });
  assert.equal(ok.results[0].status, "ok");
  assert.equal(children[2].exitCode, 0);
});

test("generated templates use declared indices and apply limit in an in-memory application", async () => {
  const doc = generateTemplates(parseSdefXml(`<dictionary title="Letters"><suite>
    <class name="application"><element type="mailbox"/></class>
    <class name="mailbox"><element type="message"/></class>
    <class name="message"><property name="subject" access="r"/></class>
  </suite></dictionary>`));
  const messages = Array.from({ length: 10 }, (_, i) => ({ subject: () => `Subject ${i}` }));
  const report = await profileTemplate(doc, "list_mailbox_messages", {
    params: { mailbox_index: 1 }, scales: [1, 3, 10],
    executor: async (script, { scale }) => {
      const json = new Script(script).runInNewContext({
        Application: () => ({ mailboxes: [null, { messages }] }),
      });
      const rows = JSON.parse(json);
      assert.equal(rows.length, scale);
      assert.equal(rows.at(-1).subject, `Subject ${scale - 1}`);
    },
  });
  assert.equal(report.target_app, "Letters");
  assert.deepEqual(report.results.map((r) => r.status), ["ok", "ok", "ok"]);
  assert.deepEqual(report.eliminated_alternatives, []);
});

test("real Mail.sdef generates indexed JXA with a synthetic 100-item timeout, without launching Mail", async (t) => {
  const file = "/System/Applications/Mail.app/Contents/Resources/Mail.sdef";
  try {
    await access(file, constants.R_OK);
  } catch {
    t.skip("Mail.sdef is not readable.");
    return;
  }
  const doc = generateTemplates(await parseSdefFile(file));
  const scripts: string[] = [];
  const report = await profileTemplate(doc, "list_mailbox_messages", {
    params: { account_index: 0, mailbox_index: 2 },
    executor: async (script, { scale }) => {
      scripts.push(script);
      return scale === 100 ? { status: "timeout" } : { status: "ok", latencyMs: scale * 380 };
    },
  });
  assert.equal(report.target_app, "Mail");
  assert.equal(scripts.length, 6);
  for (const script of scripts) {
    assert.match(script, /app\.accounts\[0\]\.mailboxes\[2\]\.messages/);
    assert.match(script, /items\[i\]\.subject\(\)/);
    assert.doesNotMatch(script, /\{\{|\bwhose\s*\(/);
    new Script(script);
  }
  assert.match(scripts.at(-1)!, /var limit = 100;/);
  assert.equal(report.failure_threshold, 100);
  assert.deepEqual(report.recommendation, { max_safe_limit: 50, latency_per_item_ms: 380, pattern_viable: true });
  assert.deepEqual(report.eliminated_alternatives, []);

  const listings = Object.entries(doc.templates).filter(([, template]) => template.params.limit);
  const params: Record<string, number> = {};
  for (const [, template] of listings) {
    for (const key of Object.keys(template.params)) {
      if (key.endsWith("_index")) params[key] = 0;
    }
  }
  const batch = await profileTemplates({ ...doc, templates: Object.fromEntries(listings) }, {
    params, warmup: false, scales: [1, 5], executor: synthetic,
  });
  assert.ok(batch.length >= 3);
  assert.deepEqual(batch.map((r) => r.operation), listings.map(([name]) => name));
  assert.ok(batch.every((r) => r.recommendation.max_safe_limit === 5 && r.target_app === "Mail"));
});
