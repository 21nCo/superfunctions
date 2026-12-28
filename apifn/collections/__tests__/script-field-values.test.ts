import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { executeCollectionPreRequestScript, executeCollectionTestScript } from "../src/runner/collection-script.js";
import { createCookieJar } from "../src/runner/http-client.js";
import { runCollection } from "../src/runner/runner.js";
import type { AssertionResult, Collection } from "../src/types.js";

const ADDRESS = "http://localhost/";
const EXPIRED = { name: "test-expired", value: "old", domain: "localhost", path: "/", expiresAt: 1 };
const FIELD_HELP = "must be text, a number, true, false, null, a date or a flat list of these; " +
  "turn an object into text first, for example with JSON.stringify";
const URL_HELP = "must be a valid address, given as text or a URL object";
const HEADERS_HELP = "must be an object of header names and values";
const LIST_HELP = "must be a list of texts";
const DATE = "new Date(0)";

function fixture() {
  return {
    req: { method: "POST", url: ADDRESS, headers: { test: "original" } as Record<string, string>, body: "original" },
    env: { sample: "before" } as Record<string, string>,
    cookies: createCookieJar(),
    timeoutMs: 15_000,
  };
}

describe("values that keep working", () => {
  let server: Server;
  let received: { method?: string; headers: IncomingMessage["headers"]; body: string } | undefined;
  let base = "";

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        received = { method: request.method, headers: request.headers, body };
        response.end("ok");
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => new Promise((resolve) => { server.close(resolve); }));

  async function run(code: string) {
    received = undefined;
    const collection: Collection = {
      info: { name: "Script fields", type: "collection" },
      rootDir: "/tmp",
      environments: {},
      items: [{
        kind: "request", name: "sample", path: "sample.yml",
        request: {
          info: { name: "sample", type: "http", seq: 1 },
          http: { method: "POST", url: base },
          runtime: { scripts: [{ type: "pre-request", code }] },
        },
      }],
    };
    const report = await runCollection(collection, { environment: { name: "Test", variables: {} }, allowScripts: true });
    expect(report.results[0]).toMatchObject({ status: "passed" });
    return received!;
  }

  it.each([
    ["text", '"sample"', "sample"],
    ["empty text", '""', ""],
    ["a number", "7", "7"],
    ["true", "true", "true"],
    ["false", "false", "false"],
    ["null", "null", ""],
    ["undefined", "undefined", ""],
    ["a big integer", "5n", "5"],
    ["a list with one number", "[7]", "7"],
    ["a list with JSON text", '[\'{"a":1}\']', '{"a":1}'],
    ["a String object", 'new String("sample")', "sample"],
    ["JSON text of an object", "JSON.stringify({ a: [1] })", '{"a":[1]}'],
  ])("sends a body that is %s", async (_label, source, body) => {
    expect((await run(`req.body = ${source};`)).body).toBe(body);
  });

  it.each([
    ["text", '"sample"', "sample"],
    ["a number", "7", "7"],
    ["a boolean", "false", "false"],
    ["null", "null", "null"],
    ["undefined", "undefined", "undefined"],
    ["a list of texts", '["a", "b"]', "a,b"],
    ["a mixed list", '["a", 7, true, null]', "a,7,true,"],
    ["an empty list", "[]", ""],
    ["a list with a property named like a list method", 'Object.assign(["a", "b"], { every: 0 })', "a,b"],
    ["a match result", '"sample-7".match(/[a-z]+/)', "sample"],
    ["a String object", 'new String("sample")', "sample"],
    ["a list of String objects", '[new String("a"), "b"]', "a,b"],
    ["a date", DATE, String(new Date(0))],
  ])("sends a header value that is %s", async (_label, source, header) => {
    expect((await run(`req.headers["x-test"] = ${source};`)).headers["x-test"]).toBe(header);
  });

  it.each([
    ["a new object", '{ "x-test": 7 }', "7"],
    ["a number", "7", undefined],
    ["true", "true", undefined],
    ["empty text", '""', undefined],
    ["a String object", 'new String("ok")', undefined],
  ])("sends the request when all headers are replaced by %s", async (_label, source, header) => {
    expect((await run(`req.headers = ${source};`)).headers["x-test"]).toBe(header);
  });

  it.each([
    ["text", 'req.method = "PUT"', "PUT"],
    ["a list with one text", 'req.method = ["PUT"]', "PUT"],
    ["a String object", 'req.method = new String("PUT")', "PUT"],
    ["omitted", "delete req.method; delete req.body", "GET"],
  ])("sends a method that is %s", async (_label, code, method) => {
    expect((await run(code)).method).toBe(method);
  });

  it.each([
    ["text", "String(req.url)"],
    ["a URL object", "new URL(req.url)"],
    ["a list with one text", "[req.url]"],
    ["a String object", "new String(req.url)"],
  ])("sends to an address that is %s, for the request and for cookies", async (_label, source) => {
    const { headers } = await run(`
      const url = ${source};
      cookies.set("first", "1", url);
      cookies.storeFromResponse(url, ["second=2"]);
      cookies.set("third", "3", url);
      cookies.delete("third", url);
      if (cookies.get("first", url) !== "1") throw new Error("get");
      if (cookies.getCookieHeader(url) !== "first=1; second=2") throw new Error("getCookieHeader");
      req.url = url;
    `);
    expect(headers.cookie).toBe("first=1; second=2");
  });

  it.each([
    ["text", '"a"', "a=a"],
    ["a number", "7", "7=7"],
    ["true", "true", "true=true"],
    ["null", "null", "null=null"],
    ["undefined", "undefined", "undefined=undefined"],
    ["a flat list", '["a", 7]', "a,7=a,7"],
    ["a String object", 'new String("a")', "a=a"],
    ["a date", DATE, `${new Date(0)}=${new Date(0)}`],
    ["a URL object", 'new URL("http://localhost/a")', "http://localhost/a=http://localhost/a"],
  ])("sends a cookie whose name and value are %s", async (_label, source, cookie) => {
    expect((await run(`cookies.set(${source}, ${source}, req.url);`)).headers.cookie).toBe(cookie);
  });

  it.each(["", ", undefined", ", null", ', ""', ", NaN"])("reads and deletes a cookie with the address left out: (name%s)", async (rest) => {
    const { headers } = await run(`
      cookies.set("a", 7, req.url);
      req.headers["x-test"] = cookies.get("a"${rest});
      cookies.delete("a"${rest});
    `);
    expect(headers["x-test"]).toBe("7");
    expect(headers.cookie).toBeUndefined();
  });

  it.each([
    ["an empty list", "[]", undefined],
    ["String objects", '[new String("a=1"), "b=2"]', "a=1; b=2"],
    ["a list with a property named like a list method", 'Object.assign(["a=1"], { every: 0 })', "a=1"],
    ["plain text", '"a=1"', undefined],
  ])("stores response cookies given as %s", async (_label, source, cookie) => {
    expect((await run(`cookies.storeFromResponse(req.url, ${source});`)).headers.cookie).toBe(cookie);
  });

  it("leaves other properties of the request to later scripts", async () => {
    const context = fixture();
    const code = "req.sample = { list: [[1]] };";
    await expect(executeCollectionPreRequestScript({ code, ...context })).resolves.toEqual({});
    expect(context.req).toMatchObject({ sample: { list: [[1]] } });
  });
});

