import { executeCollectionPreRequestScript, executeCollectionTestScript } from "../src/runner/collection-script.js";
import { createCookieJar } from "../src/runner/http-client.js";
import { decodeScriptArgument, decodeScriptRequest } from "../src/runner/script-worker-protocol.js";
import type { AssertionResult } from "../src/types.js";

const ADDRESS = "http://localhost/";
const REFUSAL = "A URL from a script must be text";
const NOT_TEXT: [label: string, value: unknown][] = [
  ["a number", 7],
  ["a short list", [ADDRESS]],
  ["a plain object", { address: ADDRESS }],
];
const SCRIPT_KINDS = ["pre-request", "test"] as const;

function fixture() {
  const cookies = createCookieJar();
  cookies.set("test-item", "original", ADDRESS);
  return {
    req: { method: "GET", url: ADDRESS, headers: { test: "original" } as Record<string, string> },
    env: { sample: "before" } as Record<string, string>,
    cookies,
    timeoutMs: 15_000,
  };
}

async function runScript(kind: (typeof SCRIPT_KINDS)[number], code: string, context: ReturnType<typeof fixture>) {
  if (kind === "pre-request") return executeCollectionPreRequestScript({ code, ...context });
  const assertionResults: AssertionResult[] = [];
  const res = { status: 200, responseTime: 0, headers: {}, body: {} };
  return executeCollectionTestScript({ code, res, assertionResults, ...context });
}

/** Script source for a URL object whose address reads as `value`. */
function urlReading(value: unknown): string {
  return `Object.defineProperty(new URL(${JSON.stringify(ADDRESS)}), "href", { value: ${JSON.stringify(value)} })`;
}

describe.each(NOT_TEXT)("an address that is %s", (_label, value) => {
  it("is refused by both decoders", () => {
    const refusal = new TypeError(REFUSAL);
    expect(() => decodeScriptArgument({ kind: "url", href: value as string })).toThrow(refusal);
    const req = { method: "GET", url: value as string, headers: {} };
    expect(() => decodeScriptRequest({ req, urlIsObject: true })).toThrow(refusal);
    expect(req.url).toBe(value);
  });

  it.each(SCRIPT_KINDS)("reaches a %s script as an error and leaves the jar alone", async (kind) => {
    const context = fixture();
    const before = context.cookies.toJSON();
    const set = vi.spyOn(context.cookies, "set");
    const result = await runScript(kind, `
      let refusal;
      try { cookies.set("test-item", "changed", ${urlReading(value)}); } catch (error) { refusal = error; }
      env.set("refusal", refusal?.name + ": " + refusal?.message);
    `, context);

    expect(result).toEqual({});
    expect(context.env.refusal).toBe(`TypeError: ${REFUSAL}`);
    expect(set).not.toHaveBeenCalled();
    expect(context.cookies.toJSON()).toEqual(before);
  });

  it("fails a pre-request script that assigns it and changes nothing", async () => {
    const context = fixture();
    const { headers } = context.req;
    const result = await runScript("pre-request", `
      env.set("sample", "changed");
      req.headers.test = "changed";
      req.method = "POST";
      req.url = ${urlReading(value)};
    `, context);

    expect(result).toEqual({ error: { message: `Pre-request script failed: ${REFUSAL}` } });
    expect(context.req).toEqual(fixture().req);
    expect(context.req.headers).toBe(headers);
    expect(context.env).toEqual({ sample: "before" });
  });
});

describe.each(SCRIPT_KINDS)("in a %s script", (kind) => {
  it.each([
    ["text", "req.url", ADDRESS],
    ["a URL object", "new URL(req.url)", new URL(ADDRESS)],
  ])("accepts a cookie address given as %s", async (_label, source, received) => {
    const context = fixture();
    const set = vi.spyOn(context.cookies, "set");

    await expect(runScript(kind, `cookies.set("test-item", "changed", ${source});`, context)).resolves.toEqual({});
    expect(set).toHaveBeenCalledExactlyOnceWith("test-item", "changed", received);
    expect(context.cookies.get("test-item", ADDRESS)).toBe("changed");
  });
});

it.each([
  ["text", '"http://localhost/next"', "http://localhost/next"],
  ["a URL object", 'new URL("/next", req.url)', new URL("http://localhost/next")],
])("accepts a request address assigned as %s", async (_label, source, received) => {
  const context = fixture();

  await expect(runScript("pre-request", `req.url = ${source};`, context)).resolves.toEqual({});
  expect(context.req.url).toEqual(received);
});
