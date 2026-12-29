import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { interrogateServer } from "../src/interrogate.js";
import type { InterrogationConfig } from "../src/types.js";

const config: InterrogationConfig = {
  name: "auth-test",
  server_url: "https://example.invalid/mcp",
  transport: { type: "streamable_http" },
};
const bearer = { type: "bearer", token_env: "TEST_TOKEN" } as const;
const missing = "${env:UNSET_VAR}";

const originalEnv = process.env;
test.before(() => {
  process.env = { ...originalEnv, TEST_TOKEN: "fresh-token", TEST_PROJECT: "project-1" };
  delete process.env.UNSET_VAR;
});
test.after(() => { process.env = originalEnv; });

// Exercise the HTTP transport without opening a socket.
async function toolsListHeaders(t: TestContext, input: InterrogationConfig): Promise<Headers> {
  let headers: Headers | undefined;
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "initialize") {
      const result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "test", version: "1" },
      };
      return Response.json({ jsonrpc: "2.0", id, result });
    }
    assert.equal(method, "tools/list");
    headers = new Headers(init.headers);
    return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
  });
  await interrogateServer(input);
  assert.ok(headers);
  return headers;
}

for (const name of ["Authorization", "authorization", "aUtHoRiZaTiOn"]) {
  test(`bearer auth replaces ${name} without resolving its placeholder`, async (t) => {
    const headers = await toolsListHeaders(t, {
      ...config,
      auth: bearer,
      headers: { [name]: missing, "X-Project": "${env:TEST_PROJECT}" },
    });
    assert.equal(headers.get("Authorization"), "Bearer fresh-token");
    assert.equal(headers.get("X-Project"), "project-1");
  });
}

test("a custom bearer header replaces all case variants and leaves Authorization alone", async (t) => {
  const headers = await toolsListHeaders(t, {
    ...config,
    auth: { ...bearer, header: "X-Token", prefix: "Token " },
    headers: { "x-token": missing, "X-TOKEN": "stale", Authorization: "Basic existing" },
  });
  assert.equal(headers.get("X-Token"), "Token fresh-token");
  assert.equal(headers.get("Authorization"), "Basic existing");
});

test("bearer auth still requires env vars for other headers", async () => {
  await assert.rejects(
    interrogateServer({ ...config, auth: bearer, headers: { Authorization: missing, "X-Custom": missing } }),
    /UNSET_VAR.*X-Custom/,
  );
});

test("a custom bearer header still requires env vars for Authorization", async () => {
  await assert.rejects(
    interrogateServer({ ...config, auth: { ...bearer, header: "X-Token" }, headers: { Authorization: missing } }),
    /UNSET_VAR.*Authorization/,
  );
});

test("without bearer auth, Authorization still requires its env var", async () => {
  await assert.rejects(interrogateServer({ ...config, headers: { Authorization: missing } }), /UNSET_VAR.*Authorization/);
});