const NOT_A_FIELD: [label: string, source: string][] = [
  ["an object", "({ a: 1 })"],
  ["a list in a list", '[["a"]]'],
  ["a list with an object", "[{ a: 1 }]"],
  ["a list with gaps", "[, 7]"],
  ["a Map", 'new Map([["a", "b"]])'],
  ["bytes", "new Uint8Array([65])"],
];

describe.each(NOT_A_FIELD)("%s", (_label, source) => {
  it.each([
    ["req.url", `req.url = ${source}`, URL_HELP],
    ["req.method", `req.method = ${source}`, FIELD_HELP],
    ["req.body", `req.body = ${source}`, FIELD_HELP],
    ['req.headers["x-test"]', `req.headers = { "x-test": ${source} }`, FIELD_HELP],
    ['req.headers["test"]', `req.headers.test = ${source}`, FIELD_HELP],
    ['req.headers["test"]', `req.headers.test = ${source}; req.headers = {}`, FIELD_HELP],
  ])("is refused as %s and changes nothing: %s", async (field, code, help) => {
    const context = fixture();
    const { headers } = context.req;
    const result = await executeCollectionPreRequestScript({ code: `env.set("sample", "changed"); ${code};`, ...context });

    expect(result).toEqual({ error: { message: `Pre-request script failed: ${field} ${help}` } });
    expect(context.req).toEqual(fixture().req);
    expect(context.req.headers).toBe(headers);
    expect(context.env).toEqual({ sample: "before" });
  });

  it.each([
    ["get", "name", `${source}, req.url`, FIELD_HELP],
    ["get", "url", `"a", ${source}`, URL_HELP],
    ["get", "argument 3", `"a", req.url, ${source}`, FIELD_HELP],
    ["set", "name", `${source}, "b", req.url`, FIELD_HELP],
    ["set", "value", `"a", ${source}, req.url`, FIELD_HELP],
    ["set", "url", `"a", "b", ${source}`, URL_HELP],
    ["delete", "name", `${source}, req.url`, FIELD_HELP],
    ["delete", "url", `"a", ${source}`, URL_HELP],
    ["getCookieHeader", "url", source, URL_HELP],
    ["storeFromResponse", "url", `${source}, ["a=b"]`, URL_HELP],
    ["storeFromResponse", "headers", `req.url, ${source}`, LIST_HELP],
  ] as const)("does not reach the jar through cookies.%s as %s", async (method, argument, args, help) => {
    await expectJarUntouched("pre-request", method, args, `cookies.${method} ${argument} ${help}`);
  });
});

