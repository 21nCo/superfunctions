import { serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { executeCollectionTestScript } from "../src/runner/collection-script.js";
import { createCookieJar } from "../src/runner/http-client.js";
import { MAX_TRANSPORT_BYTES, TRANSPORT_CHUNK_BYTES } from "../src/runner/response-transport.js";
import type { AssertionResult } from "../src/types.js";

function fixture(code: string) {
  return {
    code,
    req: { method: "GET", url: "http://localhost/", headers: { test: "original" } },
    res: { status: 200, responseTime: 0, headers: {}, body: { text: "original" } },
    env: { sample: "before" },
    cookies: createCookieJar(),
    assertionResults: [] as AssertionResult[],
    timeoutMs: 15_000,
  };
}

function expectBounded(sizes: number[]) {
  expect(sizes.length).toBeGreaterThan(0);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(TRANSPORT_CHUNK_BYTES);
  expect(sizes.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(MAX_TRANSPORT_BYTES);
}

afterEach(() => vi.restoreAllMocks());

it("replays all edit chunks, including a value shared by the request and response", async () => {
  const emitted = vi.spyOn(Worker.prototype, "emit");
  const textLength = 3 * TRANSPORT_CHUNK_BYTES;
  const options = fixture(`
    const body = res.json();
    body.text = "x".repeat(${textLength});
    req.body = body;
    req.headers.test = "edited";
    env.set("sample", "after");
    expect(body.text.length).to.equal(${textLength});
  `);

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toEqual([{ name: "assertion 1", passed: true }]);
  expect(options.req).toMatchObject({ headers: { test: "edited" } });
  expect(Reflect.get(options.req, "body")).toBe(options.res.body);
  expect(options.res.body.text).toBe("x".repeat(textLength));
  expect(options.env).toEqual({ sample: "after" });
  const frames = emitted.mock.calls.filter(([event, frame]) => event === "message" && frame?.kind === "edits");
  expect(frames.length).toBeGreaterThan(1);
  expectBounded(frames.map(([, frame]) => serialize(frame).byteLength));
});

it("discards over-budget response and request edits and returns assertions and environment edits", async () => {
  const options = fixture(`
    env.set("sample", "kept");
    req.headers.test = "discarded";
    res.json().text = "x".repeat(${MAX_TRANSPORT_BYTES + 1});
    expect(req.headers.test).to.equal("discarded");
  `);

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toEqual([
    { name: "assertion 1", passed: true },
    { name: "script response edits", passed: false, error: expect.stringMatching(/^Response edits were discarded: /) },
  ]);
  expect(options.req.headers).toEqual({ test: "original" });
  expect(options.res.body).toEqual({ text: "original" });
  expect(options.env).toEqual({ sample: "kept" });

  options.code = 'expect(env.get("sample")).to.equal("kept");';
  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults.at(-1)).toEqual({ name: "assertion 1", passed: true });
});

it("reports that retained environment edits also apply through shared references", async () => {
  const options = fixture(`
    env.set("sample", "kept");
    res.json().text = "x".repeat(${MAX_TRANSPORT_BYTES + 1});
  `);
  options.req.headers = Object.assign(options.env, options.req.headers);

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toEqual([{
    name: "script response edits",
    passed: false,
    error: expect.stringContaining("environment edits that fit still apply wherever the environment object is shared"),
  }]);
  expect(options.req.headers).toBe(options.env);
  expect(options.env.sample).toBe("kept");
  expect(options.res.body.text).toBe("original");
});

it("does not apply staged edits when the worker reports a detached failure", async () => {
  const options = fixture(`
    res.json().text = "discarded";
    env.set("sample", "discarded");
    void Promise.reject(new Error("detached test failure"));
  `);

  await expect(executeCollectionTestScript(options)).resolves.toEqual({
    error: { message: "Test script failed: detached test failure" },
  });
  expect(options.res.body.text).toBe("original");
  expect(options.env).toEqual({ sample: "before" });
});

it("returns cookie frame errors to the script and refuses an oversized write before changing the jar", async () => {
  const options = fixture(`
    const url = new URL(req.url);
    for (const operation of [
      () => cookies.set("test-refused", "x".repeat(${TRANSPORT_CHUNK_BYTES}), url),
      () => cookies.get("test-large", url),
    ]) {
      let message;
      try { operation(); } catch (error) { message = error.message; }
      expect(message).to.equal("Cookie data exceeds the script transport chunk limit");
    }
    cookies.set("test-accepted", "test-cookie-value", url);
    expect(cookies.get("test-accepted", url)).to.equal("test-cookie-value");
  `);
  options.cookies.set("test-large", "x".repeat(TRANSPORT_CHUNK_BYTES), options.req.url);
  const writes = vi.spyOn(options.cookies, "set");

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toHaveLength(3);
  expect(options.assertionResults.every(({ passed }) => passed)).toBe(true);
  expect(writes).toHaveBeenCalledExactlyOnceWith("test-accepted", "test-cookie-value", new URL(options.req.url));
  expect(options.cookies.get("test-refused")).toBeUndefined();
  expect(options.cookies.get("test-accepted")).toBe("test-cookie-value");
});

it("rejects a malformed cookie header list without giving any entries to the jar", async () => {
  const options = fixture(`
    const url = new URL(req.url);
    let refusal;
    try { cookies.storeFromResponse(url, ["test-item=updated", 7]); } catch (error) { refusal = error; }
    expect(refusal?.name).to.equal("TypeError");
    expect(cookies.get("test-item", url)).to.equal("original");
    cookies.storeFromResponse(url, ["test-item=accepted", "test-other=stored"]);
  `);
  options.cookies.set("test-item", "original", options.req.url);
  const store = vi.spyOn(options.cookies, "storeFromResponse");

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toEqual([
    { name: "assertion 1", passed: true },
    { name: "assertion 2", passed: true },
  ]);
  expect(store).toHaveBeenCalledExactlyOnceWith(new URL(options.req.url), ["test-item=accepted", "test-other=stored"]);
  expect(options.cookies.getCookieHeader(options.req.url)).toBe("test-item=accepted; test-other=stored");
});

it("validates arguments for cookie clearing and serialization", async () => {
  const options = fixture(`
    for (const method of ["clear", "toJSON"]) {
      let refusal;
      try { cookies[method](7); } catch (error) { refusal = error; }
      expect(refusal?.name).to.equal("TypeError");
    }
    expect(cookies.get("test-item")).to.equal("original");
    expect(cookies.toJSON()[0].name).to.equal("test-item");
    expect(JSON.parse(JSON.stringify({ jar: cookies })).jar[0].name).to.equal("test-item");
    cookies.clear();
    expect(cookies.get("test-item")).to.equal(undefined);
  `);
  options.cookies.set("test-item", "original");
  const clear = vi.spyOn(options.cookies, "clear");
  const toJSON = vi.spyOn(options.cookies, "toJSON");

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toHaveLength(6);
  expect(options.assertionResults.every(({ passed }) => passed)).toBe(true);
  expect(clear).toHaveBeenCalledExactlyOnceWith();
  expect(toJSON.mock.calls).toEqual([[], []]);
});

it.each([
  ["empty", '""'],
  ["explicitly undefined", "undefined"],
  ["invalid", '"not an address"'],
])("rejects an %s cookie deletion URL and accepts scoped and unscoped deletion", async (_label, invalidUrl) => {
  const options = fixture(`
    const url = new URL(req.url);
    const otherUrl = "https://example.test/";
    let refusal;
    try { cookies.delete("test-item", ${invalidUrl}); } catch (error) { refusal = error; }
    expect(refusal?.name).to.equal("TypeError");
    expect(cookies.get("test-item", url)).to.equal("local");
    expect(cookies.get("test-item", otherUrl)).to.equal("remote");
    cookies.delete("test-item", url);
    expect(cookies.get("test-item", url)).to.equal(undefined);
    expect(cookies.get("test-item", otherUrl)).to.equal("remote");
    cookies.delete("test-item");
  `);
  options.cookies.set("test-item", "local", options.req.url);
  options.cookies.set("test-item", "remote", "https://example.test/");
  const deleteCookie = vi.spyOn(options.cookies, "delete");

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toHaveLength(5);
  expect(options.assertionResults.every(({ passed }) => passed)).toBe(true);
  expect(deleteCookie.mock.calls).toEqual([["test-item", new URL(options.req.url)], ["test-item"]]);
  expect(options.cookies.get("test-item")).toBeUndefined();
});

it.each([
  ["requests", 'cookies.set("test-loop", text + index)', "Cookie requests exceeds the 10 MiB script transport limit"],
  ["replies", 'cookies.get("test-large")', "Cookie replies exceed the script transport limit"],
])("bounds aggregate cookie %s and runs the next script", async (_direction, operation, refusal) => {
  const emitted = vi.spyOn(Worker.prototype, "emit");
  const posted = vi.spyOn(Worker.prototype, "postMessage");
  const textLength = TRANSPORT_CHUNK_BYTES - 1024;
  const options = fixture(`
    const text = "x".repeat(${textLength});
    let refused = 0;
    for (let index = 0; index < 43; index++) {
      try { ${operation}; } catch (error) {
        expect(error.message).to.equal(${JSON.stringify(refusal)});
        refused++;
      }
    }
    expect(refused).to.equal(3);
  `);
  options.cookies.set("test-large", "x".repeat(textLength));

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toHaveLength(4);
  expect(options.assertionResults.every(({ passed }) => passed)).toBe(true);
  const calls = emitted.mock.calls.filter(([event, frame]) => event === "message" && frame?.kind === "cookie-frame");
  const replies = posted.mock.calls.flatMap(([frame]) => frame instanceof Uint8Array ? [frame.byteLength] : []);
  expectBounded(calls.map(([, frame]) => frame.payload.byteLength));
  expectBounded(replies);
  expect(calls).toHaveLength(_direction === "requests" ? 40 : 41);
  if (_direction === "requests") expect(options.cookies.get("test-loop")?.endsWith("39")).toBe(true);

  options.code = 'cookies.set("test-next", "next");';
  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.cookies.get("test-next")).toBe("next");
});
