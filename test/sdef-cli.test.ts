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

test("sdef CLI: reject a missing --app value or a blank name without --sdef", async () => {
  await assert.rejects(runCli("--app", "--out", "."), /Missing value for --app/);
  await assert.rejects(runCli("--app", "  ", "--out", "."), /Either --sdef .* or --app .* is required/);
});
