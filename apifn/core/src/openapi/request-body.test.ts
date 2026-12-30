import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { createOpenAPIRequestValidator, OpenAPIRequestValidatorContractError, type OpenAPIRequestValidatorOptions } from "../index.js";

type Json = Record<string, unknown>;

const describeBody = (requestBody: unknown, components: Json = {}, openapi = "3.1.0"): Json => ({
  openapi,
  info: { title: "Bodies", version: "1.0.0" },
  components,
  paths: { "/items": { post: { requestBody, responses: { 200: { description: "ok" } } } } },
});
const jsonBody = (schema: unknown, type = "application/json"): Json => ({ required: true, content: { [type]: { schema } } });
const create = (requestBody: unknown, options?: OpenAPIRequestValidatorOptions, components?: Json) =>
  createOpenAPIRequestValidator(describeBody(requestBody, components), options);
const send = (body: unknown, type: string | null = "application/json", headers: Record<string, string> = {}) => ({
  method: "POST", url: "/items", headers: { ...(type === null ? {} : { "content-type": type }), ...headers }, body: body as string,
});
/** A stream of `count` chunks that records how much was pulled and whether it was cancelled. */
function countedStream(count: number, chunk = 10) {
  const seen = { bytes: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (seen.bytes >= count * chunk) return controller.close();
      seen.bytes += chunk;
      controller.enqueue(new Uint8Array(chunk).fill(0x20));
    },
    cancel() { seen.cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, seen };
}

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

describe("content types", () => {
  it.each(["application/json", "application/problem+json"])("checks a %s body and hands it back with its bytes", async (type) => {
    const validator = await create(jsonBody(USER, type));
    const text = '{"name":"Ann","age":null,"tags":["a"]}';
    const request = new Request("https://example.invalid/items", { method: "POST", body: text, headers: { "content-type": `${type}; charset=UTF-8` } });
    const result = await validator.validateRequest(request);
    expect(result).toMatchObject({ valid: true, body: { kind: "json", contentType: type, value: { name: "Ann", age: null, tags: ["a"] } } });
    if (result.valid && result.body.kind === "json") expect(new TextDecoder().decode(result.body.bytes)).toBe(text);
    expect(request.bodyUsed).toBe(true);
    expect(await validator.validateRequest(send('{"name":1}', type))).toMatchObject({ valid: false, code: "invalid_body", status: 400 });
    expect(await validator.validateRequest(request)).toMatchObject({ valid: false, code: "invalid_request", status: 400 });
  });

  it.each([undefined, { type: "string", format: "binary" }])("leaves application/octet-stream to the caller unread (%j)", async (schema) => {
    const validator = await create({ required: true, content: { "application/octet-stream": schema ? { schema } : {} } }, { maxBodyBytes: 5 });
    const { stream, seen } = countedStream(100);
    expect(await validator.validateRequest(send(stream, "application/octet-stream"))).toMatchObject({ valid: true, body: { kind: "unread" } });
    expect(seen).toEqual({ bytes: 0, cancelled: false });
    expect(stream.locked).toBe(false);
    expect(await validator.validateRequest(send(null, "application/octet-stream"))).toMatchObject({ code: "missing_body" });
  });

  it.each([
    "text/plain", "application/xml", "application/problem+json", "application/json; charset=utf-16", "application/json; broken",
    "application/json, application/json", "application/json\u00a0", 'application/json; a="b', 'application/json; charset="utf-1\\6"', "application/json; =", null,
  ])("refuses a request of type %s after one chunk", async (type) => {
    const { stream, seen } = countedStream(100);
    const result = await (await create(jsonBody(USER))).validateRequest(send(stream, type));
    expect(result).toMatchObject({ valid: false, code: "unsupported_content_type", status: 415, issues: [{ location: "body" }] });
    expect(seen).toEqual({ bytes: 10, cancelled: true });
  });

  it.each([
    "*/*", "application/*", "application/*+json", "application/json; charset=utf-8", "text/plain", "multipart/form-data", "application/\u212a+json",
    "application/x-www-form-urlencoded", "image/png",
  ])("refuses a description that declares %s", async (type) => {
    await expect(create(jsonBody({ type: "string" }, type))).rejects.toThrow(`content type '${type}'`);
  });

  it.each([";", "; ;", " ; charset=UTF-8 ;", '; a="b;c, \\"d"; charset="utf\\-8"', "; charset=utf-8; v=1"])("ignores the parameters%s", async (parameters) => {
    expect(await (await create(jsonBody(USER))).validateRequest(send('{"name":"Ann"}', `Application/JSON${parameters}`))).toMatchObject({ valid: true });
  });

  it("refuses a repeated Content-Type header", async () => {
    const headers = [["content-type", 'application/json; a="b'], ["Content-Type", 'c"']] as const;
    expect(await (await create(jsonBody(USER))).validateRequest({ ...send("{}"), headers })).toMatchObject({ code: "unsupported_content_type" });
  });

  it("tells a missing, optional and undeclared body apart", async () => {
    const required = await create(jsonBody(USER));
    const optional = await create({ ...jsonBody(USER), required: false });
    for (const body of [undefined, null, "", countedStream(0).stream]) {
      const type = body === null ? null : "application/json";
      expect(await required.validateRequest(send(body, type))).toMatchObject({ code: "missing_body", status: 400 });
    }
    expect(await optional.validateRequest(send(countedStream(0).stream, null))).toMatchObject({ valid: true, body: { kind: "absent" } });
    const lying = send(countedStream(0).stream, null, { "content-length": "2" });
    expect(await optional.validateRequest(lying)).toMatchObject({ valid: true, body: { kind: "absent" } });
    const none = await create(undefined);
    expect(await none.validateRequest(send("x", "text/plain"))).toMatchObject({ valid: true, body: { kind: "undeclared" } });
  });
});

