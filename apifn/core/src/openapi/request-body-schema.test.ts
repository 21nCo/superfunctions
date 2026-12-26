import { describe, expect, it } from "vitest";
import * as core from "../index.js";
import { compileBodySchema, createOpenAPIRequestValidator, loadContract, OpenAPIRequestValidatorContractError, readJsonBody } from "./request-validator.js";

type Json = Record<string, unknown>;

const describeBody = (schema: unknown, components: Json = {}): Json => ({
  openapi: "3.1.0",
  info: { title: "Bodies", version: "1.0.0" },
  components,
  paths: { "/items": { post: { requestBody: { content: { "application/json": { schema } } }, responses: { 200: { description: "ok" } } } } },
});
const compile = async (schema: unknown, components?: Json, externalReferences?: ReadonlyMap<string, string>) =>
  (await compiler(schema, components, externalReferences))();
/** Compiles the same schema at each call, sharing the known rules. */
const compiler = async (schema: unknown, components?: Json, externalReferences?: ReadonlyMap<string, string>) => {
  const { facts } = await loadContract(JSON.stringify(describeBody(schema, components)), { externalReferences });
  const place = ["paths", "/items", "post", "requestBody", "content", "application/json", "schema"];
  const known = new Map();
  return () => compileBodySchema(place.reduce((source, key) => source.member(key), facts.source), "body", facts, known);
};
const read = async (schema: unknown, text: string, components?: Json) => readJsonBody(text, await compile(schema, components));
const issuesOf = async (schema: unknown, text: string, components?: Json) =>
  (await read(schema, text, components)).issues.map(({ path, message }) => [path, message]);
const accepts = async (schema: unknown, text: string, components?: Json) => (await issuesOf(schema, text, components)).length === 0;

const USER = {
  type: "object",
  required: ["name"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 2 },
    age: { type: ["integer", "null"], minimum: 0 },
    tags: { type: "array", items: { type: "string", enum: ["a", "b"] }, maxItems: 2, uniqueItems: true },
    "a/b~c": { type: "boolean" },
  },
};

it("is used by the validator but not exported by the package", async () => {
  expect(core).not.toHaveProperty("compileBodySchema");
  expect(core).not.toHaveProperty("readJsonBody");
  await expect(createOpenAPIRequestValidator(describeBody({ allOf: [{ type: "string" }] }))).rejects.toThrow("'allOf'");
});

