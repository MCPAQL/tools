/**
 * Tests for the .sdef parser and CRUDE classifier.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import { access, constants } from "node:fs/promises";
import test from "node:test";

import {
  classifySdefCommand,
  parseSdefFile,
  parseSdefXml,
  sdefToOperations,
} from "../src/sdef-parser.js";

// --- XML parsing ---

const MAIL_SDEF_PATH = "/System/Applications/Mail.app/Contents/Resources/Mail.sdef";
const MAIL_DICTIONARY = '<dictionary title="Mail Terminology"/>';

test("parseSdefXml: a trimmed app name overrides the bundle and dictionary", () => {
  assert.equal(parseSdefXml(MAIL_DICTIONARY, MAIL_SDEF_PATH, "  My Mail  ").application, "My Mail");
  assert.equal(parseSdefXml(MAIL_DICTIONARY, undefined, "My Mail").application, "My Mail");
});

test("parseSdefXml: use the nearest named app bundle when the override is blank or absent", () => {
  for (const [filePath, expected] of [
    [MAIL_SDEF_PATH, "Mail"],
    ["/Applications/Visual Studio Code.app/Contents/Resources/Code.sdef", "Visual Studio Code"],
    ["Host.app/Contents/Helpers/Mail Helper.App/Contents/Resources/Main.sdef/", "Mail Helper"],
    ["Outer.app/Unused.app/../Resources/Terms.sdef", "Outer"],
    ["/Applications/Mail.APP///", "Mail"],
  ]) {
    assert.equal(parseSdefXml(MAIL_DICTIONARY, filePath).application, expected, filePath);
    assert.equal(parseSdefXml(MAIL_DICTIONARY, filePath, " \t ").application, expected, filePath);
  }
});

test("parseSdefXml: a standalone dictionary keeps its title even with app-like filenames", () => {
  for (const filePath of ["Mail.sdef", "/tmp/Mail.app.sdef", "Mail.app.old/Terms.sdef", ".app/Terms.sdef"]) {
    assert.equal(parseSdefXml(MAIL_DICTIONARY, filePath, "").application, "Mail Terminology", filePath);
  }
});

test("parseSdefXml: missing and blank titles fall back to the file stem or source label", () => {
  for (const xml of ["<dictionary/>", '<dictionary title=""/>', '<dictionary title="   "/>']) {
    assert.equal(parseSdefXml(xml, MAIL_SDEF_PATH).application, "Mail");
    assert.equal(parseSdefXml(xml, "/tmp/Local Terms.sdef").application, "Local Terms");
    assert.equal(parseSdefXml(xml, "fixture").application, "fixture");
    assert.equal(parseSdefXml(xml).application, "unknown");
  }
});

test("parseSdefXml: parses minimal sdef with one suite and one command", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test App">
  <suite name="Standard Suite" code="core" description="Common commands">
    <command name="get" code="coregetd" description="Get data from an object.">
      <direct-parameter type="specifier" description="the object to get"/>
      <result type="any" description="the data"/>
    </command>
  </suite>
</dictionary>`;

  const result = parseSdefXml(xml, "test");
  assert.equal(result.application, "Test App");
  assert.equal(result.suites.length, 1);
  assert.equal(result.suites[0].name, "Standard Suite");
  assert.equal(result.suites[0].commands.length, 1);
  assert.equal(result.suites[0].commands[0].name, "get");
  assert.equal(result.suites[0].commands[0].directParameter?.type, "specifier");
  assert.equal(result.suites[0].commands[0].result?.type, "any");
});

test("parseSdefXml: parses classes with properties and elements", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Mail">
  <suite name="Mail Suite" code="emal" description="Mail specific">
    <class name="account" code="mact" description="An email account" plural="accounts">
      <property name="name" code="pnam" type="text" description="The name of the account" access="r"/>
      <property name="enabled" code="isEn" type="boolean" description="Is the account enabled?" access="rw"/>
      <element type="mailbox" access="r"/>
    </class>
  </suite>
</dictionary>`;

  const result = parseSdefXml(xml);
  const cls = result.suites[0].classes[0];
  assert.equal(cls.name, "account");
  assert.equal(cls.plural, "accounts");
  assert.equal(cls.properties.length, 2);
  assert.equal(cls.properties[0].name, "name");
  assert.equal(cls.properties[0].access, "r");
  assert.equal(cls.properties[1].name, "enabled");
  assert.equal(cls.properties[1].access, "rw");
  assert.equal(cls.elements.length, 1);
  assert.equal(cls.elements[0].type, "mailbox");
});

test("parseSdefXml: a same-suite extension adds members without replacing class metadata", () => {
  const { suites } = parseSdefXml(`<dictionary>
    <suite name="Mail">
      <class name="mailbox" code="mbxp" description="A mailbox" plural="mailboxes">
        <property name="name" code="pnam" access="r"/>
        <element type="message" access="r"/>
      </class>
      <class-extension extends="mailbox" description="Extra fields">
        <property name="unread count" code="urct" type="integer" description="Unread messages" access="r"/>
        <element type="mailbox"/>
      </class-extension>
    </suite>
  </dictionary>`);

  assert.deepEqual(suites[0].classes, [{
    name: "mailbox",
    code: "mbxp",
    description: "A mailbox",
    plural: "mailboxes",
    properties: [
      { name: "name", code: "pnam", type: "text", description: "", access: "r" },
      { name: "unread count", code: "urct", type: "integer", description: "Unread messages", access: "r" },
    ],
    elements: [{ type: "message", access: "r" }, { type: "mailbox", access: "rw" }],
  }]);
});

test("parseSdefXml: cross-suite members belong to the parent suite regardless of suite order", () => {
  const base = `<suite name="Base"><class name=" Account "/></suite>`;
  const extra = `<suite name="Extra">
    <class-extension extends="  ACCOUNT  ">
      <property name="enabled" type="boolean" access="r"/>
      <element type="mailbox" access="r"/>
    </class-extension>
  </suite>`;

  for (const xml of [base + extra, extra + base]) {
    const result = parseSdefXml(`<dictionary>${xml}</dictionary>`);
    const [account] = result.suites.find((s) => s.name === "Base")!.classes;
    assert.equal(account.name, "Account");
    assert.deepEqual(account.properties.map((p) => p.name), ["enabled"]);
    assert.deepEqual(account.elements, [{ type: "mailbox", access: "r" }]);
    assert.deepEqual(result.suites.find((s) => s.name === "Extra")!.classes, []);
    const { operations } = sdefToOperations(result, { suiteFilter: ["Base"] });
    assert.deepEqual(operations.map((op) => op.operation_name), ["get_account_enabled", "list_account_mailboxes"]);
  }
});

test("parseSdefXml: parent members win, then the first extension in document order", () => {
  const result = parseSdefXml(`<dictionary>
    <suite name="Mail">
      <class-extension extends="account">
        <property name="enabled" type="boolean" access="r"/>
        <property name=" NAME " access="rw"/>
        <element type="rule" access="r"/>
        <element type="mailbox" access="rw"/>
      </class-extension>
      <class name="account">
        <property name="name" code="pnam" access="r"/>
        <element type="mailbox" access="r"/>
      </class>
      <class-extension extends="account">
        <property name="enabled" access="rw"/>
        <property name="port" type="integer"/>
        <property name="port" type="integer"/>
        <element type=" Rule "/>
        <element type="message"/>
        <element type="message"/>
      </class-extension>
    </suite>
  </dictionary>`);

  const [account] = result.suites[0].classes;
  assert.deepEqual(account.properties.map((p) => p.name), ["name", "enabled", "port"]);
  assert.equal(account.properties[0].code, "pnam");
  assert.equal(account.properties[1].type, "boolean");
  assert.deepEqual(account.elements, [
    { type: "mailbox", access: "r" },
    { type: "rule", access: "r" },
    { type: "message", access: "rw" },
  ]);
  assert.deepEqual(sdefToOperations(result).operations.map((op) => op.operation_name), [
    "get_account_name", "get_account_enabled", "get_account_port", "set_account_port",
    "list_account_mailboxes", "list_account_rules", "list_account_messages",
  ]);
});

test("parseSdefXml: orphan, missing and blank extension targets add no classes or operations", () => {
  const result = parseSdefXml(`<dictionary>
    <suite name="Mail">
      <class name="account"/>
      <class-extension extends="nonexistent"><property name="lost"/></class-extension>
      <class-extension name="account"><element type="message"/></class-extension>
      <class-extension extends=""><property name="empty"/></class-extension>
      <class-extension extends="   "><element type="mailbox"/></class-extension>
    </suite>
  </dictionary>`);

  assert.deepEqual(result.suites[0].classes.map((cls) => cls.name), ["account"]);
  assert.deepEqual(sdefToOperations(result).operations, []);
});

test("parseSdefXml: CocoaStandard imports supply missing parents but never shadow explicit classes", () => {
  const { suites } = parseSdefXml(`<dictionary xmlns:xi="http://www.w3.org/2001/XInclude">
    <suite name="Standard Suite">
      <xi:include href="file://localhost/System/Library/ScriptingDefinitions/CocoaStandard.sdef"/>
    </suite>
    <suite name="Mail">
      <class-extension extends="application"><element type="account"/></class-extension>
      <class-extension extends="window"><property name="visible"/></class-extension>
      <class-extension extends="nonexistent"><property name="lost"/></class-extension>
      <class name="window" code="mywn"/>
    </suite>
  </dictionary>`);

  assert.deepEqual(suites[0].classes.map((cls) => cls.name), ["application"]);
  assert.deepEqual(suites[0].classes[0].elements, [{ type: "account", access: "rw" }]);
  assert.deepEqual(suites[1].classes.map((cls) => cls.code), ["mywn"]);
  assert.equal(suites[1].classes[0].properties[0].name, "visible");
});

test("parseSdefXml: parses enumerations", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test">
  <suite name="Test Suite" code="test" description="Test">
    <enumeration name="save options" code="savo">
      <enumerator name="yes" code="yes " description="Save the file."/>
      <enumerator name="no" code="no  " description="Do not save the file."/>
      <enumerator name="ask" code="ask " description="Ask the user."/>
    </enumeration>
  </suite>
</dictionary>`;

  const result = parseSdefXml(xml);
  const enumeration = result.suites[0].enumerations[0];
  assert.equal(enumeration.name, "save options");
  assert.equal(enumeration.enumerators.length, 3);
  assert.equal(enumeration.enumerators[0].name, "yes");
});

test("parseSdefXml: parses command parameters", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test">
  <suite name="Standard Suite" code="core" description="Standard">
    <command name="move" code="coremove" description="Move an object to a new location.">
      <direct-parameter type="specifier" description="the object to move"/>
      <parameter name="to" code="insh" type="specifier" description="the new location" optional="no"/>
    </command>
  </suite>
</dictionary>`;

  const result = parseSdefXml(xml);
  const cmd = result.suites[0].commands[0];
  assert.equal(cmd.name, "move");
  assert.equal(cmd.parameters.length, 1);
  assert.equal(cmd.parameters[0].name, "to");
  assert.equal(cmd.parameters[0].optional, false);
});

test("parseSdefXml: handles self-closing tags", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test">
  <suite name="Test" code="test" description="Test">
    <class name="item" code="cobj" description="A basic item" plural="items">
      <property name="id" code="ID  " type="integer" description="The unique ID" access="r"/>
    </class>
  </suite>
</dictionary>`;

  const result = parseSdefXml(xml);
  assert.equal(result.suites[0].classes[0].properties[0].name, "id");
});

test("parseSdefXml: handles XML entities in attributes", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test &amp; App">
  <suite name="Test" code="test" description="Commands for the &quot;Test&quot; suite">
  </suite>
</dictionary>`;

  const result = parseSdefXml(xml);
  assert.equal(result.application, "Test & App");
  assert.equal(result.suites[0].description, 'Commands for the "Test" suite');
});

// --- CRUDE classification ---

test("classifySdefCommand: classifies 'get' as READ", () => {
  const result = classifySdefCommand({
    name: "get",
    code: "getd",
    description: "Get data from an object.",
    parameters: [],
  });
  assert.equal(result.endpoint, "READ");
  assert.equal(result.confidence, "high");
});

test("classifySdefCommand: classifies 'set' as UPDATE", () => {
  const result = classifySdefCommand({
    name: "set",
    code: "setd",
    description: "Set an object's data.",
    parameters: [],
  });
  assert.equal(result.endpoint, "UPDATE");
  assert.equal(result.confidence, "high");
});

test("classifySdefCommand: classifies 'make' as CREATE", () => {
  const result = classifySdefCommand({
    name: "make",
    code: "crel",
    description: "Create a new object.",
    parameters: [],
  });
  assert.equal(result.endpoint, "CREATE");
  assert.equal(result.confidence, "high");
});

test("classifySdefCommand: classifies 'delete' as DELETE", () => {
  const result = classifySdefCommand({
    name: "delete",
    code: "delo",
    description: "Delete an object.",
    parameters: [],
  });
  assert.equal(result.endpoint, "DELETE");
  assert.equal(result.confidence, "high");
});

test("classifySdefCommand: classifies 'move' as EXECUTE", () => {
  const result = classifySdefCommand({
    name: "move",
    code: "move",
    description: "Move an object to a new location.",
    parameters: [],
  });
  assert.equal(result.endpoint, "EXECUTE");
  assert.equal(result.confidence, "medium");
});

test("classifySdefCommand: classifies unknown command as EXECUTE with low confidence", () => {
  const result = classifySdefCommand({
    name: "bounce",
    code: "bnce",
    description: "Bounce a message back to the sender.",
    parameters: [],
  });
  assert.equal(result.endpoint, "EXECUTE");
  assert.equal(result.confidence, "low");
  assert.ok(result.reviewReasons.length > 0);
});

test("classifySdefCommand: uses description hints for ambiguous commands", () => {
  const result = classifySdefCommand({
    name: "check for new mail",
    code: "chml",
    description: "Retrieve new messages from mail servers.",
    parameters: [],
  });
  assert.equal(result.endpoint, "READ");
  assert.equal(result.confidence, "medium");
});

// --- sdefToOperations ---

test("sdefToOperations: generates read operations from read-only properties", () => {
  const sdef = parseSdefXml(`<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test">
  <suite name="Test" code="test" description="Test">
    <class name="message" code="mssg" description="An email message" plural="messages">
      <property name="subject" code="subj" type="text" description="The subject" access="r"/>
    </class>
  </suite>
</dictionary>`);

  const { operations } = sdefToOperations(sdef);
  const readOps = operations.filter((op) => op.endpoint === "READ");
  const getSubject = readOps.find((op) => op.operation_name === "get_message_subject");
  assert.ok(getSubject, "Expected get_message_subject operation");
  assert.equal(getSubject?.params.length, 1);
  assert.match(getSubject?.maps_to ?? "", /native-applescript:get_property:message\.subject/);
});

test("sdefToOperations: generates read and write operations from rw properties", () => {
  const sdef = parseSdefXml(`<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test">
  <suite name="Test" code="test" description="Test">
    <class name="message" code="mssg" description="An email message" plural="messages">
      <property name="read status" code="isrd" type="boolean" description="Has the message been read?" access="rw"/>
    </class>
  </suite>
</dictionary>`);

  const { operations } = sdefToOperations(sdef);
  const getOp = operations.find((op) => op.operation_name === "get_message_read_status");
  const setOp = operations.find((op) => op.operation_name === "set_message_read_status");
  assert.ok(getOp, "Expected get_message_read_status");
  assert.ok(setOp, "Expected set_message_read_status");
  assert.equal(getOp?.endpoint, "READ");
  assert.equal(setOp?.endpoint, "UPDATE");
});

test("sdefToOperations: generates element listing operations", () => {
  const sdef = parseSdefXml(`<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test">
  <suite name="Test" code="test" description="Test">
    <class name="account" code="mact" description="An account" plural="accounts">
      <element type="mailbox" access="r"/>
    </class>
  </suite>
</dictionary>`);

  const { operations } = sdefToOperations(sdef);
  const listOp = operations.find((op) => op.operation_name === "list_account_mailboxes");
  assert.ok(listOp, "Expected list_account_mailboxes operation");
  assert.equal(listOp?.endpoint, "READ");
});

test("sdefToOperations: generates command operations", () => {
  const sdef = parseSdefXml(`<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test">
  <suite name="Standard Suite" code="core" description="Standard">
    <command name="delete" code="delo" description="Delete an object.">
      <direct-parameter type="specifier" description="the object to delete"/>
    </command>
  </suite>
</dictionary>`);

  const { operations } = sdefToOperations(sdef);
  const deleteOp = operations.find((op) => op.operation_name === "delete");
  assert.ok(deleteOp, "Expected delete operation");
  assert.equal(deleteOp?.endpoint, "DELETE");
  assert.equal(deleteOp?.danger_level, "destructive");
  assert.match(deleteOp?.maps_to ?? "", /native-applescript:command:delete/);
});

test("sdefToOperations: respects suite filter", () => {
  const sdef = parseSdefXml(`<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test">
  <suite name="Suite A" code="suta" description="Suite A">
    <command name="alpha" code="alfa" description="Alpha command."/>
  </suite>
  <suite name="Suite B" code="sutb" description="Suite B">
    <command name="beta" code="beta" description="Beta command."/>
  </suite>
</dictionary>`);

  const { operations } = sdefToOperations(sdef, { suiteFilter: ["Suite A"] });
  assert.equal(operations.length, 1);
  assert.equal(operations[0].operation_name, "alpha");
});

test("sdefToOperations: can exclude properties and elements", () => {
  const sdef = parseSdefXml(`<?xml version="1.0" encoding="UTF-8"?>
<dictionary title="Test">
  <suite name="Test" code="test" description="Test">
    <command name="get" code="getd" description="Get data."/>
    <class name="item" code="cobj" description="An item" plural="items">
      <property name="name" code="pnam" type="text" description="Name" access="r"/>
      <element type="subitem" access="r"/>
    </class>
  </suite>
</dictionary>`);

  const { operations } = sdefToOperations(sdef, {
    includeProperties: false,
    includeElements: false,
  });
  // Should only have the command, not properties or elements
  assert.equal(operations.length, 1);
  assert.equal(operations[0].operation_name, "get");
});

// --- Real Mail.sdef integration test ---

test("parseSdefFile: parses real Mail.sdef", async (t) => {
  try {
    await access(MAIL_SDEF_PATH, constants.R_OK);
  } catch {
    t.skip("Mail.sdef is not readable - skipping integration test.");
    return;
  }

  const sdef = await parseSdefFile(MAIL_SDEF_PATH);
  assert.equal(sdef.application, "Mail");
  assert.ok(sdef.suites.length > 0, "Expected at least one suite");

  // Mail.app typically has a "Mail" suite and "Standard Suite"
  const suiteNames = sdef.suites.map((s) => s.name);
  assert.ok(suiteNames.some((n) => n.includes("Mail") || n.includes("Standard")),
    `Expected a Mail or Standard suite, got: ${suiteNames.join(", ")}`);

  const classes = sdef.suites.flatMap((suite) => suite.classes);
  const account = classes.find((cls) => cls.name === "account");
  const application = classes.find((cls) => cls.name === "application");
  assert.ok(account?.properties.some((p) => p.name === "email addresses"));
  assert.ok(application?.properties.some((p) => p.name === "inbox" && p.access === "r"));
  assert.ok(application?.elements.some((e) => e.type === "account"));

  const { operations, warnings } = sdefToOperations(sdef);
  assert.ok(operations.length > 0, "Expected at least one operation from Mail.sdef");
  for (const name of ["get_account_email_addresses", "get_application_inbox", "list_application_accounts"]) {
    assert.equal(operations.filter((op) => op.operation_name === name).length, 1, name);
  }

  // Should have some READ operations (property access, 'get' command)
  const readOps = operations.filter((op) => op.endpoint === "READ");
  assert.ok(readOps.length > 0, "Expected READ operations from Mail.sdef");

  console.log(`  Mail.sdef: ${sdef.suites.length} suites, ${operations.length} operations, ${warnings.length} warnings`);
});