describe("size bound", () => {
  it.each([[{}, 40], [{ "content-length": "5" }, 40], [{ "content-length": "1000" }, 0], [{ "content-length": "1000, 1000" }, 40]])("stops a longer stream (%j)", async (headers, pulled) => {
    const { stream, seen } = countedStream(100);
    const result = await (await create(jsonBody(USER), { maxBodyBytes: 35 })).validateRequest(send(stream, "application/json", headers));
    expect(result).toMatchObject({ valid: false, code: "body_too_large", status: 413 });
    expect(seen).toEqual({ bytes: pulled, cancelled: true });
  });

  it("counts encoded bytes, up to and including the bound", async () => {
    const validator = await create(jsonBody({ type: "string" }), { maxBodyBytes: 6 });
    expect(await validator.validateRequest(send('"éé"'))).toMatchObject({ valid: true });
    expect(await validator.validateRequest(send('"ééa"'))).toMatchObject({ code: "body_too_large" });
    expect(await validator.validateRequest(send(new TextEncoder().encode('"ééa"')))).toMatchObject({ code: "body_too_large" });
  });

  it("joins many chunks and reports a failing stream", async () => {
    const validator = await create(jsonBody({ type: "string" }));
    const text = JSON.stringify("ab".repeat(100_000));
    const bytes = new TextEncoder().encode(text);
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull: (controller) => (at < bytes.length ? controller.enqueue(bytes.slice(at, (at += 999))) : controller.close()),
    });
    expect(await validator.validateRequest(send(stream))).toMatchObject({ valid: true, body: { value: JSON.parse(text) } });
    const failing = new ReadableStream({ pull() { throw new Error("test-detail"); } });
    const result = await validator.validateRequest(send(failing));
    expect(result).toMatchObject({ valid: false, code: "invalid_request" });
    expect(JSON.stringify(result)).not.toContain("test-detail");
  });

  it.each([0, -1, 1.5, Infinity])("refuses maxBodyBytes %s", async (maxBodyBytes) => {
    await expect(create(undefined, { maxBodyBytes })).rejects.toThrow("maxBodyBytes");
  });
});

