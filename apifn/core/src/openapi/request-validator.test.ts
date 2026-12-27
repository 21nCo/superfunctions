import { describe, expect, it } from "vitest";
import {
  OpenAPIRequestValidatorContractError,
  createOpenAPIRequestValidator,
  type OpenAPIDocument,
} from "../index.js";

const TEST_UUID = "00000000-0000-4000-8000-000000000001";

function createTestSpec(): OpenAPIDocument {
  return {
    openapi: "3.1.0",
    info: { title: "Gateway Contract API", version: "1.0.0" },
    components: {
      parameters: {
        TenantHeader: {
          name: "X-Tenant-Id",
          in: "header",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        ApiVersionHeader: {
          name: "X-Api-Version",
          in: "header",
          required: false,
          schema: { type: "integer", minimum: 1, maximum: 5 },
        },
      },
      schemas: {
        PositiveInt: {
          type: "integer",
          minimum: 1,
          maximum: 100,
        },
        SortOrder: {
          type: "string",
          enum: ["asc", "desc"],
        },
      },
    },
    paths: {
      "/users/{id}": {
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          { $ref: "#/components/parameters/TenantHeader" },
        ],
        get: {
          operationId: "getUser",
          parameters: [
            {
              name: "include",
              in: "query",
              required: false,
              schema: {
                type: "array",
                items: { type: "string", enum: ["profile", "roles", "teams"] },
                uniqueItems: true,
                maxItems: 2,
              },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { $ref: "#/components/schemas/PositiveInt" },
            },
            {
              name: "active",
              in: "query",
              required: false,
              schema: { type: "boolean" },
            },
            { $ref: "#/components/parameters/ApiVersionHeader" },
          ],
          responses: { "200": { description: "OK" } },
        },
        post: {
          operationId: "updateUser",
          parameters: [
            {
              // Overrides PathItem-level X-Tenant-Id case-insensitively to be optional.
              name: "x-tenant-id",
              in: "header",
              required: false,
              schema: { type: "string", minLength: 3 },
            },
          ],
          responses: { "200": { description: "Updated" } },
        },
      },
      "/users/me": {
        get: {
          operationId: "getCurrentUser",
          parameters: [
            {
              name: "fields",
              in: "query",
              explode: false,
              schema: {
                type: "array",
                minItems: 1,
                items: { type: "string", minLength: 1 },
              },
            },
          ],
          responses: { "200": { description: "OK" } },
        },
      },
      "/files/{name}": {
        get: {
          operationId: "getRawFile",
          parameters: [
            {
              name: "name",
              in: "path",
              required: true,
              schema: { type: "string", minLength: 1 },
            },
          ],
          responses: { "200": { description: "OK" } },
        },
      },
      "/files/{name}.json": {
        get: {
          operationId: "getJsonFile",
          parameters: [
            {
              name: "name",
              in: "path",
              required: true,
              schema: { type: "string", pattern: "^[a-z0-9-]+$" },
            },
          ],
          responses: { "200": { description: "OK" } },
        },
      },
      "/search": {
        get: {
          operationId: "searchItems",
          parameters: [
            {
              name: "q",
              in: "query",
              required: true,
              schema: { type: "string", minLength: 2, maxLength: 5 },
            },
            {
              name: "sort",
              in: "query",
              schema: { $ref: "#/components/schemas/SortOrder" },
            },
            {
              name: "step",
              in: "query",
              schema: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 10, multipleOf: 0.5 },
            },
            {
              name: "since",
              in: "query",
              schema: { type: "string", format: "date" },
            },
            {
              name: "at",
              in: "query",
              schema: { type: "string", format: "date-time" },
            },
            {
              name: "version",
              in: "query",
              schema: { type: ["integer", "null"], minimum: 1 },
            },
            {
              name: "X-Flags",
              in: "header",
              schema: { type: "array", items: { type: "string", enum: ["fast", "strict"] } },
            },
          ],
          responses: { "200": { description: "OK" } },
        },
      },
    },
  };
}

/** A validator for one GET route that declares the given parameters. */
function createQueryValidator(parameters: ReadonlyArray<Record<string, unknown>>, path = "/v") {
  return createOpenAPIRequestValidator({
    openapi: "3.1.0",
    info: { title: "Parameter API", version: "1.0.0" },
    paths: { [path]: { get: { parameters, responses: { "200": { description: "OK" } } } } },
  });
}

