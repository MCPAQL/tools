/**
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import { access, constants } from "node:fs/promises";
import test from "node:test";
import { Script } from "node:vm";

import { parseSdefFile, parseSdefXml, sdefToOperations, type SdefParseResult } from "../src/sdef-parser.js";
import { generateTemplates, type TemplateOverride } from "../src/template-generator.js";

const dictionary = parseSdefXml(`<dictionary title="Test">
  <suite name="Extra">
    <class-extension extends="application"><element type="account"/></class-extension>
    <class-extension extends="mailbox">
      <property name="unread count" type="integer" access="r"/>
      <element type="message"/>
    </class-extension>
  </suite>
  <suite name="Base">
    <command name="open"/>
    <class name="application"><property name="version" access="r"/></class>
    <class name="account">
      <property name="name" access="rw"/>
      <element type="mailbox"/>
      <element type="secret" access="w"/>
    </class>
    <class name="mailbox"><element type="mailbox"/></class>
    <class name="message">
      <property name="subject" access="r"/>
      <property name="read status" type="boolean" access="rw"/>
      <property name="password" type="text" access="w"/>
      <element type="account"/>
    </class>
  </suite>
</dictionary>`);

// Model the adapter's required sequential, literal substitution of JSON values.
// Run the result against small JXA stand-ins, never a user's live application.
function run(template: TemplateOverride, app: object, args: Record<string, unknown>, application = "Test") {
  let script = template.script;
  for (const [key, param] of Object.entries(template.params)) {
    const value = args[key] ?? param.default;
    assert.notEqual(value, undefined, key);
    script = script.replaceAll(`{{${key}}}`, () => JSON.stringify(value));
  }
  assert.doesNotMatch(script, /\{\{\w+\}\}/);
  const output = new Script(script).runInNewContext({
    Application: (name: string) => {
      assert.equal(name, application);
      return app;
    },
  });
  return JSON.parse(output);
}

function checkTemplates(sdef: SdefParseResult) {
  const doc = generateTemplates(sdef);
  assert.equal(doc.schema_version, "1.0.0-draft");
  const operations = sdefToOperations(sdef).operations.filter((op) => !op.maps_to.startsWith("native-applescript:command:"));
  assert.deepEqual(Object.keys(doc.templates).sort(), operations.map((op) => op.operation_name).sort());
  for (const op of operations) {
    const { language, script, params, endpoint } = doc.templates[op.operation_name];
    assert.equal(language, "JavaScript");
    assert.equal(endpoint, op.endpoint);
    const tokens = Array.from(script.matchAll(/\{\{(\w+)\}\}/g), (match) => match[1]);
    assert.deepEqual(tokens.sort(), Object.keys(params).sort(), op.operation_name);
    new Script(script.replace(/\{\{\w+\}\}/g, "0"), { filename: op.operation_name });
    assert.doesNotMatch(script, /\.whose\s*\(/);
    if (op.operation_name.startsWith("list_")) {
      assert.match(script, /for \(var i = 0; i < Math\.min\(items\.length, limit\); i\+\+\) \{/);
      assert.match(script, /items\[i\]\.\w+\(\)/);
      assert.doesNotMatch(script, /items\.\w+\s*\(/);
      assert.doesNotMatch(script, /var items = .*\(\)/);
      assert.equal(params.limit.type, "integer");
    }
  }
  return doc.templates;
}

test("merged extensions, self-containment and back edges preserve the full access chain", () => {
  const templates = checkTemplates(dictionary);
  assert.deepEqual(templates.get_application_version.params, {});
  assert.equal(run(templates.get_application_version, { version: () => "1.0" }, {}), "1.0");
  assert.ok(templates.get_mailbox_unread_count.script.includes(".unreadCount()"));
  assert.equal(templates.set_mailbox_unread_count, undefined);
  assert.equal(templates.get_message_password, undefined);
  assert.equal(templates.set_message_password.endpoint, "UPDATE");
  assert.equal(templates.get_message_read_status.endpoint, "READ");
  assert.equal(templates.set_message_read_status.endpoint, "UPDATE");
  assert.equal(templates.list_account_secrets, undefined);
  assert.ok(templates.list_mailbox_mailboxes);
  assert.ok(templates.list_message_accounts);
  assert.equal(templates.open, undefined);

  const message = { subject: () => "hello", readStatus: false };
  const app = { accounts: [null, { mailboxes: [{ unreadCount: () => 7, messages: [null, message] }] }] };
  const indices = { account_index: 1, mailbox_index: 0, message_index: 1 };
  assert.equal(run(templates.get_mailbox_unread_count, app, indices), 7);
  assert.equal(run(templates.get_message_subject, app, indices), "hello");
  assert.deepEqual(run(templates.set_message_read_status, app, { ...indices, value: true }), { success: true });
  assert.equal(message.readStatus, true);
});

test("an explicit plural wins, including for nested classes and cross-suite references", () => {
  const templates = checkTemplates(parseSdefXml(`<dictionary>
    <suite><class name="application"><element type="PERSON"/></class></suite>
    <suite><class name="person" plural="contact cards"><property name="full name"/></class></suite>
  </dictionary>`));
  assert.match(templates.list_application_contact_cards.script, /var items = app\.contactCards;/);
  assert.ok(templates.get_person_full_name.script.includes("app.contactCards[{{person_index}}].fullName()"));
});

test("fallback plurals inflect the final word, including undeclared element types", () => {
  for (const [type, plural] of [
    ["account", "accounts"], ["mailbox", "mailboxes"], ["category", "categories"],
    ["key", "keys"], ["watch", "watches"], ["brush", "brushes"], ["address", "addresses"],
    ["quiz", "quizzes"], ["child", "children"], ["contact person", "contactPeople"],
  ]) {
    const { templates } = generateTemplates(parseSdefXml(`<dictionary><suite>
      <class name="application"><element type="${type}"/></class>
    </suite></dictionary>`));
    assert.ok(Object.values(templates)[0].script.includes(`var items = app.${plural};`), type);
  }
});

test("partial dictionaries resolve parent classes before children and terminate disconnected cycles", () => {
  const templates = checkTemplates(parseSdefXml(`<dictionary><suite>
    <class name="file"><property name="name"/></class>
    <class name="folder"><element type="folder"/><element type="file"/></class>
    <class name="left"><element type="right"/></class>
    <class name="right"><element type="left"/></class>
  </suite></dictionary>`));
  assert.ok(templates.get_file_name.script.includes("app.folders[{{folder_index}}].files[{{file_index}}].name()"));
  assert.ok(templates.list_right_lefts);
});

test("readable object properties connect missing classes without replacing element paths", () => {
  const templates = checkTemplates(parseSdefXml(`<dictionary title="Test"><suite>
    <class name="application">
      <property name="selection" type="message" access="r"/>
      <element type="message"/>
    </class>
    <class name="message">
      <property name="draft" type="rich text" access="w"/>
      <property name="content" type="rich text" access="r"/>
    </class>
    <class name="rich text"><property name="font size" type="integer"/><element type="word"/></class>
    <class name="word"><property name="name"/></class>
  </suite></dictionary>`));
  const app = { messages: [{ content: { fontSize: () => 12, words: [{ name: () => "Hi" }] } }] };
  assert.equal(run(templates.get_rich_text_font_size, app, { message_index: 0 }), 12);
  assert.deepEqual(run(templates.list_rich_text_words, app, { message_index: 0 }), [{ index: 0, name: "Hi" }]);
});

test("listings read only the requested indices and skip write-only fields", () => {
  const templates = checkTemplates(parseSdefXml(`<dictionary title="Test"><suite>
    <class name="application"><element type="account"/></class>
    <class name="account"><property name="id" access="r"/><property name="name" access="w"/></class>
  </suite></dictionary>`));
  const accounts = [
    { id: () => 1 }, { id: () => 2 }, { id: () => assert.fail("read past limit") },
  ];
  assert.deepEqual(run(templates.list_application_accounts, { accounts }, { limit: 2 }), [
    { index: 0, id: 1 }, { index: 1, id: 2 },
  ]);
  assert.deepEqual(run(templates.list_application_accounts, { accounts }, { limit: 0 }), []);
  assert.deepEqual(run(templates.list_application_accounts, { accounts: accounts.slice(0, 1) }, {}), [{ index: 0, id: 1 }]);
});

test("discovery JSON types map to native template parameters and JXA values", () => {
  for (const [type, jsonType, nativeType, value] of [
    ["integer", "integer", "integer", 4],
    ["text", "string", "text", "four"],
    ["boolean", "boolean", "boolean", false],
    ["real", "number", "real", 1.5],
    ["number", "number", "real", 0.5],
    ["date", "string", "text", "2025-01-01T00:00:00.000Z"],
    ["list", "array", "text", ["one", "two"]],
    ["record", "object", "text", { name: "hello" }],
    ["custom enum", "string", "text", "blue"],
  ] as const) {
    const sdef = parseSdefXml(`<dictionary title="Test"><suite><class name="application">
      <property name="field" type="${type}" access="w"/>
    </class></suite></dictionary>`);
    const [op] = sdefToOperations(sdef).operations;
    assert.equal(op.params.find((p) => p.name === "value")?.type, jsonType);
    const template = generateTemplates(sdef).templates.set_application_field;
    assert.equal(template.params.value.type, nativeType);
    const app = { field: undefined };
    run(template, app, { value: typeof value === "object" ? JSON.stringify(value) : value });
    assert.deepEqual(JSON.parse(JSON.stringify(app.field)), value);
  }
});

test("nested list declarations use JSON text and reject values with the wrong shape", () => {
  const sdef = parseSdefXml(`<dictionary title="Test"><suite><class name="application">
    <property name="ports"><type type="integer" list="yes"/></property>
  </class></suite></dictionary>`);
  const template = generateTemplates(sdef).templates.set_application_ports;
  const app = { ports: [] };
  run(template, app, { value: "[25, 465]" });
  assert.deepEqual([...app.ports], [25, 465]);
  assert.throws(() => run(template, app, { value: "{}" }), /Expected JSON array/);
});

test("text, list and record updates preserve literal dollar sequences", () => {
  const templates = checkTemplates(parseSdefXml(`<dictionary title="Test"><suite><class name="application">
    <property name="name" type="text" access="w"/>
    <property name="tags" type="list" access="w"/>
    <property name="metadata" type="record" access="w"/>
  </class></suite></dictionary>`));

  for (const text of ["$&", "$$", "$`", "$'", "price $$100 $& $' $`"]) {
    const app = { name: "", tags: [], metadata: {} };
    assert.deepEqual(run(templates.set_application_name, app, { value: text }), { success: true });
    assert.equal(app.name, text);

    const tags = [text];
    assert.deepEqual(run(templates.set_application_tags, app, { value: JSON.stringify(tags) }), { success: true });
    assert.deepEqual([...app.tags], tags);

    const metadata = { name: text };
    assert.deepEqual(run(templates.set_application_metadata, app, { value: JSON.stringify(metadata) }), { success: true });
    assert.deepEqual({ ...app.metadata }, metadata);
  }
});

test("application names and text values cannot turn into code or additional substitutions", () => {
  const application = 'App"); fail(); // {{value}}\n\\';
  const sdef = parseSdefXml(`<dictionary><suite><class name="account">
    <property name="full name" access="w"/>
  </class></suite></dictionary>`, "test", application);
  const template = checkTemplates(sdef).set_account_full_name;
  const app = { accounts: [{ fullName: "" }] };
  const value = '"); fail(); //\n\\"';
  run(template, app, { account_index: 0, value }, application);
  assert.equal(app.accounts[0].fullName, value);
  assert.throws(() => run(template, app, { account_index: 0, value: "{{account_index}}" }, application));
  assert.equal(app.accounts[0].fullName, value);
});

test("the real Mail dictionary generates matching indexed overrides for every class operation", async (t) => {
  const file = "/System/Applications/Mail.app/Contents/Resources/Mail.sdef";
  try {
    await access(file, constants.R_OK);
  } catch {
    t.skip("Mail.sdef is not readable.");
    return;
  }

  const templates = checkTemplates(await parseSdefFile(file));
  assert.ok(templates.get_application_inbox.script.includes('Application("Mail")'));
  assert.match(templates.list_application_accounts.script, /items\[i\]\.name\(\)/);
  assert.match(templates.list_account_mailboxes.script, /items\[i\]\.unreadCount\(\)/);
  assert.match(templates.list_mailbox_messages.script, /items\[i\]\.subject\(\)/);
  assert.match(templates.set_account_email_addresses.script, /JSON\.parse/);
  assert.ok(templates.get_message_subject.script.includes(
    "app.accounts[{{account_index}}].mailboxes[{{mailbox_index}}].messages[{{message_index}}].subject()",
  ));
});