describe("results", () => {
  it.each(["{", '{"name":"test-secret"', "nul", " "])("reports malformed text %j without repeating it", async (text) => {
    const result = await (await create(jsonBody(USER))).validateRequest(send(text));
    expect(result).toMatchObject({ valid: false, code: "malformed_body", status: 400, issues: [{ location: "body", path: "" }] });
    expect(JSON.stringify(result.valid ? {} : result.issues)).not.toContain("test-secret");
  });

  it("refuses invalid UTF-8", async () => {
    const bytes = new Uint8Array([0x22, 0xff, 0x22]);
    expect(await (await create(jsonBody({ type: "string" }))).validateRequest(send(bytes))).toMatchObject({ code: "malformed_body" });
  });

  it("points into the body and hands back no part of an invalid one", async () => {
    const result = await (await create(jsonBody(USER))).validateRequest(send('{"name":"q","age":7,"hidden-name":1}'));
    expect(result).toEqual({
      valid: false, code: "invalid_body", status: 400, matched: expect.objectContaining({ method: "POST", pathTemplate: "/items" }),
      issues: [
        { code: "invalid_body", location: "body", path: "/name", message: "String length must be at least 2" },
        { code: "invalid_body", location: "body", path: "", message: "Object must not have properties that are not declared" },
      ],
    });
  });

  it("keeps __proto__ as own data", async () => {
    const result = await (await create(jsonBody({ type: "object" }))).validateRequest(send('{"__proto__":{"polluted":true}}'));
    if (!result.valid || result.body.kind !== "json") throw new Error("expected a valid body");
    expect(Object.keys(result.body.value as Json)).toEqual(["__proto__"]);
    expect((result.body.value as Json).polluted).toBeUndefined();
  });

  it("checks the parameters first and leaves the body alone when they fail", async () => {
    const document = describeBody(jsonBody(USER)) as { paths: Record<string, Record<string, Json>> };
    document.paths["/items"]!.post!.parameters = [{ name: "q", in: "query", required: true, schema: { type: "integer" } }];
    const validator = await createOpenAPIRequestValidator(document as unknown as Json);
    const { stream, seen } = countedStream(3);
    expect(await validator.validateRequest(send(stream))).toMatchObject({ code: "invalid_parameters" });
    expect(seen).toEqual({ bytes: 0, cancelled: false });
    expect(stream.locked).toBe(false);
    const valid = await validator.validateRequest({ ...send('{"name":"Ann"}'), url: "/items?q=1" });
    expect(valid).toMatchObject({ valid: true, parameters: { query: { q: 1 } }, body: { value: { name: "Ann" } } });
    expect(await validator.validateRequest({ method: "GET", url: "/items" })).toMatchObject({ code: "method_not_allowed" });
  });

  it("refuses a stream that was read before, in full or in part", async () => {
    const json = await create({ ...jsonBody({ type: "integer" }), required: false });
    const binary = await create({ content: { "application/octet-stream": {} } });
    for (const reads of [1, 3]) {
      const stream = new Blob(["1"]).stream().pipeThrough(new TransformStream({ flush: (controller) => controller.enqueue(new Uint8Array([0x32])) }));
      const reader = stream.getReader();
      for (let i = 0; i < reads; i += 1) await reader.read();
      reader.releaseLock();
      expect(await json.validateRequest(send(stream))).toMatchObject({ valid: false, code: "invalid_request" });
      expect(await binary.validateRequest(send(stream, "application/octet-stream"))).toMatchObject({ valid: false, code: "invalid_request" });
    }
  });

  it("cancels a stream that was read before, whatever bodyUsed says", async () => {
    const validator = await create(jsonBody({ type: "integer" }));
    for (const extra of [{}, { bodyUsed: false }]) {
      const { stream, seen } = countedStream(3);
      const reader = stream.getReader();
      await reader.read();
      reader.releaseLock();
      expect(await validator.validateRequest({ ...send(stream), ...extra })).toMatchObject({ valid: false, code: "invalid_request" });
      expect(seen).toEqual({ bytes: 10, cancelled: true });
    }
  });

  it("reads bytes of another realm and keeps its own copy", async () => {
    const validator = await create(jsonBody({ type: "string" }), { maxBodyBytes: 8 });
    const foreign = runInNewContext("new Uint8Array([34, 97, 34])") as Uint8Array;
    const chunks = new ReadableStream({ start(controller) { controller.enqueue(foreign); controller.close(); } });
    expect(await validator.validateRequest(send(chunks))).toMatchObject({ valid: true, body: { value: "a" } });
    const pending = validator.validateRequest(send(foreign));
    foreign.fill(0);
    expect(await pending).toMatchObject({ valid: true, body: { value: "a", bytes: new Uint8Array([34, 97, 34]) } });
  });

  it("answers a body it cannot read without rejecting", async () => {
    const validator = await create({ ...jsonBody(USER), required: false });
    const locked = countedStream(1).stream;
    locked.getReader();
    const textChunks = new ReadableStream({ start(controller) { controller.enqueue("{}"); } });
    const throwing = Object.defineProperty(send(""), "body", { get() { throw new Error("test-detail"); } });
    for (const request of [send(locked), send(textChunks), send({ name: "Ann" }), throwing]) {
      expect(await validator.validateRequest(request)).toMatchObject({ valid: false, code: "invalid_request", status: 400, issues: [{ location: "request" }] });
    }
  });

  it("does not look at the body in validate", async () => {
    const { stream, seen } = countedStream(3);
    expect((await create(jsonBody(USER))).validate(send(stream, "text/plain"))).toMatchObject({ valid: true });
    expect(seen.bytes).toBe(0);
  });
});