describe("createOpenAPIRequestValidator", () => {
  it("accepts valid paths, query params, and header params from a Fetch Request without mutating input spec", async () => {
    const spec = createTestSpec();
    const snapshot = structuredClone(spec);
    const validator = await createOpenAPIRequestValidator(spec);

    const request = new Request(
      `https://gateway.example.invalid/users/${TEST_UUID}?include=profile&include=roles&limit=25&active=true`,
      {
        method: "GET",
        headers: {
          "x-tenant-id": TEST_UUID,
          "X-API-VERSION": "3",
        },
      },
    );

    const result = validator.validate(request);

    expect(result.valid).toBe(true);
    if (!result.valid) return;
    expect(result.matched.method).toBe("GET");
    expect(result.matched.pathTemplate).toBe("/users/{id}");
    expect(result.matched.operationId).toBe("getUser");
    expect(result.parameters).toEqual({
      path: { id: TEST_UUID },
      query: { include: ["profile", "roles"], limit: 25, active: true },
      header: { "X-Tenant-Id": TEST_UUID, "X-Api-Version": 3 },
      cookie: {},
    });
    expect(spec).toEqual(snapshot);
  });

  it("parses YAML, JSON strings, OpenAPI 3.0.x upconversion, and allowlisted external references", async () => {
    const yamlSpec = `
openapi: "3.0.3"
info:
  title: Legacy YAML API
  version: "1.0.0"
paths:
  /items/{itemId}:
    get:
      operationId: getItem
      parameters:
        - name: itemId
          in: path
          required: true
          schema:
            $ref: "https://example.invalid/item-id.json"
        - name: tag
          in: query
          schema:
            type: string
            nullable: true
      responses:
        "200":
          description: OK
`;
    const externalReferences = new Map([
      ["https://example.invalid/item-id.json", '{"type":"integer","minimum":1}'],
    ]);
    const validator = await createOpenAPIRequestValidator(yamlSpec, { externalReferences });

    const ok = validator.validate({ method: "get", url: "/items/42?tag=alpha" });
    expect(ok.valid).toBe(true);
    if (ok.valid) {
      expect(ok.parameters.path).toEqual({ itemId: 42 });
      expect(ok.parameters.query).toEqual({ tag: "alpha" });
    }

    const bad = validator.validate({ method: "GET", url: "/items/0" });
    expect(bad.valid).toBe(false);
    if (!bad.valid && bad.code === "invalid_parameters") {
      expect(bad.issues).toEqual([
        expect.objectContaining({ code: "invalid_parameter", location: "path", name: "itemId" }),
      ]);
    }
  });

  it("applies OpenAPI route precedence (concrete > partial template > full template) regardless of declaration order", async () => {
    const validator = await createOpenAPIRequestValidator(createTestSpec());

    const concrete = validator.validate({ method: "GET", url: "/users/me?fields=id,name" });
    expect(concrete.valid).toBe(true);
    if (concrete.valid) {
      expect(concrete.matched.operationId).toBe("getCurrentUser");
      expect(concrete.matched.pathTemplate).toBe("/users/me");
      expect(concrete.parameters.query).toEqual({ fields: ["id", "name"] });
    }

    const partial = validator.validate({ method: "GET", url: "/files/report-1.json" });
    expect(partial.valid).toBe(true);
    if (partial.valid) {
      expect(partial.matched.operationId).toBe("getJsonFile");
      expect(partial.parameters.path).toEqual({ name: "report-1" });
    }

    const generic = validator.validate({ method: "GET", url: "/files/archive.tar" });
    expect(generic.valid).toBe(true);
    if (generic.valid) {
      expect(generic.matched.operationId).toBe("getRawFile");
      expect(generic.parameters.path).toEqual({ name: "archive.tar" });
    }
  });

  it("supports percent-decoded path params, operation parameter overrides, nullable values, and basePath", async () => {
    const validator = await createOpenAPIRequestValidator(createTestSpec(), { basePath: "/api/v1/" });

    // Encoded slash stays inside a single path segment and decodes to "a/b"
    const encoded = validator.validate({ method: "GET", path: "/api/v1/files/a%2Fb" });
    expect(encoded.valid).toBe(true);
    if (encoded.valid) {
      expect(encoded.parameters.path).toEqual({ name: "a/b" });
    }

    // POST /users/{id} overrides PathItem X-Tenant-Id to be optional
    const overridden = validator.validate({ method: "POST", path: `/api/v1/users/${TEST_UUID}` });
    expect(overridden.valid).toBe(true);

    // Rich query validation: codepoint length, exclusive bounds, multipleOf, date, date-time, array headers
    const rich = validator.validate({
      method: "GET",
      path: "/api/v1/search",
      query: {
        q: "🚀✨", // 2 Unicode code points (4 UTF-16 code units)
        sort: "asc",
        step: "1.5",
        since: "2026-02-28",
        at: "2026-12-21T10:30:00+05:30",
        version: "2",
      },
      headers: [
        ["x-flags", "fast"],
        ["X-Flags", "strict"],
      ],
    });
    expect(rich.valid).toBe(true);
    if (rich.valid) {
      expect(rich.parameters.query).toEqual({
        q: "🚀✨",
        sort: "asc",
        step: 1.5,
        since: "2026-02-28",
        at: "2026-12-21T10:30:00+05:30",
        version: 2,
      });
      expect(rich.parameters.header).toEqual({ "X-Flags": ["fast", "strict"] });
    }

    const nullVersion = validator.validate({
      method: "GET",
      path: "/api/v1/search",
      query: { q: "ok", version: "null" },
    });
    expect(nullVersion.valid).toBe(true);
    if (nullVersion.valid) expect(nullVersion.parameters.query.version).toBeNull();

    // Outside basePath or partial segment prefix must not match
    const outside = validator.validate({ method: "GET", path: "/api/v10/users/me" });
    expect(outside.valid).toBe(false);
    if (!outside.valid) {
      expect(outside.code).toBe("route_not_found");
      expect(outside.status).toBe(404);
    }
  });

  it("returns typed invalid results naming each failing location across path, query, and header", async () => {
    const validator = await createOpenAPIRequestValidator(createTestSpec());

    const result = validator.validate({
      method: "GET",
      url: "/users/not-a-uuid?limit=1.5&active=yes&include=profile&include=profile",
      headers: {
        "x-api-version": "99",
      },
    });

    expect(result.valid).toBe(false);
    if (result.valid || result.code !== "invalid_parameters") {
      throw new Error(`Expected invalid_parameters result, got ${JSON.stringify(result)}`);
    }
    expect(result.status).toBe(400);
    expect(result.matched.operationId).toBe("getUser");

    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_parameter", location: "path", name: "id" }),
        expect.objectContaining({ code: "missing_parameter", location: "header", name: "X-Tenant-Id" }),
        expect.objectContaining({ code: "invalid_parameter", location: "query", name: "include" }),
        expect.objectContaining({ code: "invalid_parameter", location: "query", name: "limit" }),
        expect.objectContaining({ code: "invalid_parameter", location: "query", name: "active" }),
        expect.objectContaining({ code: "invalid_parameter", location: "header", name: "X-Api-Version" }),
      ]),
    );
  });

  it("rejects duplicate scalar query params, malformed percent-encoding, and bad formats", async () => {
    const validator = await createOpenAPIRequestValidator(createTestSpec());

    // Duplicate scalar query parameter (HPP defense)
    const duplicate = validator.validate({
      method: "GET",
      url: `/users/${TEST_UUID}?limit=10&limit=20`,
      headers: { "x-tenant-id": TEST_UUID },
    });
    expect(duplicate).toMatchObject({
      valid: false,
      code: "invalid_parameters",
      issues: [{ code: "invalid_parameter", location: "query", name: "limit" }],
    });

    // Malformed percent-encoding in path segment returns typed result without throwing
    const badPercent = validator.validate({
      method: "GET",
      url: "/files/%E0%A4%A",
    });
    expect(badPercent).toMatchObject({
      valid: false,
      code: "invalid_parameters",
      issues: [{ code: "invalid_parameter", location: "path", name: "name" }],
    });

    // Invalid calendar date, exclusive bound, multipleOf, date-time, and integer type
    const invalidSearch = validator.validate({
      method: "GET",
      path: "/search",
      query: {
        q: "a",
        step: "0",
        since: "2026-02-30",
        at: "2026-12-21T25:00:00Z",
        version: "invalid",
      },
    });
    expect(invalidSearch.valid).toBe(false);
    if (!invalidSearch.valid && invalidSearch.code === "invalid_parameters") {
      expect(invalidSearch.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "invalid_parameter", location: "query", name: "q" }),
          expect.objectContaining({ code: "invalid_parameter", location: "query", name: "step" }),
          expect.objectContaining({ code: "invalid_parameter", location: "query", name: "since" }),
          expect.objectContaining({ code: "invalid_parameter", location: "query", name: "at" }),
          expect.objectContaining({ code: "invalid_parameter", location: "query", name: "version" }),
        ]),
      );
    }
  });

  it("returns typed results instead of throwing for unknown routes, disallowed methods, and malformed requests", async () => {
    const validator = await createOpenAPIRequestValidator(createTestSpec());

    const unknownRoute = validator.validate({ method: "GET", url: "/unknown/path" });
    expect(unknownRoute).toEqual({
      valid: false,
      code: "route_not_found",
      status: 404,
      path: "/unknown/path",
      method: "GET",
      issues: [expect.objectContaining({ code: "route_not_found", location: "route" })],
    });

    // Protocol-relative URL must not drop the first segment as a host
    const protoRelative = validator.validate({ method: "GET", url: "//evil.invalid/users/me" });
    expect(protoRelative.valid).toBe(false);
    if (!protoRelative.valid) {
      expect(protoRelative.code).toBe("route_not_found");
      expect(protoRelative.status).toBe(404);
    }

    const disallowedMethod = validator.validate({ method: "DELETE", url: `/users/${TEST_UUID}` });
    expect(disallowedMethod).toEqual({
      valid: false,
      code: "method_not_allowed",
      status: 405,
      path: `/users/${TEST_UUID}`,
      pathTemplate: "/users/{id}",
      method: "DELETE",
      allowedMethods: ["GET", "POST"],
      issues: [expect.objectContaining({ code: "method_not_allowed", location: "method", name: "DELETE" })],
    });

    // Concrete /users/me takes precedence over /users/{id} and rejects POST with 405
    const concreteWrongMethod = validator.validate({ method: "POST", url: "/users/me" });
    expect(concreteWrongMethod).toMatchObject({
      valid: false,
      code: "method_not_allowed",
      pathTemplate: "/users/me",
      allowedMethods: ["GET"],
    });

    // Arbitrary unknown HTTP method token returns 405, never throws
    const customMethod = validator.validate({ method: "PURGE", url: "/users/me" });
    expect(customMethod.valid).toBe(false);
    if (!customMethod.valid) {
      expect(customMethod.code).toBe("method_not_allowed");
      expect(customMethod.status).toBe(405);
    }

    // Malformed requests return invalid_request, never throw
    for (const badInput of [
      { method: "", url: "/users/me" },
      { method: "GET BAD", url: "/users/me" },
      { method: "GET", url: "http://[::1" },
      { method: "GET", url: "mailto:example@example.invalid" },
      { method: "GET", url: "relative/no-slash" },
      { method: "GET", url: "/users/me\r\nInjected: 1" },
      { method: "GET", url: "/users/me", headers: { "x-bad": 123 as unknown as string } },
      { method: "GET" },
      Object.defineProperty({ method: "GET" }, "url", {
        get() {
          throw new Error("boom");
        },
      }),
    ]) {
      const invalid = validator.validate(badInput);
      expect(invalid.valid).toBe(false);
      if (!invalid.valid) {
        expect(invalid.code).toBe("invalid_request");
        expect(invalid.status).toBe(400);
        expect(invalid.issues.length).toBeGreaterThan(0);
      }
    }
  });

  it("handles __proto__ parameter names safely without mutating object prototypes", async () => {
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Proto Safety API", version: "1.0.0" },
      paths: {
        "/echo": {
          get: {
            parameters: [{ name: "__proto__", in: "query", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });

    const result = validator.validate({ method: "GET", url: "/echo?__proto__=safe-value" });
    expect(result.valid).toBe(true);
    if (!result.valid) return;
    expect(Object.getPrototypeOf(result.parameters.query)).toBe(Object.prototype);
    expect(Object.keys(result.parameters.query)).toEqual(["__proto__"]);
    expect(Reflect.get(result.parameters.query, "__proto__")).toBe("safe-value");
  });

  it("rejects invalid OpenAPI contracts and malformed path templates at validator creation time", async () => {
    await expect(
      createOpenAPIRequestValidator({
        openapi: "3.1.0",
        info: { version: "1.0.0" },
        paths: {},
      }),
    ).rejects.toThrow(OpenAPIRequestValidatorContractError);

    await expect(
      createOpenAPIRequestValidator({
        openapi: "3.1.0",
        info: { title: "External Ref API", version: "1.0.0" },
        paths: {
          "/items": {
            get: {
              parameters: [
                { name: "id", in: "query", schema: { $ref: "https://example.invalid/unlisted.json" } },
              ],
              responses: { "200": { description: "OK" } },
            },
          },
        },
      }),
    ).rejects.toThrow(OpenAPIRequestValidatorContractError);

    await expect(
      createOpenAPIRequestValidator({
        openapi: "3.1.0",
        info: { title: "Bad Template API", version: "1.0.0" },
        paths: {
          "/items/{unclosed": {
            get: { responses: { "200": { description: "OK" } } },
          },
        },
      }),
    ).rejects.toThrow(OpenAPIRequestValidatorContractError);
  });

  it("matches multi-placeholder segments in linear time and skips path extensions", async () => {
    const inPath = (...names: string[]) => names.map((name) => ({ name, in: "path", required: true, schema: { type: "string" } }));
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Partial Route API", version: "1.0.0" },
      paths: {
        "x-internal": { note: "extension objects are not routes" },
        "/a/{x}-{y}-{z}.json": {
          get: { parameters: inPath("x", "y", "z"), responses: { "200": { description: "OK" } } },
        },
      },
    } as unknown as OpenAPIDocument);

    const ok = validator.validate({ method: "GET", url: "/a/one-two-three.json" });
    expect(ok.valid).toBe(true);
    if (ok.valid) expect(ok.parameters.path).toEqual({ x: "one", y: "two", z: "three" });

    // Digits of a percent escape are never read as a template literal.
    const escaped = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Escape API", version: "1.0.0" },
      paths: {
        "/e/{name}20{revision}": { get: { parameters: inPath("name", "revision"), responses: { "200": { description: "OK" } } } },
        "/t/{name}20": { get: { parameters: inPath("name"), responses: { "200": { description: "OK" } } } },
      },
    });
    const split = escaped.validate({ method: "GET", url: "/e/a%20b20c" });
    expect(split.valid).toBe(true);
    if (split.valid) expect(split.parameters.path).toEqual({ name: "a b", revision: "c" });
    expect(escaped.validate({ method: "GET", url: "/t/a%20" })).toMatchObject({ valid: false, code: "route_not_found" });

    const started = performance.now();
    const slow = validator.validate({ method: "GET", url: `/a/${"-".repeat(50_000)}x` });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(slow.valid).toBe(false);
    if (!slow.valid) expect(slow.code).toBe("route_not_found");

    await expect(
      createOpenAPIRequestValidator({
        openapi: "3.1.0",
        info: { title: "Adjacent API", version: "1.0.0" },
        paths: { "/a/{x}{y}": { get: { parameters: inPath("x", "y"), responses: { "200": { description: "OK" } } } } },
      }),
    ).rejects.toThrow(OpenAPIRequestValidatorContractError);
  });

  it("reads cookie and delimited list parameters by their serialization style", async () => {
    const validator = await createQueryValidator([
      { name: "tags", in: "path", required: true, schema: { type: "array", items: { type: "string" } } },
      { name: "ids", in: "query", explode: false, schema: { type: "array", items: { type: "string" } } },
      { name: "pipes", in: "query", style: "pipeDelimited", schema: { type: "array", items: { type: "integer" } } },
      { name: "words", in: "query", style: "spaceDelimited", schema: { type: ["array", "null"], minItems: 2, items: { type: "string" } } },
      { name: "session", in: "cookie", required: true, schema: { type: "string" } },
    ], "/v/{tags}");
    const headers = { cookie: "other=1; session=test-session" };

    const ok = validator.validate({ method: "GET", url: "/v/a%2Cb,c?ids=a%2Cb,c&pipes=1%7C2%7c3|4&words=x%20y+z", headers });
    expect(ok).toMatchObject({
      valid: true,
      parameters: {
        path: { tags: ["a,b", "c"] },
        query: { ids: ["a,b", "c"], pipes: [1, 2, 3, 4], words: ["x", "y", "z"] },
        cookie: { session: "test-session" },
      },
    });

    expect(validator.validate({ method: "GET", url: "/v/a?pipes=1|x&words=one&ids=a&ids=b" })).toMatchObject({
      valid: false,
      issues: [
        { code: "invalid_parameter", location: "query", name: "ids" },
        { code: "invalid_parameter", location: "query", name: "pipes", path: "[1]" },
        { code: "invalid_parameter", location: "query", name: "words" },
        { code: "missing_parameter", location: "cookie", name: "session" },
      ],
    });

    // Decoded input cannot tell a delimiter from an encoded one inside an item.
    expect(
      validator.validate({ method: "GET", path: "/v/a", query: new URLSearchParams("ids=a%2Cb,c"), headers }),
    ).toMatchObject({ valid: false, issues: [{ location: "query", name: "ids" }] });
  });

  it.each([
    ["an object", { schema: { type: "object", properties: { size: { type: "integer" } } } }],
    ["a deepObject style", { style: "deepObject", schema: { type: "object" } }],
    ["object keywords without a type", { schema: { properties: { size: { type: "integer" } } } }],
    ["object keywords beside a scalar type", { schema: { type: "string", additionalProperties: false } }],
    ["an object in a type union", { schema: { type: ["string", "object"] } }],
    ["a list in a type union", { schema: { type: ["string", "array"], items: { type: "string" } } }],
    ["JSON content", { content: { "application/json": { schema: { type: "integer" } } } }],
    ["text content", { content: { "text/plain": { schema: { type: "string" } } } }],
    ["anyOf", { schema: { anyOf: [{ type: "integer" }, { type: "string" }] } }],
    ["oneOf", { schema: { oneOf: [{ const: "a" }, { const: "b" }] } }],
    ["allOf beside a type", { schema: { type: "integer", allOf: [{ minimum: 1 }] } }],
    ["not", { schema: { type: "string", not: { const: "a" } } }],
    ["if", { schema: { type: "string", if: { minLength: 1 }, then: { maxLength: 2 } } }],
    ["a combined schema in list items", { schema: { type: "array", items: { anyOf: [{ type: "string" }] } } }],
    ["a nested list", { schema: { type: "array", items: { type: "array", items: { type: "string" } } } }],
    ["a list of objects", { schema: { type: "array", items: { type: "object" } } }],
    ["a list without items", { schema: { type: "array" } }],
    ["prefixItems", { schema: { type: "array", prefixItems: [{ type: "string" }], items: { type: "string" } } }],
    ["contains", { schema: { type: "array", items: { type: "string" }, contains: { const: "a" } } }],
    ["a list enum", { schema: { type: "array", items: { type: "string" }, enum: [["a"]] } }],
    ["an object const", { schema: { const: { a: 1 } } }],
    ["a schema without a type", { schema: {} }],
    ["an unknown keyword", { schema: { type: "string", unevaluatedProperties: false } }],
    ["a keyword value of the wrong type", { schema: { type: "integer", minimum: "5" } }],
    ["an invalid pattern", { schema: { type: "string", pattern: "[" } }],
    ["a delimited style on a single value", { style: "pipeDelimited", schema: { type: "string" } }],
    ["allowReserved on a delimited list", { allowReserved: true, explode: false, schema: { type: "array", items: { type: "string" } } }],
    ["allowEmptyValue", { allowEmptyValue: true, schema: { type: "boolean" } }],
    ["a label path style", { in: "path", required: true, style: "label", schema: { type: "string" } }],
    ["a matrix path style", { in: "path", required: true, style: "matrix", schema: { type: "string" } }],
  ])("refuses a parameter with %s at creation", async (_label, declaration) => {
    const path = "in" in declaration ? "/v/{p}" : "/v";
    await expect(createQueryValidator([{ name: "p", in: "query", ...declaration }], path)).rejects.toThrow(
      OpenAPIRequestValidatorContractError,
    );
  });

  it("refuses an object parameter that would absorb a query API key, and never returns the key", async () => {
    const paging = { name: "page", in: "query", schema: { type: "object", properties: { size: { type: "integer" } } } };
    await expect(createQueryValidator([paging])).rejects.toThrow(
      "Unsupported object schema for query parameter 'page' of '/v'",
    );

    const validator = await createQueryValidator([
      { name: "size", in: "query", schema: { type: "integer" } },
      { name: "ids", in: "query", schema: { type: "array", items: { type: "string" } } },
    ]);
    const result = validator.validate({ method: "GET", url: "/v?size=10&ids=a&api_key=example-api-key" });
    expect(result).toMatchObject({ valid: true, parameters: { query: { size: 10, ids: ["a"] } } });
    expect(JSON.stringify(result)).not.toContain("example-api-key");
  });

  it("refuses a path parameter that its template does not name", async () => {
    await expect(
      createQueryValidator([{ name: "userId", in: "path", required: true, schema: { type: "string" } }], "/v/{id}"),
    ).rejects.toThrow(OpenAPIRequestValidatorContractError);
  });

  it("keeps a plus sign in allowReserved values and reads it as a space elsewhere", async () => {
    const validator = await createQueryValidator([
      { name: "raw", in: "query", allowReserved: true, schema: { type: "string" } },
      { name: "plain", in: "query", schema: { type: "string" } },
    ]);
    expect(validator.validate({ method: "GET", url: "/v?raw=a+b%20c&plain=a+b" })).toMatchObject({
      valid: true,
      parameters: { query: { raw: "a+b c", plain: "a b" } },
    });
  });

  it("reports malformed sources by location, rejects dot segments, and wraps every contract error", async () => {
    const validator = await createOpenAPIRequestValidator(createTestSpec());

    const badQuery = validator.validate({ method: "GET", path: "/search", query: { q: 1 as unknown as string } });
    expect(badQuery.valid).toBe(false);
    if (!badQuery.valid) {
      expect(badQuery.issues).toEqual([expect.objectContaining({ code: "invalid_request", location: "query", name: "q" })]);
    }

    for (const url of ["/files/../users/me", "/files/%2e%2e/x", "/files\\x"]) {
      const result = validator.validate({ method: "GET", url });
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.code).toBe("invalid_request");
    }

    for (const input of ["{ not: [valid", { openapi: "3.2.0", info: { title: "T", version: "1" }, paths: {} }, []]) {
      await expect(createOpenAPIRequestValidator(input as unknown as string)).rejects.toThrow(OpenAPIRequestValidatorContractError);
    }
  });

  it("preserves exact int64 values, rejects rounded numeric constants, and computes exact decimal multipleOf", async () => {
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Exact Numbers API", version: "1.0.0" },
      paths: {
        "/nums": {
          get: {
            parameters: [
              { name: "snowflake", in: "query", schema: { type: "integer", format: "int64", minimum: 1 } },
              { name: "signed", in: "query", schema: { type: "integer", format: "int64" } },
              { name: "exactConst", in: "query", schema: { const: 9007199254740992 } },
              { name: "step", in: "query", schema: { type: "number", multipleOf: 0.5 } },
              { name: "tenth", in: "query", schema: { type: "number", multipleOf: 0.1 } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });

    const ok = validator.validate({
      method: "GET",
      url: "/nums?snowflake=9223372036854775807&signed=-9223372036854775808&exactConst=9007199254740992&step=1000000000000000.5&tenth=0.3",
    });
    expect(ok.valid).toBe(true);
    if (ok.valid) {
      expect(ok.parameters.query).toEqual({
        snowflake: 9223372036854775807n,
        signed: -9223372036854775808n,
        exactConst: 9007199254740992,
        step: 1000000000000000.5,
        tenth: 0.3,
      });
    }

    const bad = validator.validate({
      method: "GET",
      url: "/nums?snowflake=9223372036854775808&exactConst=9007199254740993&step=1000000000000000.25&tenth=0.35",
    });
    expect(bad.valid).toBe(false);
    if (!bad.valid && bad.code === "invalid_parameters") {
      expect(bad.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ location: "query", name: "snowflake", message: "Value must be a valid 64-bit integer" }),
          expect.objectContaining({ location: "query", name: "exactConst" }),
          expect.objectContaining({ location: "query", name: "step" }),
          expect.objectContaining({ location: "query", name: "tenth" }),
        ]),
      );
    }

    const plain = await createQueryValidator([
      { name: "id", in: "query", schema: { type: "integer" } },
      { name: "n", in: "query", schema: { type: "number" } },
      { name: "one", in: "query", schema: { const: 1 } },
      { name: "top", in: "query", schema: { type: "number", maximum: 1 } },
      { name: "list", in: "query", schema: { type: "array", uniqueItems: true, items: { type: "integer", format: "int64" } } },
    ]);
    for (const [query, value] of [
      ["id=1.0", 1],
      ["id=-9007199254740991", -9007199254740991],
      ["id=1e3", 1000],
      ["n=0.1", 0.1],
      ["n=1000000000.5", 1000000000.5],
      ["n=1e22", 1e22],
      ["n=99999999999999991611392", 1e23],
      [`n=${BigInt(Number.MAX_VALUE)}`, Number.MAX_VALUE],
      ["n=0e999999999999", 0],
      ["list=9007199254740993&list=9007199254740992", [9007199254740993n, 9007199254740992n]],
    ] as const) {
      const result = plain.validate({ method: "GET", url: `/v?${query}` });
      expect(result, query).toMatchObject({ valid: true, parameters: { query: { [query.split("=")[0]!]: value } } });
    }
    for (const query of [
      "id=9007199254740993",
      "id=1.00000000000000001",
      "id=1.00000000000000000001",
      "n=1.00000000000000001",
      "n=9007199254740993",
      "n=9007199254740992.5",
      "n=1e23",
      "n=1.7976931348623157e308",
      "n=1e400",
      "n=1e-400",
      "n=1e99999999999999999999",
      `n=${"1".repeat(100_000)}`,
      "one=1.00000000000000001",
      "top=1.00000000000000001",
      "list=5&list=5.0",
      "list=1.5",
    ]) {
      const result = plain.validate({ method: "GET", url: `/v?${query}` });
      expect(result, query.slice(0, 40)).toMatchObject({
        valid: false,
        issues: [{ code: "invalid_parameter", location: "query", name: query.split("=")[0]! }],
      });
    }

    const sciRounded = validator.validate({ method: "GET", url: "/nums?exactConst=9.007199254740993e15" });
    expect(sciRounded.valid).toBe(false);
  });

  it("checks uniqueItems on a long list in linear time and respects maxItems", async () => {
    const validator = await createQueryValidator([
      { name: "capped", in: "query", schema: { type: "array", maxItems: 5, uniqueItems: true, items: { type: "integer" } } },
      { name: "open", in: "query", schema: { type: "array", uniqueItems: true, items: { type: "integer" } } },
    ]);
    const numbers = Array.from({ length: 60_000 }, (_, i) => String(i));

    const started = performance.now();
    expect(validator.validate({ method: "GET", path: "/v", query: { open: numbers } }).valid).toBe(true);
    expect(validator.validate({ method: "GET", path: "/v", query: { open: [...numbers, "7"] } })).toMatchObject({
      valid: false,
      issues: [{ location: "query", name: "open", message: "Array items must be unique" }],
    });
    expect(performance.now() - started).toBeLessThan(2_000);

    expect(validator.validate({ method: "GET", path: "/v", query: { capped: numbers } })).toMatchObject({
      valid: false,
      issues: [{ location: "query", name: "capped", message: "Array must contain at most 5 item(s)" }],
    });
    const manyIssues = validator.validate({ method: "GET", path: "/v", query: { open: Array(200_000).fill("x") } });
    expect(manyIssues.valid).toBe(false);
    if (!manyIssues.valid) expect(manyIssues.issues).toHaveLength(200_000);
  });

  it("ignores reserved OpenAPI headers, compiles Unicode regex patterns, validates low years, IPv6-IPv4, and static path normalization", async () => {
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Interop API", version: "1.0.0" },
      paths: {
        "/café": {
          get: {
            operationId: "getCafe",
            parameters: [
              { name: "Authorization", in: "header", required: true, schema: { type: "string" } },
              { name: "Accept", in: "header", schema: { type: "string", enum: ["application/json"] } },
              { name: "Content-Type", in: "header", required: true, schema: { type: "string" } },
              { name: "word", in: "query", schema: { type: "string", pattern: "^\\p{L}+$" } },
              { name: "glyph", in: "query", schema: { type: "string", pattern: "^.$" } },
              { name: "d", in: "query", schema: { type: "string", format: "date" } },
              { name: "dt", in: "query", schema: { type: "string", format: "date-time" } },
              { name: "ip", in: "query", schema: { type: "string", format: "ipv6" } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
        "/users/me": { get: { operationId: "me", responses: { "200": { description: "OK" } } } },
        "/users/{id}": {
          get: {
            operationId: "userById",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });

    const cafe = validator.validate(
      new Request(
        "https://example.invalid/caf%C3%A9?word=abc&glyph=%F0%9F%9A%80&d=0099-01-01&dt=0050-06-15T00:00:00Z&ip=::ffff:192.0.2.1",
        { method: "GET", headers: { accept: "application/json, application/problem+json" } },
      ),
    );
    expect(cafe.valid).toBe(true);
    if (cafe.valid) {
      expect(cafe.matched.operationId).toBe("getCafe");
      expect(cafe.parameters.header).toEqual({});
    }

    const encodedMe = validator.validate({ method: "GET", url: "/users/%6De" });
    expect(encodedMe.valid).toBe(true);
    if (encodedMe.valid) expect(encodedMe.matched.operationId).toBe("me");

    const badFormats = validator.validate({ method: "GET", url: "/caf%c3%a9?d=0100-02-29&ip=192.0.2.1::" });
    expect(badFormats.valid).toBe(false);
    if (!badFormats.valid && badFormats.code === "invalid_parameters") {
      expect(badFormats.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ location: "query", name: "d" }),
          expect.objectContaining({ location: "query", name: "ip" }),
        ]),
      );
    }
  });

  it("checks a large number against the exact value sent, not a rounded one", async () => {
    const validator = await createQueryValidator([
      { name: "tens", in: "query", schema: { type: "number", multipleOf: 10 } },
    ]);
    expect(validator.validate({ method: "GET", url: "/v?tens=1e22" })).toMatchObject({
      valid: true,
      parameters: { query: { tens: 1e22 } },
    });
    expect(validator.validate({ method: "GET", url: "/v?tens=1e23" })).toMatchObject({
      valid: false,
      issues: [{ location: "query", name: "tens", message: "Integer value is outside the exactly representable range" }],
    });
  });

  describe("numeric literals in contract text", () => {
    const externalUrl = "https://example.invalid/id.json";
    const contract = (schema: string, extra = "") =>
      `{"openapi":"3.1.0","info":{"title":"Say \\"9007199254740996\\"","version":"1.0.0"${extra}},"paths":{"/v":{"get":{` +
      `"parameters":[{"name":"id","in":"query","schema":${schema}}],"responses":{"200":{"description":"OK"}}}}}}`;
    const int64 = (rule: string) => `{"type":"integer","format":"int64",${rule}}`;
    const yamlContract = (rule: string) => `
openapi: "3.1.0"
info: { title: YAML API, version: "1.0.0" }
paths:
  /v:
    get:
      parameters:
        - { name: id, in: query, schema: { type: integer, format: int64, ${rule} } }
      responses: { "200": { description: OK } }
`;

    it.each([
      ["maximum", contract(int64('"maximum":9007199254740995')), "9007199254740995", "9007199254740996"],
      ["exclusiveMinimum", contract(int64('"exclusiveMinimum":9007199254740995')), "9007199254740996", "9007199254740995"],
      ["const", contract(int64('"const":9007199254740993')), "9007199254740993", "9007199254740992"],
      ["enum", contract(int64('"enum":[1,9007199254740993]')), "9007199254740993", "9007199254740992"],
      ["multipleOf", contract(int64('"multipleOf":9007199254740993')), "9007199254740993", "9007199254740992"],
      ["the int64 maximum", contract(int64('"maximum":9223372036854775807')), "9223372036854775807", "9223372036854775808"],
      ["a YAML maximum", yamlContract("maximum: 9007199254740995"), "9007199254740995", "9007199254740996"],
      ["a YAML hexadecimal maximum", yamlContract("maximum: 0x1F"), "31", "32"],
    ])("compares %s as written", async (_label, text, accepted, refused) => {
      const validator = await createOpenAPIRequestValidator(text);
      expect(validator.validate({ method: "GET", url: `/v?id=${accepted}` }).valid).toBe(true);
      expect(validator.validate({ method: "GET", url: `/v?id=${refused}` })).toMatchObject({
        valid: false,
        issues: [{ code: "invalid_parameter", location: "query", name: "id" }],
      });
    });

    it("names the written limit in the message", async () => {
      const validator = await createOpenAPIRequestValidator(contract(int64('"maximum":9007199254740995')));
      expect(validator.validate({ method: "GET", url: "/v?id=9007199254740996" })).toMatchObject({
        valid: false,
        issues: [{ message: "Value must be at most 9007199254740995" }],
      });
    });

    it("compares a limit from an allowlisted external document as written", async () => {
      const external = int64('"maximum":9007199254740995');
      const options = { externalReferences: new Map([[externalUrl, external]]) };
      const text = contract(`{"$ref":"${externalUrl}"}`);
      for (const input of [text, JSON.parse(text) as Record<string, unknown>]) {
        const validator = await createOpenAPIRequestValidator(input, options);
        expect(validator.validate({ method: "GET", url: "/v?id=9007199254740995" }).valid).toBe(true);
        expect(validator.validate({ method: "GET", url: "/v?id=9007199254740996" }).valid).toBe(false);
      }
    });

    it.each([
      ["const", contract(`{"type":"number","const":1.${"0".repeat(399)}1}`)],
      ["YAML maximum", yamlContract(`maximum: 5.${"0".repeat(399)}1`)],
    ])("refuses a %s literal too long to read exactly", async (_label, text) => {
      await expect(createOpenAPIRequestValidator(text)).rejects.toThrow(OpenAPIRequestValidatorContractError);
    });

    it.each([
      ["012", "10"],
      ["0777", "511"],
      ["1_000", "1000"],
      ["1:30", "90"],
    ])("refuses the YAML 1.1 literal %s, which it reads as %s, only when a parameter uses it", async (literal) => {
      const yaml11 = (rule: string, extra = "") => `%YAML 1.1\n---${yamlContract(rule)}${extra}`;
      await expect(createOpenAPIRequestValidator(yaml11(`maximum: ${literal}`))).rejects.toThrow(
        /does not give one exact value for the number/,
      );
      const unused = await createOpenAPIRequestValidator(yaml11("maximum: 5", `x-other: ${literal}\n`));
      expect(unused.validate({ method: "GET", url: "/v?id=5" }).valid).toBe(true);
      expect(unused.validate({ method: "GET", url: "/v?id=6" }).valid).toBe(false);
    });

    it.each([
      ["plain characters", "!".repeat(100_000)],
      ["escaped quotes and backslashes", '"!\\'.repeat(35_000)],
      ["digits", "9".repeat(100_000)],
    ])("reads past a contract string of 100,000 %s in linear time", async (_label, note) => {
      const text = contract(int64('"maximum":9007199254740995'), `,"x-note":${JSON.stringify(note)},"x-last":-1.5e3`);
      const started = performance.now();
      const validator = await createOpenAPIRequestValidator(text);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(validator.validate({ method: "GET", url: "/v?id=9007199254740995" }).valid).toBe(true);
      expect(validator.validate({ method: "GET", url: "/v?id=9007199254740996" }).valid).toBe(false);
    });

    it("refuses a contract text with a long unclosed string in linear time", async () => {
      const started = performance.now();
      await expect(createOpenAPIRequestValidator(`"${"!".repeat(100_000)}`)).rejects.toThrow(OpenAPIRequestValidatorContractError);
      expect(performance.now() - started).toBeLessThan(1_000);
    });

    it.each([
      ["minLength", "{ type: string, minLength: 012 }"],
      ["maxLength", "{ type: string, maxLength: 0777 }"],
      ["minItems", "{ type: array, items: { type: string }, minItems: 012 }"],
      ["maxItems", "{ type: array, items: { type: string }, maxItems: 0777 }"],
    ])("refuses a YAML 1.1 octal %s", async (_label, schema) => {
      const text = `%YAML 1.1\n---${yamlContract("maximum: 5").replace(/schema: \{.*?\}/, `schema: ${schema}`)}`;
      await expect(createOpenAPIRequestValidator(text)).rejects.toThrow(/does not give one exact value for the number/);
    });

    it.each([
      ["012", "12", "13"],
      ["0o17", "15", "16"],
    ])("reads the YAML 1.2 literal %s as %s", async (literal, accepted, refused) => {
      const validator = await createOpenAPIRequestValidator(yamlContract(`maximum: ${literal}`));
      expect(validator.validate({ method: "GET", url: `/v?id=${accepted}` }).valid).toBe(true);
      expect(validator.validate({ method: "GET", url: `/v?id=${refused}` }).valid).toBe(false);
    });

    it("refuses a limit that two different literals round to, only when a parameter uses it", async () => {
      const clash = ',"x-other":9007199254740996,"x-last":9007199254740995';
      await expect(createOpenAPIRequestValidator(contract(int64('"maximum":9007199254740995'), clash))).rejects.toThrow(
        OpenAPIRequestValidatorContractError,
      );
      const unused = await createOpenAPIRequestValidator(contract(int64('"maximum":5'), clash));
      expect(unused.validate({ method: "GET", url: "/v?id=5" }).valid).toBe(true);
    });
  });

  it("strips only HTTP optional whitespace from header and cookie values", async () => {
    const validator = await createQueryValidator([
      { name: "X-Label", in: "header", schema: { type: "string", enum: ["\u00a0label\u00a0"] } },
      { name: "X-List", in: "header", schema: { type: "array", items: { type: "string" } } },
      { name: "note", in: "cookie", schema: { type: "string" } },
    ]);
    const headers = { "x-label": " \t\u00a0label\u00a0\t ", "x-list": "\u00a0a \t,\t b\u00a0", cookie: "a=1; note=\u00a0n " };
    expect(validator.validate({ method: "GET", url: "/v", headers })).toMatchObject({
      valid: true,
      parameters: { header: { "X-Label": "\u00a0label\u00a0", "X-List": ["\u00a0a", "b\u00a0"] }, cookie: { note: "\u00a0n" } },
    });

    const started = performance.now();
    const spaced = `a${" ".repeat(200_000)}b`;
    const long = validator.validate({ method: "GET", url: "/v", headers: { "x-list": spaced } });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(long).toMatchObject({ valid: true, parameters: { header: { "X-List": [spaced] } } });
  });

  it.each([
    ["2016-12-31T23:59:60Z", true],
    ["2015-06-30T23:59:60.5z", true],
    ["1998-12-31T15:59:60-08:00", true],
    ["2017-01-01T05:29:60+05:30", true],
    ["2026-06-15T12:34:60Z", false],
    ["2016-12-31T23:58:60Z", false],
    ["2016-12-31T23:59:60+01:00", false],
    ["2016-12-30T23:59:60Z", false],
    ["2016-12-31T23:59:61Z", false],
    ["1972-06-30T23:59:60Z", true],
    ["2030-06-30T23:59:60Z", true],
    ["2017-12-31T23:59:60Z", false],
    ["2016-06-30T23:59:60Z", false],
    ["2026-12-31T23:59:60Z", false],
    ["1971-12-31T23:59:60Z", false],
  ])("reads the leap second of %s as valid: %s", async (value, valid) => {
    const validator = await createQueryValidator([{ name: "at", in: "query", schema: { type: "string", format: "date-time" } }]);
    expect(validator.validate({ method: "GET", path: "/v", query: { at: value } }).valid).toBe(valid);
  });

  it.each(["%%36d", "%6%34", "%%36d%2Ejson", "a%"])(
    "reports malformed percent-encoding in the partial segment value %s instead of decoding it twice",
    async (raw) => {
      const name = { name: "name", in: "path", required: true, schema: { type: "string" } };
      const validator = await createQueryValidator([name], "/files/{name}.json");
      expect(validator.validate({ method: "GET", url: `/files/${raw}.json` })).toMatchObject({
        valid: false,
        issues: [{ code: "invalid_parameter", location: "path", name: "name" }],
      });
      expect(validator.validate({ method: "GET", url: "/files/%6D%2Ejson" })).toMatchObject({
        valid: true,
        parameters: { path: { name: "m" } },
      });
    },
  );

  it("matches malformed percent-encoding outside a partial template's literal as an invalid path parameter", async () => {
    const parameters = ["name", "ext"].map((name) => ({ name, in: "path", required: true, schema: { type: "string" } }));
    const single = await createQueryValidator(parameters.slice(0, 1), "/files/{name}.data");
    const pair = await createQueryValidator(parameters, "/files/{name}-d-{ext}");
    for (const [validator, url] of [
      [single, "/files/a%.%64ata"],
      [pair, "/files/a%-%64-b"],
    ] as const) {
      expect(validator.validate({ method: "GET", url }), url).toMatchObject({
        valid: false,
        issues: [{ code: "invalid_parameter", location: "path", name: "name" }],
      });
    }
    expect(pair.validate({ method: "GET", url: "/files/\u00e9%2F%2D%64-%62" })).toMatchObject({
      valid: true,
      parameters: { path: { name: "\u00e9/", ext: "b" } },
    });
    expect(single.validate({ method: "GET", url: "/files/a%2Edat" })).toMatchObject({ code: "route_not_found" });
  });

  it("does not join a stray percent sign with the text after it to match a literal", async () => {
    const validator = await createQueryValidator([], "/a%2Fb");
    expect(validator.validate({ method: "GET", url: "/a%2fb" }).valid).toBe(true);
    expect(validator.validate({ method: "GET", url: "/a%%32Fb" })).toMatchObject({ code: "route_not_found" });
  });

  it("orders overlapping templates the same way whatever other routes the document declares", async () => {
    const paths = ["/documents/{name}", "/accounts", "/a/{id}.jsonl", "/documents/{name}.json"];
    const route = (path: string) => {
      const parameters = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
        name,
        in: "path",
        required: true,
        schema: { type: "string" },
      }));
      return [path, { get: { parameters, responses: { "200": { description: "OK" } } } }] as const;
    };
    for (let shift = 0; shift < paths.length; shift += 1) {
      const declared = [...paths.slice(shift), ...paths.slice(0, shift)];
      const validator = await createOpenAPIRequestValidator({
        openapi: "3.1.0",
        info: { title: "Order API", version: "1.0.0" },
        paths: Object.fromEntries(declared.map(route)),
      });
      expect(validator.validate({ method: "GET", url: "/documents/report.json" }), declared.join(" ")).toMatchObject({
        valid: true,
        matched: { pathTemplate: "/documents/{name}.json" },
        parameters: { path: { name: "report" } },
      });
    }
  });

  it.each([
    ["a line break", "x-label", "a\r\nx-role: admin"],
    ["a trailing line break", "x-label", "a\n"],
    ["NUL", "x-label", "a\u0000b"],
    ["DEL", "x-label", "a\u007fb"],
    ["a character outside Latin-1", "x-label", "\u20ac"],
    ["a line break in an undeclared header", "x-other", "a\nb"],
    ["a line break in a cookie", "cookie", "note=a\nb"],
    ["a name that is not a token", "x label", "a"],
    ["an empty name", "", "a"],
  ])("rejects a raw header with %s at the header location", async (_label, name, value) => {
    const validator = await createQueryValidator([{ name: "X-Label", in: "header", schema: { type: "string" } }]);
    for (const headers of [{ [name]: value }, new Map([[name, value]]), [[name, value] as const]]) {
      expect(validator.validate({ method: "GET", url: "/v", headers })).toMatchObject({
        valid: false,
        code: "invalid_request",
        issues: [{ code: "invalid_request", location: "header", name }],
      });
    }
    expect(validator.validate({ method: "GET", url: "/v", headers: { "X-Label": "a\tb\u0080\u00ff" } })).toMatchObject({
      valid: true,
      parameters: { header: { "X-Label": "a\tb\u0080\u00ff" } },
    });
  });

  it.each([
    "/drafts/../users",
    "/drafts/%2e%2E/users",
    "/drafts/.%2e/users",
    "/./users",
    "/drafts\\..\\users",
    "\\users",
    "/drafts/..?q=1",
    "/drafts/..#top",
  ])("refuses the path %s in a relative and in an absolute URL", async (path) => {
    const validator = await createQueryValidator([], "/users");
    const withUser = ["user", "example.invalid:8080"].join("@");
    const origins = ["", "https://example.invalid", `HTTP://${withUser}`, "https:\\\\example.invalid"];
    for (const origin of origins) {
      expect(validator.validate({ method: "GET", url: `${origin}${path}` }), origin).toMatchObject({
        valid: false,
        code: "invalid_request",
        issues: [{ code: "invalid_request", location: "request" }],
      });
    }
  });

  it("refuses a dot segment that URL parsing finds after dropping trailing spaces", async () => {
    const validator = await createQueryValidator([], "/");
    expect(validator.validate({ method: "GET", url: "https://example.invalid/drafts/..  " })).toMatchObject({
      code: "invalid_request",
    });
  });

  it("reads the path and query of an absolute URL as those of a relative one", async () => {
    const validator = await createQueryValidator([{ name: "q", in: "query", schema: { type: "string" } }], "/caf\u00e9");
    for (const origin of ["", "https://example.invalid", "https:example.invalid", "https:///example.invalid"]) {
      expect(validator.validate({ method: "GET", url: `${origin}/caf\u00e9?q=../\u00e9 \\x#/../y` }), origin).toMatchObject({
        valid: true,
        parameters: { query: { q: "../\u00e9 \\x" } },
      });
    }
    const root = await createQueryValidator([{ name: "q", in: "query", schema: { type: "string" } }], "/");
    for (const url of ["https://example.invalid", "https://example.invalid?q=a", "https://example.invalid#top"]) {
      expect(root.validate({ method: "GET", url }).valid, url).toBe(true);
    }
  });

  it("reads an unpaired surrogate in an absolute URL as URL parsing does", async () => {
    const parameters = [{ name: "id", in: "path", required: true, schema: { type: "string" } }];
    const validator = await createQueryValidator(parameters, "/{id}");
    expect(validator.validate({ method: "GET", url: "https://example.invalid/\ud800" })).toMatchObject({
      valid: true,
      parameters: { path: { id: "\ufffd" } },
    });
  });

  it("reads a base path or request path of 100,000 slashes in linear time", async () => {
    const slashes = "/".repeat(100_000);
    const options = { openapi: "3.1.0", info: { title: "Slash API", version: "1.0.0" }, paths: { "/v": { get: { responses: {} } } } };
    const started = performance.now();
    const long = await createOpenAPIRequestValidator(options, { basePath: `${slashes}a` });
    const trimmed = await createOpenAPIRequestValidator(options, { basePath: `/api${slashes}` });
    const root = await createOpenAPIRequestValidator(options, { basePath: slashes });
    expect(long.validate({ method: "GET", url: `${slashes}a/v` }).valid).toBe(true);
    expect(trimmed.validate({ method: "GET", url: "/api/v" }).valid).toBe(true);
    expect(root.validate({ method: "GET", url: "/v" }).valid).toBe(true);
    for (const url of [`${slashes}a`, `https:${slashes}a`, `https://example.invalid${slashes}a`]) {
      expect(root.validate({ method: "GET", url }).valid).toBe(false);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("upper-cases only the methods Fetch does", async () => {
    const methods = ["delete", "get", "head", "options", "post", "put", "patch", "trace"];
    const operation = { responses: { "200": { description: "OK" } } };
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Method API", version: "1.0.0" },
      paths: { "/v": Object.fromEntries(methods.map((method) => [method, operation])) },
    });
    for (const method of methods) {
      expect(validator.validate({ method: method.toUpperCase(), url: "/v" }).valid, method).toBe(true);
      const lower = validator.validate({ method, url: "/v" });
      if (method === "patch" || method === "trace") {
        expect(lower).toMatchObject({ valid: false, code: "method_not_allowed", method });
      } else {
        expect(lower, method).toMatchObject({ valid: true, matched: { method: method.toUpperCase() } });
      }
    }
  });

  it.each(["3.1.1", "3.1.2"])("accepts an OpenAPI %s contract", async (openapi) => {
    const validator = await createOpenAPIRequestValidator({ ...createTestSpec(), openapi });
    expect(validator.validate({ method: "GET", url: "/users/me" })).toMatchObject({ valid: true });
  });
});