it.each([
  ["a list", '["a"]'],
  ["a Map", "new Map()"],
  ["a date", DATE],
])("refuses %s in place of all headers", async (_label, source) => {
  const context = fixture();
  const result = await executeCollectionPreRequestScript({ code: `req.headers = ${source};`, ...context });
  expect(result).toEqual({ error: { message: `Pre-request script failed: req.headers ${HEADERS_HELP}` } });
  expect(context.req).toEqual(fixture().req);
});

it("stores nothing from a header list with an entry that is not text", async () => {
  await expectJarUntouched("pre-request", "storeFromResponse", 'req.url, ["a=b", 7]', `cookies.storeFromResponse headers ${LIST_HELP}`);
});

it.each([
  ["pre-request", "get", '"a", "not an address"', `cookies.get url ${URL_HELP}`],
  ["pre-request", "delete", '"a", "not an address"', `cookies.delete url ${URL_HELP}`],
  ["pre-request", "getCookieHeader", '"not an address"', `cookies.getCookieHeader url ${URL_HELP}`],
  ["pre-request", "getCookieHeader", "", `cookies.getCookieHeader url ${URL_HELP}`],
  ["test", "get", '"a", "not an address"', "Invalid arguments for collection cookie method get"],
  ["test", "getCookieHeader", '"not an address"', "Invalid arguments for collection cookie method getCookieHeader"],
] as const)("refuses an invalid address before the jar in a %s script: cookies.%s(%s)", expectJarUntouched);

it("reads a cookie with empty text as the address in a test script", async () => {
  const context = fixture();
  context.cookies.set("a", "sample", ADDRESS);
  await runTestScript('env.set("found", cookies.get("a", ""));', context);
  expect(context.env.found).toBe("sample");
});

async function runTestScript(code: string, context: ReturnType<typeof fixture>) {
  const assertionResults: AssertionResult[] = [];
  const res = { status: 200, responseTime: 0, headers: {}, body: {} };
  return executeCollectionTestScript({ code, res, assertionResults, ...context });
}

/** Runs one cookie call in a script that catches its error, against a jar that still holds an expired cookie. */
async function expectJarUntouched(
  kind: "pre-request" | "test",
  method: "get" | "set" | "delete" | "getCookieHeader" | "storeFromResponse",
  args: string,
  message: string,
) {
  const context = { ...fixture(), cookies: createCookieJar([EXPIRED]) };
  const call = vi.spyOn(context.cookies, method);
  const code = `
    let refusal;
    try { cookies.${method}(${args}); } catch (error) { refusal = error; }
    env.set("refusal", refusal?.name + ": " + refusal?.message);
  `;
  const result = kind === "test"
    ? await runTestScript(code, context)
    : await executeCollectionPreRequestScript({ code, ...context });

  expect(result).toEqual({});
  expect(context.env.refusal).toBe(`TypeError: ${message}`);
  expect(call).not.toHaveBeenCalled();
}
