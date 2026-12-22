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
              name: "filter",
              in: "query",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["kind"],
                    additionalProperties: false,
                    properties: {
                      kind: { type: "string", enum: ["note", "task"] },
                      score: { type: "integer", format: "int32" },
                    },
                  },
                },
              },
            },
            {
              name: "version",
              in: "query",
              schema: {
                oneOf: [{ type: "integer", minimum: 1 }, { const: "latest" }],
              },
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

  it("supports percent-decoded path params, operation parameter overrides, JSON query content, union schemas, and basePath", async () => {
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

    // Rich query validation: codepoint length, exclusive bounds, multipleOf, date, date-time, JSON content, oneOf, array headers
    const rich = validator.validate({
      method: "GET",
      path: "/api/v1/search",
      query: {
        q: "🚀✨", // 2 Unicode code points (4 UTF-16 code units)
        sort: "asc",
        step: "1.5",
        since: "2026-02-28",
        at: "2026-12-21T10:30:00+05:30",
        filter: JSON.stringify({ kind: "task", score: 12 }),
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
        filter: { kind: "task", score: 12 },
        version: 2,
      });
      expect(rich.parameters.header).toEqual({ "X-Flags": ["fast", "strict"] });
    }

    // Union string branch also passes
    const unionString = validator.validate({
      method: "GET",
      path: "/api/v1/search",
      query: { q: "ok", version: "latest" },
    });
    expect(unionString.valid).toBe(true);
    if (unionString.valid) {
      expect(unionString.parameters.query.version).toBe("latest");
    }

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

  it("rejects duplicate scalar query params, malformed percent-encoding, bad formats, and nested JSON query errors", async () => {
    const validator = await createOpenAPIRequestValidator(createTestSpec());

    // Duplicate scalar query parameter (HPP defense)
    const duplicate = validator.validate({
      method: "GET",
      url: `/users/${TEST_UUID}?limit=10&limit=20`,
      headers: { "x-tenant-id": TEST_UUID },
    });
    expect(duplicate.valid).toBe(false);
    if (!duplicate.valid && duplicate.code === "invalid_parameters") {
      expect(duplicate.issues).toEqual([
        expect.objectContaining({ code: "invalid_parameter", location: "query", name: "limit" }),
      ]);
    }

    // Malformed percent-encoding in path segment returns typed result without throwing
    const badPercent = validator.validate({
      method: "GET",
      url: "/files/%E0%A4%A",
    });
    expect(badPercent.valid).toBe(false);
    if (!badPercent.valid && badPercent.code === "invalid_parameters") {
      expect(badPercent.issues).toEqual([
        expect.objectContaining({ code: "invalid_parameter", location: "path", name: "name" }),
      ]);
    }

    // Invalid calendar date, exclusive bound, multipleOf, JSON content schema additionalProperties + int32
    const invalidSearch = validator.validate({
      method: "GET",
      path: "/search",
      query: {
        q: "a",
        step: "0",
        since: "2026-02-30",
        at: "2026-12-21T25:00:00Z",
        filter: JSON.stringify({ kind: "note", score: 3000000000, extra: true }),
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
          expect.objectContaining({ code: "invalid_parameter", location: "query", name: "filter", path: "score" }),
          expect.objectContaining({ code: "invalid_parameter", location: "query", name: "filter", path: "extra" }),
          expect.objectContaining({ code: "invalid_parameter", location: "query", name: "version" }),
        ]),
      );
    }

    // Malformed JSON in application/json query param
    const badJson = validator.validate({
      method: "GET",
      path: "/search",
      query: { q: "ok", filter: "{not-json" },
    });
    expect(badJson.valid).toBe(false);
    if (!badJson.valid && badJson.code === "invalid_parameters") {
      expect(badJson.issues).toEqual([
        expect.objectContaining({ code: "invalid_parameter", location: "query", name: "filter" }),
      ]);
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
    expect(concreteWrongMethod.valid).toBe(false);
    if (!concreteWrongMethod.valid && concreteWrongMethod.code === "method_not_allowed") {
      expect(concreteWrongMethod.pathTemplate).toBe("/users/me");
      expect(concreteWrongMethod.allowedMethods).toEqual(["GET"]);
    }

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
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Partial Route API", version: "1.0.0" },
      paths: {
        "x-internal": { note: "extension objects are not routes" },
        "/a/{x}-{y}-{z}.json": {
          get: { responses: { "200": { description: "OK" } } },
        },
      },
    } as unknown as OpenAPIDocument);

    const ok = validator.validate({ method: "GET", url: "/a/one-two-three.json" });
    expect(ok.valid).toBe(true);
    if (ok.valid) expect(ok.parameters.path).toEqual({ x: "one", y: "two", z: "three" });

    const started = performance.now();
    const slow = validator.validate({ method: "GET", url: `/a/${"-".repeat(50_000)}x` });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(slow.valid).toBe(false);
    if (!slow.valid) expect(slow.code).toBe("route_not_found");

    await expect(
      createOpenAPIRequestValidator({
        openapi: "3.1.0",
        info: { title: "Adjacent API", version: "1.0.0" },
        paths: { "/a/{x}{y}": { get: { responses: { "200": { description: "OK" } } } } },
      }),
    ).rejects.toThrow(OpenAPIRequestValidatorContractError);
  });

  it("returns typed issues for very large nested results and enforces contains and patternProperties", async () => {
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Assertion API", version: "1.0.0" },
      paths: {
        "/items": {
          get: {
            parameters: [
              { name: "list", in: "query", content: { "application/json": { schema: { type: "array", items: { type: "string" } } } } },
              { name: "tags", in: "query", schema: { type: "array", items: { type: "string" }, contains: { const: "primary" } } },
              {
                name: "meta",
                in: "query",
                content: {
                  "application/json": {
                    schema: { type: "object", patternProperties: { "^x-": { type: "integer" } }, additionalProperties: false },
                  },
                },
              },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });

    const huge = validator.validate({ method: "GET", path: "/items", query: { list: JSON.stringify(Array(200_000).fill(1)) } });
    expect(huge.valid).toBe(false);
    if (!huge.valid && huge.code === "invalid_parameters") {
      expect(huge.issues).toHaveLength(200_000);
      expect(huge.issues[0]).toEqual(expect.objectContaining({ location: "query", name: "list", path: "[0]" }));
    }

    const noContains = validator.validate({ method: "GET", url: "/items?tags=a&tags=b" });
    expect(noContains.valid).toBe(false);
    if (!noContains.valid && noContains.code === "invalid_parameters") {
      expect(noContains.issues).toEqual([expect.objectContaining({ location: "query", name: "tags" })]);
    }

    const pattern = validator.validate({ method: "GET", path: "/items", query: { meta: JSON.stringify({ "x-a": 1 }) } });
    expect(pattern.valid).toBe(true);
    const patternBad = validator.validate({ method: "GET", path: "/items", query: { meta: JSON.stringify({ "x-a": "one" }) } });
    expect(patternBad.valid).toBe(false);

    for (const schema of [{ type: "object", unevaluatedProperties: false }, { type: "string", dependentSchemas: {} }]) {
      await expect(
        createOpenAPIRequestValidator({
          openapi: "3.1.0",
          info: { title: "Unsupported Keyword API", version: "1.0.0" },
          paths: { "/x": { get: { parameters: [{ name: "q", in: "query", schema }], responses: { "200": { description: "OK" } } } } },
        }),
      ).rejects.toThrow(/Unsupported schema keyword/);
    }
  });

  it("reads object, cookie and delimited parameters by their serialization style", async () => {
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Style API", version: "1.0.0" },
      paths: {
        "/points/{point}": {
          parameters: [
            { name: "point", in: "path", required: true, schema: { type: "object", properties: { x: { type: "integer" }, y: { type: "integer" } } } },
          ],
          get: {
            parameters: [
              { name: "filter", in: "query", style: "deepObject", explode: true, schema: { type: "object", additionalProperties: { type: "string" } } },
              { name: "page", in: "query", schema: { type: "object", properties: { size: { type: "integer" }, cursor: { type: "string" } } } },
              { name: "range", in: "query", explode: false, schema: { type: "object", properties: { from: { type: "integer" } } } },
              { name: "ids", in: "query", explode: false, schema: { type: "array", items: { type: "string" } } },
              { name: "session", in: "cookie", required: true, schema: { type: "string" } },
              { name: "X-Point", in: "header", explode: true, schema: { type: "object", properties: { z: { type: "integer" } } } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
        "/tags/{tags}": {
          get: {
            parameters: [{ name: "tags", in: "path", required: true, schema: { type: "array", items: { type: "string" } } }],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });

    const ok = validator.validate({
      method: "GET",
      url: "/points/x,1,y,2?filter[owner]=me&filter[kind]=a%20b&size=10&cursor=next&range=from,5&ids=a%2Cb,c",
      headers: { cookie: "other=1; session=test-session", "x-point": "z=3" },
    });
    expect(ok.valid).toBe(true);
    if (ok.valid) {
      expect(ok.parameters.path).toEqual({ point: { x: 1, y: 2 } });
      expect(ok.parameters.query).toEqual({
        filter: { owner: "me", kind: "a b" },
        page: { size: 10, cursor: "next" },
        range: { from: 5 },
        ids: ["a,b", "c"],
      });
      expect(ok.parameters.cookie).toEqual({ session: "test-session" });
      expect(ok.parameters.header).toEqual({ "X-Point": { z: 3 } });
    }

    const tags = validator.validate({ method: "GET", url: "/tags/a%2Cb,c" });
    expect(tags.valid).toBe(true);
    if (tags.valid) expect(tags.parameters.path).toEqual({ tags: ["a,b", "c"] });

    const missingCookie = validator.validate({ method: "GET", url: "/points/x,1,y,2?filter[owner]=me" });
    expect(missingCookie.valid).toBe(false);
    if (!missingCookie.valid && missingCookie.code === "invalid_parameters") {
      expect(missingCookie.issues).toEqual([expect.objectContaining({ code: "missing_parameter", location: "cookie", name: "session" })]);
    }

    for (const parameter of [
      { name: "p", in: "path", required: true, style: "label", schema: { type: "string" } },
      { name: "p", in: "path", required: true, style: "matrix", schema: { type: "string" } },
      { name: "p", in: "path", required: true, content: { "application/xml": { schema: { type: "string" } } } },
    ]) {
      await expect(
        createOpenAPIRequestValidator({
          openapi: "3.1.0",
          info: { title: "Unsupported Style API", version: "1.0.0" },
          paths: { "/s/{p}": { get: { parameters: [parameter], responses: { "200": { description: "OK" } } } } },
        }),
      ).rejects.toThrow(OpenAPIRequestValidatorContractError);
    }
  });

  it("coerces composed schemas by branch, validates text content, and keeps numbers exact", async () => {
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Composed API", version: "1.0.0" },
      paths: {
        "/v": {
          get: {
            parameters: [
              { name: "version", in: "query", explode: false, schema: { anyOf: [{ const: "latest" }, { type: "array", items: { type: "integer" } }] } },
              { name: "mode", in: "query", content: { "text/plain": { schema: { type: "string", enum: ["fast", "safe"] } } } },
              { name: "step", in: "query", schema: { type: "number", multipleOf: 0.5 } },
              { name: "id", in: "query", schema: { type: "integer" } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });

    const latest = validator.validate({ method: "GET", url: "/v?version=latest&mode=fast&step=0.3" });
    expect(latest.valid).toBe(false);
    if (!latest.valid && latest.code === "invalid_parameters") {
      expect(latest.issues).toEqual([expect.objectContaining({ location: "query", name: "step" })]);
    }

    const list = validator.validate({ method: "GET", url: "/v?version=1,2&step=1000000000.5" });
    expect(list.valid).toBe(true);
    if (list.valid) expect(list.parameters.query).toEqual({ version: [1, 2], step: 1000000000.5 });

    const bad = validator.validate({ method: "GET", url: "/v?mode=slow&step=1000000000.25&id=9007199254740993" });
    expect(bad.valid).toBe(false);
    if (!bad.valid && bad.code === "invalid_parameters") {
      expect(bad.issues).toEqual([
        expect.objectContaining({ location: "query", name: "mode" }),
        expect.objectContaining({ location: "query", name: "step" }),
        expect.objectContaining({ location: "query", name: "id", message: "Integer value is outside the exactly representable range" }),
      ]);
    }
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

    const sciRounded = validator.validate({ method: "GET", url: "/nums?exactConst=9.007199254740993e15" });
    expect(sciRounded.valid).toBe(false);
  });

  it("reads dynamic exploded form object members and rejects ambiguous ownership at creation", async () => {
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Exploded Form API", version: "1.0.0" },
      paths: {
        "/items": {
          get: {
            parameters: [
              {
                name: "page",
                in: "query",
                schema: {
                  type: "object",
                  properties: { size: { type: "integer" } },
                  additionalProperties: { type: "string", minLength: 2 },
                },
              },
              { name: "mode", in: "query", schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });

    const ok = validator.validate({ method: "GET", url: "/items?size=20&cursor=next&mode=fast" });
    expect(ok.valid).toBe(true);
    if (ok.valid) {
      expect(ok.parameters.query).toEqual({ page: { size: 20, cursor: "next" }, mode: "fast" });
    }

    const badExtra = validator.validate({ method: "GET", url: "/items?size=20&cursor=x" });
    expect(badExtra.valid).toBe(false);
    if (!badExtra.valid && badExtra.code === "invalid_parameters") {
      expect(badExtra.issues).toEqual([
        expect.objectContaining({ location: "query", name: "page", path: "cursor" }),
      ]);
    }

    await expect(
      createOpenAPIRequestValidator({
        openapi: "3.1.0",
        info: { title: "Two Dynamic Objects", version: "1.0.0" },
        paths: {
          "/dup": {
            get: {
              parameters: [
                { name: "a", in: "query", schema: { type: "object", properties: { x: { type: "string" } } } },
                { name: "b", in: "query", schema: { type: "object", properties: { y: { type: "string" } } } },
              ],
              responses: { "200": { description: "OK" } },
            },
          },
        },
      }),
    ).rejects.toThrow(OpenAPIRequestValidatorContractError);
  });

  it("bounds uniqueItems validation in linear time and respects maxItems", async () => {
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Unique Items API", version: "1.0.0" },
      paths: {
        "/u": {
          get: {
            parameters: [
              { name: "capped", in: "query", content: { "application/json": { schema: { type: "array", maxItems: 5, uniqueItems: true } } } },
              { name: "unbounded", in: "query", content: { "application/json": { schema: { type: "array", uniqueItems: true } } } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });

    const t0 = performance.now();
    const overCap = validator.validate({
      method: "GET",
      path: "/u",
      query: { capped: JSON.stringify(Array.from({ length: 20_000 }, (_, i) => i)) },
    });
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(overCap.valid).toBe(false);

    const dupObj = validator.validate({
      method: "GET",
      path: "/u",
      query: { unbounded: JSON.stringify([{ a: 1, b: 2 }, { b: 2, a: 1 }]) },
    });
    expect(dupObj.valid).toBe(false);

    const t1 = performance.now();
    const overBudget = validator.validate({
      method: "GET",
      path: "/u",
      query: { unbounded: JSON.stringify(Array.from({ length: 60_000 }, (_, i) => i)) },
    });
    expect(performance.now() - t1).toBeLessThan(2_000);
    expect(overBudget.valid).toBe(false);
    if (!overBudget.valid && overBudget.code === "invalid_parameters") {
      expect(overBudget.issues).toEqual([
        expect.objectContaining({ location: "query", name: "unbounded", message: "Array uniqueness validation exceeded supported work budget" }),
      ]);
    }
  });

  it("handles structured query delimiter boundaries, pipeDelimited %7C, deepObject encoded brackets, and schema-aware coercion", async () => {
    const validator = await createOpenAPIRequestValidator({
      openapi: "3.1.0",
      info: { title: "Coercion & Delimiters API", version: "1.0.0" },
      paths: {
        "/c": {
          get: {
            parameters: [
              { name: "ids", in: "query", explode: false, schema: { type: "array", items: { type: "string" } } },
              { name: "pipes", in: "query", style: "pipeDelimited", schema: { type: "array", items: { type: "integer" } } },
              {
                name: "tuple",
                in: "query",
                explode: false,
                schema: { type: "array", prefixItems: [{ type: "integer" }, { type: "boolean" }], items: { type: "string" } },
              },
              {
                name: "meta",
                in: "query",
                style: "deepObject",
                schema: { type: "object", patternProperties: { "^x-": { type: "integer" } } },
              },
              {
                name: "choice",
                in: "query",
                style: "deepObject",
                schema: {
                  oneOf: [
                    { type: "object", properties: { kind: { const: "a" }, value: { type: "integer" } }, required: ["kind", "value"] },
                    { type: "object", properties: { kind: { const: "b" }, value: { type: "string" } }, required: ["kind", "value"] },
                  ],
                },
              },
              { name: "implicitObj", in: "query", style: "deepObject", schema: { properties: { owner: { type: "integer" } }, required: ["owner"] } },
              { name: "implicitArr", in: "query", explode: false, schema: { items: { type: "integer" } } },
              { name: "flat", in: "query", style: "deepObject", schema: { type: "object", additionalProperties: { type: "string" } } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });

    const ok = validator.validate({
      method: "GET",
      url: "/c?ids=a%2Cb,c&pipes=1%7C2%7c3&tuple=1,true,ok&meta[x-count]=3&choice[kind]=b&choice[value]=5&implicitObj[owner]=42&implicitArr=7,8&flat[item%5B0%5D]=val",
    });
    expect(ok.valid).toBe(true);
    if (ok.valid) {
      expect(ok.parameters.query).toEqual({
        ids: ["a,b", "c"],
        pipes: [1, 2, 3],
        tuple: [1, true, "ok"],
        meta: { "x-count": 3 },
        choice: { kind: "b", value: "5" },
        implicitObj: { owner: 42 },
        implicitArr: [7, 8],
        flat: { "item[0]": "val" },
      });
    }

    const fromSearchParams = validator.validate({
      method: "GET",
      path: "/c",
      query: new URLSearchParams("ids=a%2Cb,c"),
    });
    expect(fromSearchParams.valid).toBe(false);
    if (!fromSearchParams.valid && fromSearchParams.code === "invalid_parameters") {
      expect(fromSearchParams.issues).toEqual([expect.objectContaining({ location: "query", name: "ids" })]);
    }

    const nestedDeep = validator.validate({ method: "GET", url: "/c?flat[a][b]=val" });
    expect(nestedDeep.valid).toBe(false);

    const badImplicit = validator.validate({ method: "GET", url: "/c?implicitObj[owner]=abc" });
    expect(badImplicit.valid).toBe(false);
    if (!badImplicit.valid && badImplicit.code === "invalid_parameters") {
      expect(badImplicit.issues).toEqual([expect.objectContaining({ location: "query", name: "implicitObj", path: "owner" })]);
    }
  });

  it("ignores reserved OpenAPI headers, compiles Unicode regex patterns, validates low years, IPv6-IPv4, static path normalization, and rejects allowEmptyValue", async () => {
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

    for (const parameter of [
      { name: "badRe", in: "query", schema: { type: "string", pattern: "[" } },
      { name: "empty", in: "query", allowEmptyValue: true, schema: { type: "boolean" } },
    ]) {
      await expect(
        createOpenAPIRequestValidator({
          openapi: "3.1.0",
          info: { title: "Bad Contract", version: "1.0.0" },
          paths: { "/x": { get: { parameters: [parameter], responses: { "200": { description: "OK" } } } } },
        }),
      ).rejects.toThrow(OpenAPIRequestValidatorContractError);
    }
  });
});
