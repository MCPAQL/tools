/**
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, constants, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { designOperations, type OperationDesign } from "../src/operation-designer.js";
import { parseSdefFile, parseSdefXml, sdefToOperations, type SdefParseResult } from "../src/sdef-parser.js";

function design(members: string) {
  return designOperations(parseSdefXml(`<dictionary><suite>${members}</suite></dictionary>`));
}

function find(result: OperationDesign, name: string) {
  const op = result.proposed_operations.find((op) => op.name === name);
  assert.ok(op, name);
  return op;
}

function properties(result: OperationDesign, name: string) {
  const op = find(result, name);
  assert.ok(op.kind !== "workflow");
  return op.properties;
}

function checkAudit(sdef: SdefParseResult, result: OperationDesign) {
  const { curation, rationale, proposed_operations } = result;
  assert.equal(curation.mode, "include");
  assert.equal(curation.schema_version, "1.0.0-draft");
  assert.deepEqual(curation.operations, proposed_operations.map((op) => op.name));
  assert.equal(new Set(curation.operations).size, curation.operations.length);
  assert.deepEqual(curation.rationale, rationale.operations);
  const atomic = new Set(sdefToOperations(sdef).operations.map((op) => op.operation_name));
  for (const name of atomic) {
    assert.ok(curation.rationale[name], name);
    if (!curation.operations.includes(name)) assert.match(curation.rationale[name], /^EXCLUDED:/, name);
  }
  for (const op of proposed_operations) {
    assert.ok(curation.rationale[op.name], op.name);
    assert.doesNotMatch(curation.rationale[op.name], /^EXCLUDED:/);
    assert.ok(op.source_operations.length > 0);
    for (const source of op.source_operations) assert.ok(atomic.has(source), source);
  }
  for (const cls of sdef.suites.flatMap((suite) => suite.classes)) assert.ok(rationale.classes[cls.name], cls.name);
}

const xml = `<dictionary title="Letters">
  <suite name="Extra">
    <class-extension extends="application"><element type="ACCOUNT"/><element type="window"/></class-extension>
    <class-extension extends="account"><element type="mailbox"/></class-extension>
    <command name="delete"><direct-parameter type="window"/></command>
    <command name="get"/>
  </suite>
  <suite name="Base">
    <class name="application"><property name="version" access="r"/></class>
    <class name="account"><property name="name"/><property name="id" access="r"/></class>
    <class name="mailbox"><element type="mailbox"/><element type="message"/></class>
    <class name="message"><property name="subject" access="r"/><element type="mail attachment"/></class>
    <class name="mail attachment"><property name="name"/></class>
    <class name="window"><element type="document"/></class>
    <class name="document"><property name="modified"/><property name="name"/><property name="file"/></class>
    <class name="rich text"><property name="color"/><element type="attachment"/></class>
    <class name="attachment"><property name="file name"/></class>
    <class name="helper"><property name="flag"/></class>
  </suite>
</dictionary>`;

test("classifies across suites, distinguishes attachments and audits every proposal and atomic exclusion", () => {
  const parsed = parseSdefXml(xml);
  const result = designOperations(parsed);
  assert.deepEqual(result.core_classes, ["account", "mailbox", "message", "mail attachment"]);
  assert.deepEqual(result.excluded_classes, ["window", "document", "rich text", "attachment", "helper"]);
  assert.match(result.rationale.classes.application, /root/);
  assert.match(result.rationale.classes.attachment, /formatting/);
  assert.match(result.curation.rationale.get_rich_text_color, /formatting/);
  assert.match(result.curation.rationale.get_message_subject, /Combined into get_message/);
  assert.match(result.curation.rationale.list_application_accounts, /list_accounts/);
  assert.deepEqual(result.curation.operations, [
    "get_account", "get_message", "get_mail_attachment", "list_accounts", "list_account_mailboxes",
    "list_mailbox_mailboxes", "list_mailbox_messages", "list_message_mail_attachments",
  ]);
  checkAudit(parsed, result);
  assert.deepEqual(designOperations(JSON.parse(JSON.stringify(parsed))), result);
});

test("documents with content and their attachments are domain objects even with text references", () => {
  const result = design(`
    <class name="application"><element type="document"/></class>
    <class name="document"><property name="title"/><property name="body"/><element type="attachment"/></class>
    <class name="rich text"><element type="attachment"/></class>
    <class name="attachment"><property name="file name"/></class>
  `);
  assert.deepEqual(result.core_classes, ["document", "attachment"]);
  assert.deepEqual(result.curation.operations, ["get_document", "get_attachment", "list_documents", "list_document_attachments"]);
});

test("five readable fields give one full read, six add a key summary, and the fallback is stable", () => {
  const result = design(`
    <class name="small">
      <property name="id" access="r"/><property name="name" access="r"/><property name="body" access="r"/>
      <property name="status" description="True if the item was not read." access="r"/>
      <property name="extra" access="r"/><property name="date" access="w"/>
    </class>
    <class name="note">
      <property name="body"/><property name="sender"/><property name="notes"/><property name="date sent"/>
      <property name="title" access="r"/><property name="readStatus"/><property name="id" access="w"/>
    </class>
    <class name="metric">
      <property name="z"/><property name="b"/><property name="c"/>
      <property name="d"/><property name="e"/><property name="f"/>
    </class>
  `);
  assert.deepEqual(result.curation.operations, [
    "get_small", "get_note", "get_note_summary", "get_metric", "get_metric_summary",
  ]);
  assert.deepEqual(properties(result, "get_small"), ["id", "name", "body", "status", "extra"]);
  assert.deepEqual(properties(result, "get_note"), ["body", "sender", "notes", "date sent", "title", "readStatus"]);
  assert.deepEqual(properties(result, "get_note_summary"), ["title", "sender", "readStatus", "date sent"]);
  assert.deepEqual(properties(result, "get_metric_summary"), ["z", "b", "c"]);
  assert.equal(result.curation.rationale.set_small_id, undefined);
});

test("opaque and write-only objects can be listed without inventing getters or date filters", () => {
  const result = design(`
    <class name="application">
      <element type="empty"/><element type="secret"/><element type="vault" access="w"/>
      <element type="undeclared"/>
    </class>
    <class name="empty"/>
    <class name="secret">
      <property name="name" access="w"/><property name="date created" type="date" access="w"/>
      <property name="password" description="Can be set, but not read via scripting"/>
    </class>
    <class name="vault"><property name="title"/></class>
    <command name="unlock"><direct-parameter type="vault"/></command>
  `);
  assert.deepEqual(result.curation.operations, ["get_vault", "list_empties", "list_secrets"]);
  assert.deepEqual(properties(result, "list_secrets"), []);
  assert.match(result.curation.rationale.get_empty, /No readable/);
  assert.match(result.curation.rationale.get_secret, /No readable/);
  assert.match(result.curation.rationale.get_secret_password, /write-only/);
  assert.match(result.curation.rationale.list_application_vaults, /Write-only/);
  assert.deepEqual(design("").curation.operations, []);
});

test("listings use dictionary plurals, parent selectors, bounded summaries and readable date cutoffs", () => {
  const result = design(`
    <class name="group"><element type="person"/><element type="log entry"/><element type="category"/></class>
    <class name="person" plural="contact cards">
      <property name="id"/><property name="body"/><property name="start date" access="r"/>
    </class>
    <class name="log entry">
      <property name="date" access="w"/><property name="due date"/><property name="created" type="date"/>
    </class>
    <class name="category"><property name="update"/><property name="name"/></class>
    <class name="application"><element type="group"/><element type="PERSON"/></class>
  `);
  assert.deepEqual(find(result, "list_contact_cards").source_operations, ["list_application_contact_cards"]);
  assert.deepEqual(find(result, "list_contact_cards").params, [{ name: "limit", type: "integer", required: false, default: 50 }]);
  assert.deepEqual(properties(result, "list_group_contact_cards"), ["id", "start date"]);
  assert.equal(result.curation.operations.filter((n) => n === "recent_contact_cards").length, 1);
  const cards = find(result, "recent_contact_cards");
  assert.ok(cards.kind === "recent");
  assert.equal(cards.parent_class, "application");
  assert.equal(cards.date_property, "start date");
  const entries = find(result, "recent_log_entries");
  assert.ok(entries.kind === "recent");
  assert.equal(entries.date_property, "created");
  assert.deepEqual(entries.source_operations, ["list_group_log_entries"]);
  assert.deepEqual(entries.params.map((p) => p.name), ["group_specifier", "limit", "cutoff"]);
  assert.deepEqual(entries.params.at(-1), { name: "cutoff", type: "string", format: "date-time", required: true });
  assert.ok(result.curation.operations.includes("list_group_categories"));
  assert.ok(!result.curation.operations.includes("recent_categories"));
});

test("typed commands promote small target classes and retain optional arguments across workflows", () => {
  const result = design(`
    <class name="package"><property name="name"/></class>
    <class name="warehouse"/><class name="receipt"/>
    <command name="send"><direct-parameter type="PACKAGE"/><result type="receipt"/></command>
    <command name="reply"><direct-parameter type="package"/><parameter name="reply to all" type="boolean" optional="yes"/></command>
    <command name="forward"><direct-parameter type="package"/></command>
    <command name="move"><direct-parameter type="package"/><parameter name="to" type="warehouse"/></command>
    <command name="delete"><direct-parameter type="package"/></command>
    <command name="delete"><direct-parameter type="package"/></command>
  `);
  assert.deepEqual(result.core_classes, ["package", "warehouse", "receipt"]);
  assert.deepEqual(result.curation.operations, [
    "get_package", "send_package", "reply_to_package", "forward_package", "move_package", "delete_package",
  ]);
  assert.deepEqual(find(result, "reply_to_package").params, [
    { name: "package_specifier", type: "string", required: true },
    { name: "reply_to_all", type: "boolean", required: false },
  ]);
  assert.deepEqual(find(result, "move_package").params.map((p) => p.name), ["source", "destination"]);
  assert.equal(find(result, "delete_package").endpoint, "DELETE");
});

test("generic move respects a typed destination and named sources take precedence over inference", () => {
  const result = design(`
    <class name="schedule"><element type="event"/></class>
    <class name="event"><property name="start" type="date"/></class>
    <class name="folder"><element type="file"/></class>
    <class name="file"><property name="name"/></class>
    <command name="move"><direct-parameter type="specifier"/><parameter name="to" type="folder"/></command>
    <command name="send"><parameter name="file" type="file"/></command>
  `);
  assert.match(result.curation.rationale.move_file, /Inferred/);
  assert.equal(result.curation.rationale.move_event, undefined);
  assert.deepEqual(find(result, "send_file").params.map((p) => p.name), ["file_specifier"]);
});

test("suggests compose and send, reply, forward and a single move for generic specifiers", () => {
  const result = design(`
    <class name="mailbox"><element type="mailbox"/><element type="message"/></class>
    <class name="message"><property name="subject"/><property name="date received" type="date"/></class>
    <class name="outgoing message"><property name="subject"/></class>
    <command name="move"><direct-parameter type="specifier"/><parameter name="to" type="location specifier"/></command>
    <command name="move"><direct-parameter/></command>
    <command name="send"><direct-parameter type="outgoing message"/></command>
    <command name="reply"><direct-parameter type="message"/></command>
    <command name="forward"><direct-parameter type="message"/></command>
  `);
  assert.deepEqual(result.proposed_operations.filter((op) => op.kind === "workflow").map((op) => op.name),
    ["move_message", "send_email", "reply_to_message", "forward_message"]);
  assert.deepEqual(find(result, "send_email").params.map((p) => p.name), ["to", "subject", "content"]);
});

const runCli = (...args: string[]) =>
  promisify(execFile)(process.execPath, ["--import", "tsx", "src/operation-designer-cli.ts", ...args]);

test("CLI produces identical JSON from parsed input on stdout and XML in a nested output path", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-design-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, "Letters.sdef");
  const parsed = path.join(dir, "sdef-parsed.json");
  const out = path.join(dir, "nested", "design.json");
  await writeFile(input, xml);
  await writeFile(parsed, JSON.stringify(parseSdefXml(xml)));
  const { stdout } = await runCli("--sdef-parsed", parsed);
  assert.deepEqual(JSON.parse(stdout), designOperations(parseSdefXml(xml)));
  assert.equal((await runCli("--sdef", input, "--out", out)).stdout, "");
  assert.equal(await readFile(out, "utf8"), stdout);
  await writeFile(parsed, "[]");
  await assert.rejects(runCli("--sdef-parsed", parsed), /Expected a parsed sdef/);
  const malformed = parseSdefXml(xml);
  await writeFile(parsed, JSON.stringify(malformed, (key, value) => key === "access" ? "invalid" : value));
  await assert.rejects(runCli("--sdef-parsed", parsed), /Expected a parsed sdef/);
  await writeFile(parsed, "{");
  await assert.rejects(runCli("--sdef-parsed", parsed), /malformed JSON/);
});

test("CLI rejects conflicting, missing, duplicate and unknown arguments before opening files", async () => {
  for (const [argv, expected] of [
    [[], /Usage:/],
    [["--sdef-parsed", "x", "--sdef", "y"], /Usage:/],
    [["--sdef", "--out", "x"], /Missing value for --sdef/],
    [["--sdef-parsed", " "], /Missing value for --sdef-parsed/],
    [["--sdef", "x", "--out"], /Missing value for --out/],
    [["--sdef", "x", "--sdef", "y"], /Duplicate argument --sdef/],
    [["--sdef", "x", "--unknown", "y"], /Unknown argument/],
    [["x"], /Unknown argument/],
  ] as const) {
    await assert.rejects(runCli(...argv), expected);
  }
});

test("the real Mail dictionary yields a small auditable domain surface without launching Mail", async (t) => {
  const file = "/System/Applications/Mail.app/Contents/Resources/Mail.sdef";
  try {
    await access(file, constants.R_OK);
  } catch {
    t.skip("Mail.sdef is not readable.");
    return;
  }
  const sdef = await parseSdefFile(file);
  const result = designOperations(sdef);
  checkAudit(sdef, result);
  for (const cls of ["message", "account", "mailbox", "outgoing message", "signature", "rule", "mail attachment"]) {
    assert.ok(result.core_classes.includes(cls), cls);
  }
  for (const cls of ["rich text", "paragraph", "word", "character", "attribute run", "attachment", "message viewer"]) {
    assert.ok(result.excluded_classes.includes(cls), cls);
  }
  const count = result.proposed_operations.length;
  assert.ok(count >= 20 && count <= 35, `Got ${count} Mail proposals`);
  for (const name of ["list_accounts", "list_account_mailboxes", "list_mailbox_messages", "get_message",
    "get_message_summary", "recent_messages", "move_message", "send_email", "reply_to_message", "forward_message"]) {
    find(result, name);
  }
  assert.ok(!properties(result, "get_account").includes("password"));
  assert.ok(!properties(result, "get_outgoing_message").includes("html content"));
  assert.ok(!properties(result, "get_message_summary").includes("content"));
});
