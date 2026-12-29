/**
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import type { SdefParseResult } from "../src/sdef-parser.js";
import type { TemplateOverridesDocument } from "../src/template-generator.js";
import type { DiscoveryBundle } from "../src/types.js";

const runCli = (...args: string[]) =>
  promisify(execFile)(process.execPath, ["--import", "tsx", "src/sdef-cli.ts", ...args]);

const bundled = "Mail.app/Contents/Resources/Terms.sdef";
for (const { scenario, file, app, title, suffix = "", expected } of [
  { scenario: "--app overrides the bundle and title", file: bundled, app: "  My Mail  ", expected: "My Mail" },
  { scenario: "the bundle overrides the title", file: bundled, expected: "Mail" },
  {
    scenario: "trailing slashes and an empty title preserve the bundle name",
    file: bundled,
    suffix: "///",
    title: "",
    expected: "Mail",
  },
  {
    scenario: "blank --app uses the nested bundle",
    file: "Host.app/Contents/Helpers/Visual Studio Code.APP/Contents/Resources/Code.sdef",
    app: "  ",
    expected: "Visual Studio Code",
  },
  { scenario: "a standalone file uses the dictionary title", file: "Terms.sdef", app: "", expected: "Mail Terminology" },
  { scenario: "an untitled standalone file uses its stem", file: "Terms.sdef", title: "", expected: "Terms" },
]) {
  test(`sdef CLI: ${scenario}`, async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-sdef-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const sdefPath = path.join(dir, file);
    await mkdir(path.dirname(sdefPath), { recursive: true });
    await writeFile(sdefPath, `<dictionary title="${title ?? "Mail Terminology"}">
      <suite name="Standard Suite"><command name="get"/></suite>
    </dictionary>`);

    const args = ["--sdef", sdefPath + suffix, "--out", dir];
    if (app !== undefined) args.push("--app", app);
    const { stdout } = await runCli(...args);
    const readJson = async (name: string) => JSON.parse(await readFile(path.join(dir, name), "utf8"));
    const bundle = await readJson("discovery-bundle.json");
    assert.equal(bundle.source.name, expected);
    assert.equal(bundle.source.server.name, expected);
    assert.equal(bundle.source.server_url, `native-applescript://${expected}`);
    assert.equal(bundle.normalized_bundle.operations[0].description, `Execute the 'get' command in ${expected}.`);
    assert.deepEqual((await readJson("capture-metadata.json")).source, bundle.source);
    assert.equal((await readJson("sdef-parsed.json")).application, expected);
    assert.equal(JSON.parse(stdout).application, expected);
  });
}

test("sdef CLI: cross-suite extensions appear once in the parsed file and discovery bundle", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-sdef-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sdefPath = path.join(dir, "Terms.sdef");
  await writeFile(sdefPath, `<dictionary>
    <suite name="Extra">
      <class-extension extends="account">
        <property name="enabled" type="boolean"/>
        <element type="mailbox"/>
        <element type="rule"/>
      </class-extension>
    </suite>
    <suite name="Base"><class name="account"><element type="mailbox"/></class></suite>
  </dictionary>`);

  await runCli("--sdef", sdefPath, "--out", dir);
  const parsed: SdefParseResult = JSON.parse(await readFile(path.join(dir, "sdef-parsed.json"), "utf8"));
  assert.deepEqual(parsed.suites[0].classes, []);
  const [account] = parsed.suites[1].classes;
  assert.deepEqual(account.properties.map((p) => p.name), ["enabled"]);
  assert.deepEqual(account.elements.map((e) => e.type), ["mailbox", "rule"]);
  const bundle: DiscoveryBundle = JSON.parse(await readFile(path.join(dir, "discovery-bundle.json"), "utf8"));
  assert.deepEqual(bundle.normalized_bundle.operations.map((op) => op.maps_to), [
    "native-applescript:get_property:account.enabled",
    "native-applescript:set_property:account.enabled",
    "native-applescript:list_elements:account.mailbox",
    "native-applescript:list_elements:account.rule",
  ]);
  await assert.rejects(readFile(path.join(dir, "templates.json")), { code: "ENOENT" });
});

test("sdef CLI: --generate-templates writes matching overrides alongside discovery", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-sdef-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sdefPath = path.join(dir, "Terms.sdef");
  await writeFile(sdefPath, `<dictionary><suite>
    <class name="application"/>
    <class-extension extends="application"><element type="mailbox"/></class-extension>
    <class name="mailbox"><property name="unread count" type="integer" access="r"/></class>
  </suite></dictionary>`);

  await runCli("--sdef", sdefPath, "--app", "My Mail", "--out", dir, "--generate-templates");
  const bundle: DiscoveryBundle = JSON.parse(await readFile(path.join(dir, "discovery-bundle.json"), "utf8"));
  const doc: TemplateOverridesDocument = JSON.parse(await readFile(path.join(dir, "templates.json"), "utf8"));
  assert.equal(doc.schema_version, "1.0.0-draft");
  assert.deepEqual(Object.keys(doc.templates), bundle.normalized_bundle.operations.map((op) => op.operation_name));
  assert.ok(doc.templates.list_application_mailboxes.script.includes('Application("My Mail")'));
  assert.ok(doc.templates.get_mailbox_unread_count.script.includes(".unreadCount()"));
});

test("sdef CLI: reject a missing --app value or a blank name without --sdef", async () => {
  await assert.rejects(runCli("--app", "--out", "."), /Missing value for --app/);
  await assert.rejects(runCli("--app", "  ", "--out", "."), /Either --sdef .* or --app .* is required/);
});