describe("supported schemas", () => {
  const ref = { $ref: "#/components/schemas/S" };
  it.each<[string, unknown, string[], string[]]>([
    ["text", { type: "string", minLength: 2, maxLength: 3, pattern: "^[a-z😀]+$" }, ['"ab"', '"a😀b"', '"\\u0061b"'], ['"a"', '"abcd"', '"AB"', "1", "null", "[]"]],
    ["format", { type: "string", format: "uuid" }, ['"00000000-0000-4000-8000-000000000001"'], ['"x"']],
    ["integer", { type: "integer", minimum: 1, exclusiveMaximum: 5 }, ["1", "4.0", "40e-1"], ["0", "5", "1.5", '"1"', "true"]],
    ["int32", { type: "integer", format: "int32" }, ["2147483647"], ["2147483648"]],
    ["number", { type: "number", exclusiveMinimum: 0, maximum: 1, multipleOf: 0.1 }, ["0.3", "1"], ["0", "-0.1", "0.35", "1.1"]],
    ["boolean", { type: "boolean" }, ["true", "false"], ["0", '"true"', "null"]],
    ["null", { type: "null" }, ["null"], ["false", '"null"', "0"]],
    ["nullable", { type: ["object", "null"] }, ["null", "{}"], ["[]", '""']],
    ["several types", { type: ["string", "array"], items: { type: "null" }, maxLength: 1 }, ['"a"', "[null]"], ['"ab"', "[1]", "{}"]],
    ["enum", { enum: ["a", 1, null, true] }, ['"a"', "1.0", "null", "true"], ['"1"', "2", "false", "{}"]],
    ["const", { const: 0.1 }, ["0.1", "1e-1"], ["0.2", '"0.1"']],
    ["list", { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 2 }, ["[1]", " [ 1 , 2 ] "], ["[]", "[1,2,3]", '["1"]', "{}"]],
    ["unique list", { type: "array", items: { type: ["string", "number"] }, uniqueItems: true }, ['[1,"1"]'], ["[1,1.0]", '["a","\\u0061"]']],
    ["object", { type: "object", properties: { a: { type: "integer" } }, required: ["a", "b"] }, ['{"a":1,"b":[{}]}'], ['{"a":1}', '{"a":"1","b":1}']],
    ["closed object", { type: "object", additionalProperties: false }, ["{}", " { } "], ['{"a":1}', '{"constructor":1}', '{"__proto__":1}']],
    ["map", { type: "object", additionalProperties: { type: "integer" } }, ['{"x":1}'], ['{"x":"1"}']],
    ["reference", { ...ref, description: "d", "x-note": 1 }, ["1"], ["0"]],
    ["shared schema", { type: "object", properties: { a: ref, b: { type: "array", items: ref } } }, ['{"a":1,"b":[1]}'], ['{"a":0}', '{"b":[0]}']],
  ])("%s", async (_name, schema, valid, invalid) => {
    const rule = await compile(schema, { schemas: { S: { type: "integer", minimum: 1 } } });
    for (const text of valid) expect(readJsonBody(text, rule), text).toEqual({ value: JSON.parse(text), issues: [] });
    for (const text of invalid) {
      const { issues } = readJsonBody(text, rule);
      expect(issues.length, text).toBeGreaterThan(0);
      for (const issue of issues) expect(issue).toMatchObject({ code: "invalid_body", location: "body", path: expect.any(String) });
    }
  });

  it("reads a schema and its own references from an external document", async () => {
    const url = "https://example.invalid/s.json";
    const external = new Map([[url, JSON.stringify({ Node: { type: "object", properties: { next: { $ref: "#/Node" }, n: { $ref: "#/N" } } }, N: { type: "integer", minimum: 3 } })]]);
    const rule = await compile({ $ref: `${url}#/Node` }, {}, external);
    expect(readJsonBody('{"next":{"n":3}}', rule).issues).toEqual([]);
    expect(readJsonBody('{"next":{"n":2}}', rule).issues).toMatchObject([{ path: "/next/n" }]);
  });
});

