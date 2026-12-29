import assert from "node:assert/strict";
import test from "node:test";

import { normalizeTools, type RawTool } from "../src/interrogate.js";

function params(inputSchema: RawTool["inputSchema"]) {
  const { operations } = normalizeTools([{ name: "get_fixture", inputSchema }]);
  return Object.fromEntries(operations[0].params.map((param) => [param.original_name, param]));
}

test("modern $ref siblings narrow numeric bounds and enums while overriding annotations", () => {
  const inputSchema = {
    $schema: "https://json-schema.org/draft/2019-09/schema",
    $defs: {
      A: { type: "integer", minimum: 5, maximum: 15, description: "base", default: 7 },
      B: { $ref: "#/$defs/A", minimum: 6, maximum: 20 },
      Code: { type: "string", enum: ["aa", "ab", "ac"], pattern: "^a" },
    },
    properties: {
      count: { $ref: "#/$defs/A", type: "number", minimum: 1, maximum: 10, description: "local" },
      limit: { $ref: "#/$defs/B", minimum: 3, maximum: 25, default: 9 },
      code: { $ref: "#/$defs/Code", enum: ["ab", "bb"], pattern: "b$" },
    },
    required: ["count"],
  };
  const original = structuredClone(inputSchema);
  const { count, limit, code } = params(inputSchema);
  assert.deepEqual([count.type, count.minimum, count.maximum, count.description, count.default, count.required],
    ["integer", 5, 10, "local", 7, true]);
  assert.deepEqual([limit.minimum, limit.maximum, limit.description, limit.default], [6, 15, "base", 9]);
  assert.deepEqual(code.enum, ["ab"]);
  const pattern = new RegExp(code.pattern!);
  assert.ok(pattern.test("ab"));
  assert.ok(!pattern.test("ac") && !pattern.test("bb"));
  assert.deepEqual(inputSchema, original);
});

test("numeric backreferences stay local to a sibling pattern after a referenced capture", () => {
  const { code } = params({
    $defs: { Code: { type: "string", pattern: "(x)" } },
    properties: { code: { $ref: "#/$defs/Code", pattern: "^(a)\\1x$" } },
  });
  const pattern = new RegExp(code.pattern!);
  assert.ok(pattern.test("aax"));
  assert.ok(!pattern.test("abx"));
});

test("referenced and sibling patterns can reuse a named capture independently", () => {
  const { code } = params({
    $defs: { Code: { type: "string", pattern: "(?<g>a)\\k<g>" } },
    properties: { code: { $ref: "#/$defs/Code", pattern: "(?<g>b)\\k<g>" } },
  });
  const pattern = new RegExp(code.pattern!);
  assert.ok(pattern.test("aabb"));
  assert.ok(pattern.test("bb-aa"));
  assert.ok(!pattern.test("aab"));
  assert.ok(!pattern.test("abb"));
});

test("pattern intersection counts captures inside assertions and skips classes and escapes", () => {
  const { code } = params({
    properties: {
      code: {
        type: "string",
        allOf: [{ pattern: /[(](?=(x))/.source }, { pattern: /(?<=\()(?<letter>x)/.source }],
        pattern: /^\(x(a)(b)\2\1\\1$/.source,
      },
    },
  });
  const pattern = new RegExp(code.pattern!);
  assert.ok(pattern.test("(xabba\\1"));
  assert.ok(!pattern.test("(xabaa\\1"));
});

test("other patterns cannot turn legacy escapes into backreferences", () => {
  const { code } = params({
    $defs: { Code: { type: "string", pattern: "(?<g>a)" } },
    properties: { code: { $ref: "#/$defs/Code", pattern: "^(a)\\1\\8\\2\\k<g>$" } },
  });
  const pattern = new RegExp(code.pattern!);
  assert.ok(pattern.test("aa8\x02k<g>"));
  assert.ok(!pattern.test("aa8aa"));
});

test("Draft-07 ignores $ref siblings and an explicit modern dialect also applies to definitions", () => {
  const schema = {
    definitions: { A: { type: "integer", minimum: 5, description: "base" } },
    properties: { x: { $ref: "#/definitions/A", minimum: 9, description: "local" } },
  };
  for (const $schema of [undefined, "http://json-schema.org/draft-07/schema#"]) {
    const { x } = params({ ...schema, $schema });
    assert.deepEqual([x.type, x.minimum, x.description], ["integer", 5, "base"]);
  }
  const { x } = params({ ...schema, $schema: "https://json-schema.org/draft/2020-12/schema" });
  assert.deepEqual([x.minimum, x.description], [9, "local"]);
});

test("local pointers decode fragments, escaped tokens and nested zod property paths", () => {
  const result = params({
    $defs: {
      "x/~ y": { type: "string", format: "uri" },
      "~1": { type: "boolean" },
    },
    properties: {
      route: { $ref: "#/%24defs/x~1~0%20y" },
      escaped: { $ref: "#/$defs/~01" },
      group: { type: "object", properties: { "a/b": { $ref: "#/properties/route" } } },
      copy: { $ref: "#/properties/group/properties/a%7E1b" },
    },
  });
  assert.equal(result.escaped.type, "boolean");
  assert.equal(result.copy.type, "string");
  assert.equal(result.copy.format, "uri");
  assert.equal(result.copy.source_path, "inputSchema.properties.copy");
});

test("Pydantic allOf and nullable anyOf keep constraints and property annotations", () => {
  const { item, nullable, reversed, combined, union } = params({
    $defs: { A: { type: "integer", minimum: 5, description: "base" } },
    properties: {
      item: { allOf: [{ $ref: "#/$defs/A" }], description: "outer" },
      nullable: { anyOf: [{ $ref: "#/$defs/A" }, { type: "null" }], default: null },
      reversed: { anyOf: [{ type: "null" }, { $ref: "#/properties/item" }] },
      combined: { allOf: [{ $ref: "#/$defs/A" }, { minimum: 2, maximum: 12 }], minimum: 7 },
      union: { anyOf: [{ $ref: "#/$defs/A" }, { type: "string" }, { type: "null" }] },
    },
  });
  assert.deepEqual([item.type, item.description], ["integer", "outer"]);
  assert.deepEqual([nullable.type, nullable.minimum, nullable.default], ["integer", 5, null]);
  assert.deepEqual([reversed.type, reversed.description], ["integer", "outer"]);
  assert.deepEqual([combined.type, combined.minimum, combined.maximum], ["integer", 7, 12]);
  assert.equal(union.type, "object");
  assert.equal(union.minimum, undefined);
});

test("malformed, external, inherited and cyclic pointers do not escape the input schema", () => {
  const inherited = Object.create({ hidden: { type: "boolean" } });
  const result = params({
    $defs: { inherited, "bad~2": { type: "number" } },
    properties: {
      cycle: { allOf: [{ $ref: "#/properties/loop" }] },
      loop: { $ref: "#/properties/cycle" },
      inherited: { $ref: "#/$defs/inherited/hidden" },
      invalid: { $ref: "#/$defs/bad~2" },
      malformed: { $ref: "#/$defs/%E0%A4" },
      external: { $ref: "https://example.invalid/schema#/$defs/foo" },
    },
  });
  for (const param of Object.values(result)) assert.equal(param.type, "object");
});
