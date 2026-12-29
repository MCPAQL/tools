import assert from "node:assert/strict";
import test from "node:test";

import { importToolCatalog } from "../src/catalog-import.js";
import type { StdioTransportConfig } from "../src/types.js";

function capture(launch: Partial<StdioTransportConfig>) {
  const transport: StdioTransportConfig = { type: "stdio", command: "server", ...launch };
  const original = structuredClone(transport);
  const bundle = importToolCatalog({ config: { name: "local", transport }, catalogText: "[]" });
  assert.deepEqual(transport, original);
  return {
    redacted: bundle.source.capture_config_redacted.transport as StdioTransportConfig,
    warnings: bundle.normalized_bundle.warnings,
    serialized: JSON.stringify(bundle),
  };
}

test("secret flags mask dash-prefixed, quoted and short-option credentials across launch fields", () => {
  const { redacted, warnings, serialized } = capture({
    command: 'server --password "hunter 2" --client-secret=\'secret phrase\' -k -dash- --auth "two words" --verbose',
    args: ["--password", "-hunter2-", "-k", "short-value", "-k=assigned", "-kattached", "--auth", "auth-value", "--port", "3000"],
  });
  assert.equal(redacted.command, "server --password <redacted> --client-secret=<redacted> -k <redacted> --auth <redacted> --verbose");
  assert.deepEqual(redacted.args, [
    "--password", "<redacted>", "-k", "<redacted>", "-k=<redacted>", "-k<redacted>", "--auth", "<redacted>", "--port", "3000",
  ]);
  assert.deepEqual(warnings.map((w) => [w.code, w.severity]), [["LAUNCH_CONFIG_REDACTED", "warning"]]);
  for (const secret of ["hunter", "phrase", "dash", "words", "short-value", "assigned", "attached", "auth-value"]) {
    assert.ok(!serialized.includes(secret));
  }
});

test("credential-bearing auth flags redact their values and warn even without a known token prefix", () => {
  for (const flag of [
    "--auth-header", "--auth-token", "--auth-key", "--auth-secret", "--auth-cookie",
    "--auth-basic", "--auth-value", "--basic-auth", "--auth", "--proxy_auth_header",
  ]) {
    const { redacted, warnings, serialized } = capture({ args: [flag, "Bearer private-value"] });
    assert.deepEqual(redacted.args, [flag, "<redacted>"]);
    assert.ok(!serialized.includes("private-value"));
    assert.deepEqual(warnings.map((w) => w.code), ["LAUNCH_CONFIG_REDACTED"]);
  }
  assert.equal(capture({ command: 'server --auth-header="Bearer private-value"' }).redacted.command,
    "server --auth-header=<redacted>");
});

test("URL credentials end at the final authority @ and leave paths and queries alone", () => {
  const { redacted, serialized } = capture({
    command: "server --db postgres://u:p@ss@h/db --url=https://tok123@host",
    args: ["postgres://u:p@ss@h", "https://tok123@host:444/a@b", "https://host/a@b", "https://host?name=a@b"],
  });
  assert.equal(redacted.command, "server --db postgres://<redacted>@h/db --url=https://<redacted>@host");
  assert.deepEqual(redacted.args, [
    "postgres://<redacted>@h", "https://<redacted>@host:444/a@b", "https://host/a@b", "https://host?name=a@b",
  ]);
  assert.ok(!serialized.includes("ss@h") && !serialized.includes("tok123"));

  const bundle = importToolCatalog({
    config: { name: "http", server_url: "https://tok123@host/mcp", transport: { type: "streamable_http" } },
    catalogText: "[]",
  });
  assert.ok(!JSON.stringify(bundle).includes("tok123"));
  assert.equal(bundle.source.server_url, "https://host/mcp");
  assert.equal(bundle.source.server_url, bundle.source.capture_config_redacted.server_url);
  assert.deepEqual(bundle.normalized_bundle.warnings, []);
});

test("boolean flags, auth lookalikes, Docker settings and relative paths survive without a warning", () => {
  const args = [
    "--no-auth", "/srv/data", "--auth-mode", "basic", "--author", "me", "--oauth-port", "3000",
    "--auth-mode=none", "--author=me", "--oauth-port=4000", "-e", "MODE=fast",
    ...["type", "method", "provider", "scheme", "url", "endpoint", "port", "host", "domain",
      "region", "flow", "scope", "scopes", "timeout"].flatMap((name) => ["--auth-" + name, "value"]),
  ];
  const command = "docker run  -e MODE=fast --env REGION=us image " + args.join(" ");
  const env = { PASSWORD: "${env:SOURCE_PASSWORD}" };
  const { redacted, warnings } = capture({ command, args, env, cwd: "../local" });
  assert.deepEqual(redacted, { type: "stdio", command, args, env, cwd: "../local" });
  assert.deepEqual(warnings, []);
});

test("Docker env options still redact credentials in args and command", () => {
  const { redacted, serialized } = capture({
    command: 'docker run -e API_KEY="hidden value" --env MODE=fast image',
    args: ["-e", "MODE=fast", "-e", "TOKEN=hidden", "--env=DB_PASSWORD=hidden", "image"],
  });
  assert.equal(redacted.command, "docker run -e API_KEY=<redacted> --env MODE=fast image");
  assert.deepEqual(redacted.args, ["-e", "MODE=fast", "-e", "TOKEN=<redacted>", "--env=DB_PASSWORD=<redacted>", "image"]);
  assert.ok(!serialized.includes("hidden"));
});

test("quoting an entire option, environment assignment or shell command cannot expose a secret", () => {
  for (const command of [
    'server "--password" "hidden value"',
    'docker run -e "PASSWORD=hidden value" image',
    'sh -c "server --password hidden"',
  ]) {
    const { serialized, warnings } = capture({ command });
    assert.ok(!serialized.includes("hidden"));
    assert.equal(warnings.length, 1);
  }
  const safe = 'docker run -e "MODE=fast" image --author "A B"';
  assert.equal(capture({ command: safe }).redacted.command, safe);
});

test("absolute cwd is redacted on POSIX and Windows and each changed launch field alone triggers a warning", () => {
  for (const cwd of ["/Users/local/private", "C:\\Users\\local\\private", "\\\\host\\share\\private"]) {
    const { redacted, warnings, serialized } = capture({ cwd });
    assert.equal(redacted.cwd, "<redacted>");
    assert.ok(!serialized.includes("private"));
    assert.deepEqual(warnings.map((w) => w.code), ["LAUNCH_CONFIG_REDACTED"]);
  }
  for (const launch of [
    { command: "server --password -hunter2-" },
    { args: ["--token", "plain"] },
    { env: { MODE: "fixed" } },
  ]) {
    const { warnings } = capture(launch);
    assert.deepEqual(warnings.map((w) => w.code), ["LAUNCH_CONFIG_REDACTED"]);
  }
});