describe("JSON values", () => {
  it.each(["", " ", "{", '{"name":"test-secret"', "{'a':1}", "[1,]", "01", '"\u0001"', "nul", "{} x", "NaN"])("refuses malformed text %j", async (text) => {
    expect(await read(USER, text)).toEqual({
      value: undefined, issues: [{ code: "malformed_body", location: "body", path: "", message: "Body must be valid JSON" }],
    });
  });

  it("points at each failure without repeating the body", async () => {
    expect(await issuesOf(USER, '{"name":"q","age":-1,"tags":["a","zz","a"],"a/b~c":3,"hidden-name":1}')).toEqual([
      ["/name", "String length must be at least 2"],
      ["/age", "Value must be at least 0"],
      ["/tags/1", 'Value must be one of ["a","b"]'],
      ["/tags", "Array must contain at most 2 item(s)"],
      ["/tags", "Array items must be unique"],
      ["/a~1b~0c", "Expected type boolean"],
      ["", "Object must not have properties that are not declared"],
    ]);
    expect(await issuesOf(USER, "[]")).toEqual([["", "Expected type object"]]);
    expect(await issuesOf(USER, "{}")).toEqual([["", "Required property 'name' is missing"]]);
    const map = { type: "object", additionalProperties: { type: "object", properties: { n: { type: "integer" } } } };
    expect(await issuesOf(map, '{"hidden-name":{"n":"x"}}')).toEqual([["", "Expected type integer"]]);
  });

  it("keeps __proto__ and constructor as own data and refuses a repeated name", async () => {
    const { value: parsed, issues } = await read({ type: "object" }, '{"__proto__":{"polluted":true},"constructor":{"prototype":1}}');
    expect(issues).toEqual([]);
    const value = parsed as Json;
    expect(Object.keys(value)).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(value.polluted).toBeUndefined();
    expect(({} as Json).polluted).toBeUndefined();
    expect(await issuesOf({ type: "object", required: ["constructor"] }, "{}")).toHaveLength(1);
    expect(await issuesOf({ type: "object" }, '{"a":1,"\\u0061":2}')).toEqual([["", "Object must not repeat a property name"]]);
    const schema = JSON.parse('{"type":"object","additionalProperties":false,"properties":{"__proto__":{"type":"integer"}}}') as Json;
    expect(await issuesOf(schema, '{"__proto__":"x"}')).toEqual([["/__proto__", "Expected type integer"]]);
  });

  it("judges numbers as written", async () => {
    expect(await accepts({ type: "integer" }, "1.0")).toBe(true);
    expect(await accepts({ type: "integer" }, "9007199254740993")).toBe(false);
    expect(await accepts({ type: "object" }, '{"n":1e999}')).toBe(false);
    expect(await accepts({ type: "number", maximum: 0.1 }, "0.10000000000000000001")).toBe(false);
    expect(await read({ type: "integer", format: "int64" }, "9007199254740993")).toEqual({ value: 9007199254740993n, issues: [] });
  });

  it("bounds nesting and the number of issues", async () => {
    const tree = { Tree: { type: "object", additionalProperties: false, properties: { next: { $ref: "#/components/schemas/Tree" }, n: { type: "integer" } } } };
    const nest = (levels: number) => '{"next":'.repeat(levels - 1) + "{}" + "}".repeat(levels - 1);
    const ref = { $ref: "#/components/schemas/Tree" };
    expect(await accepts(ref, nest(64), { schemas: tree })).toBe(true);
    expect((await issuesOf(ref, nest(65), { schemas: tree }))[0]![1]).toContain("64 levels");
    expect(await issuesOf(ref, '{"next":{"next":{"n":"x"}}}', { schemas: tree })).toEqual([["/next/next/n", "Expected type integer"]]);
    expect(await accepts({ type: "object" }, `{"a":${"[".repeat(100_000)}${"]".repeat(100_000)}}`)).toBe(false);
    expect(await issuesOf({ type: "array", items: { type: "string" } }, `[${"1,".repeat(500)}1]`)).toHaveLength(100);
    const required = Array.from({ length: 1000 }, (_, index) => `field${index}`);
    const start = performance.now();
    expect(await issuesOf({ type: "array", items: { type: "object", required } }, `[${"{},".repeat(100_000)}{}]`)).toHaveLength(100);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("schemas refused at creation", () => {
  const S = { type: "string" };
  it.each(Object.entries({
    allOf: [S], anyOf: [S], oneOf: [S], not: S, if: S, then: S, else: S, patternProperties: {}, propertyNames: S, minProperties: 1,
    maxProperties: 1, dependentRequired: {}, dependentSchemas: {}, unevaluatedProperties: false, unevaluatedItems: false, prefixItems: [S],
    contains: S, minContains: 1, $dynamicRef: "#a", $dynamicAnchor: "a", $id: "https://example.invalid/s", discriminator: { propertyName: "a" },
    contentEncoding: "base64", contentMediaType: "text/plain", contentSchema: S, readOnly: true, nullable: true, format: "hostname", unknownWord: 1,
  }))("%s, at the root, nested and beside a $ref", async (key, value) => {
    const bad = { type: ["string", "object"], [key]: value };
    const pointer = { $ref: "#/components/schemas/Good" };
    for (const schema of [bad, { type: "object", properties: { a: bad } }, { type: "array", items: bad }, { type: "object", additionalProperties: bad },
      { type: "object", properties: { a: pointer, b: { ...pointer, [key]: value } } }]) {
      const created = compile(schema, { schemas: { Good: S } });
      await expect(created).rejects.toThrow(`'${key}'`);
      await expect(created).rejects.toBeInstanceOf(OpenAPIRequestValidatorContractError);
    }
  });

  it.each([
    {}, { type: "array" }, { properties: { a: S } }, { type: "string", items: S }, { type: "object", enum: [{}] }, { type: "array", const: [] },
    { type: "array", uniqueItems: true, items: { type: "object" } }, { type: "string", pattern: "^(a+)+$" }, { type: "object", required: "a" },
    { type: "object", properties: { a: {} } },
    { type: "object", properties: { $ref: "#/components/schemas/Map", a: S } }, { type: "string", maxLength: 1.5 },
  ])("%j", async (schema) => {
    await expect(compile(schema)).rejects.toBeInstanceOf(OpenAPIRequestValidatorContractError);
  });
});

describe("known rules", () => {
  it("are shared between calls, but not after a refusal", async () => {
    const supported = await compiler(USER);
    expect(supported()).toBe(supported());
    const refused = await compiler({ type: "object", properties: { a: { allOf: [{ type: "string" }] } } });
    expect(refused).toThrow("'allOf'");
    expect(refused).toThrow("'allOf'");
  });
});

describe("random schemas", () => {
  it.each([1, 2, 3, 4])("agree with a small exact model (%i)", async (seed) => {
    let state = seed;
    const roll = (sides: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * sides);
    };
    const names = ["a", "b", "c"];
    const schemaAt = (depth: number): Json => {
      const nullable = (type: string) => (roll(4) ? type : [type, "null"]);
      const kind = roll(depth > 0 ? 6 : 4);
      if (kind === 0) return { type: nullable("string"), minLength: roll(3), maxLength: 1 + roll(3) };
      if (kind === 1) return { type: nullable("integer"), minimum: roll(4), exclusiveMaximum: 4 + roll(4) };
      if (kind === 2) return { type: "number", multipleOf: 0.5 };
      if (kind === 3) return { enum: [1, "x", true, null].slice(roll(3)) };
      if (kind === 4) return { type: nullable("array"), items: schemaAt(depth - 1), minItems: roll(2), maxItems: 1 + roll(3) };
      return {
        type: nullable("object"), required: names.filter(() => !roll(3)), additionalProperties: roll(3) ? !!roll(2) : schemaAt(depth - 1),
        properties: Object.fromEntries(names.filter(() => roll(2)).map((name) => [name, schemaAt(depth - 1)])),
      };
    };
    const fits = (s: Json, v: unknown): boolean => {
      if (s.enum) return (s.enum as unknown[]).includes(v);
      const types = [s.type].flat();
      if (v === null) return types.includes("null");
      if (typeof v === "string") return types.includes("string") && v.length >= (s.minLength as number) && v.length <= (s.maxLength as number);
      if (typeof v === "number") {
        return types.includes("integer") ? Number.isInteger(v) && v >= (s.minimum as number) && v < (s.exclusiveMaximum as number)
          : types.includes("number") && Number.isInteger(v * 2);
      }
      if (Array.isArray(v)) return types.includes("array") && v.length >= (s.minItems as number) && v.length <= (s.maxItems as number) && v.every((item) => fits(s.items as Json, item));
      if (typeof v !== "object") return false;
      const known = s.properties as Record<string, Json>;
      const extra = s.additionalProperties;
      return types.includes("object") && (s.required as string[]).every((name) => name in v) && Object.entries(v).every(([name, item]) =>
        name in known ? fits(known[name]!, item) : typeof extra === "object" ? fits(extra as Json, item) : extra === true);
    };
    const anything = (depth: number): unknown => {
      const kind = roll(depth > 0 ? 7 : 5);
      if (kind < 5) return [null, roll(2) === 1, roll(16) / 2, "x".repeat(roll(5)), roll(8)][kind];
      return kind === 5 ? Array.from({ length: roll(4) }, () => anything(depth - 1)) : Object.fromEntries(names.filter(() => roll(2)).map((n) => [n, anything(depth - 1)]));
    };
    /** A value aimed at the schema, so that many are valid. */
    const aimed = (s: Json, depth: number): unknown => {
      if (!roll(12)) return anything(depth);
      if (s.enum) return (s.enum as unknown[])[0];
      const type = [s.type].flat()[0];
      if (type === "string") return "x".repeat(roll(4));
      if (type === "integer") return roll(8);
      if (type === "number") return roll(8) / 2;
      if (type === "array") return Array.from({ length: roll(3) }, () => aimed(s.items as Json, depth - 1));
      const known = s.properties as Record<string, Json>;
      return Object.fromEntries(names.filter((name) => (s.required as string[]).includes(name) || roll(2)).map((name) => [name, known[name] ? aimed(known[name]!, depth - 1) : anything(1)]));
    };
    let valid = 0;
    for (let round = 0; round < 60; round += 1) {
      const schema = schemaAt(3);
      const rule = await compile(schema);
      for (let i = 0; i < 25; i += 1) {
        const value = aimed(schema, 3);
        const result = readJsonBody(JSON.stringify(value), rule);
        expect(result.issues.length === 0, JSON.stringify({ schema, value })).toBe(fits(schema, value));
        if (result.issues.length > 0) continue;
        valid += 1;
        expect(result.value).toEqual(value);
      }
    }
    expect(valid).toBeGreaterThan(200);
  });
});