describe("declared bodies", () => {
  it("are read through references", async () => {
    const components = { requestBodies: { B: jsonBody({ $ref: "#/components/schemas/S" }) }, schemas: { S: { type: "integer", minimum: 3 } } };
    const validator = await create({ $ref: "#/components/requestBodies/B", description: "d" }, undefined, components);
    expect(await validator.validateRequest(send("3"))).toMatchObject({ valid: true, body: { value: 3 } });
    expect(await validator.validateRequest(send("2"))).toMatchObject({ code: "invalid_body" });
    expect(await validator.validateRequest(send(null))).toMatchObject({ code: "missing_body" });
  });

  it.each<[string, unknown]>([
    ["'required'", { $ref: "#/components/requestBodies/B", required: false }],
    ["'content'", { $ref: "#/components/requestBodies/B", content: { "text/plain": {} } }],
    ["'schema'", { content: { "application/json": { $ref: "#/components/x-media", schema: { type: "string" } } } }],
    ["declare a schema object", { content: { "application/json": {} } }],
    ["'allOf'", jsonBody({ allOf: [{ type: "string" }] })],
    ["content type 'APPLICATION/JSON'", { content: { "application/json": { schema: { type: "string" } }, "APPLICATION/JSON": { schema: { type: "string" } } } }],
    ["schema of content type", { content: { "application/octet-stream": { schema: { type: "string", format: "binary", maxLength: 5 } } } }],
    ["schema of content type", { content: { "application/octet-stream": { schema: { type: "string" } } } }],
    ["empty content", { content: {} }],
  ])("are refused at creation, for the whole description: %s", async (message, requestBody) => {
    const document = describeBody(requestBody, { requestBodies: { B: jsonBody({ type: "string" }) }, "x-media": { schema: { type: "integer" } } }) as { paths: Json };
    document.paths["/other"] = { get: { responses: { 200: { description: "ok" } } } };
    const created = createOpenAPIRequestValidator(document as unknown as Json);
    await expect(created).rejects.toThrow(message);
    await expect(created).rejects.toBeInstanceOf(OpenAPIRequestValidatorContractError);
  });

  it("accept null for a nullable type of OpenAPI 3.0", async () => {
    const validator = await createOpenAPIRequestValidator(describeBody(jsonBody({ type: "string", nullable: true }), {}, "3.0.3"));
    expect(await validator.validateRequest(send("null"))).toMatchObject({ valid: true, body: { value: null } });
  });
});
