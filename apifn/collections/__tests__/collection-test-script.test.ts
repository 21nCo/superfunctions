import { Worker } from "node:worker_threads";
import { executeCollectionTestScript } from "../src/runner/collection-script.js";
import { createCookieJar } from "../src/runner/http-client.js";
import { MAX_TRANSPORT_BYTES } from "../src/runner/response-transport.js";
import type { ExecuteTestScriptOptions } from "../src/runner/script-sandbox.js";

function scriptOptions(code: string): ExecuteTestScriptOptions {
  const headers = { "x-sample": "original" };
  return {
    code,
    req: { method: "GET", url: "http://localhost/", headers },
    res: { status: 201, responseTime: 7, headers, body: { count: 3 } },
    env: { sample: "before" },
    assertionResults: [],
  };
}

afterEach(() => vi.restoreAllMocks());

it("streams a shared graph into the worker and returns assertions without replaying edits", async () => {
  const options = scriptOptions(`
    await test("response", () => {
      expect(res.status).to.equal(201);
      expect(res.responseTime).to.equal(7);
      expect(res.headers === req.headers).to.equal(true);
      expect(res.json().count).to.equal(3);
      expect(env.get("sample")).to.equal("before");
      expect(typeof cookies).to.equal("undefined");
      env.set("sample", "edited");
      req.headers["x-sample"] = "edited";
      res.body.count = 4;
    });
  `);
  options.cookies = createCookieJar();

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toEqual(Array(6).fill({ name: "response", passed: true }));
  expect(options.env.sample).toBe("before");
  expect(options.req.headers["x-sample"]).toBe("original");
  expect(options.res.body).toEqual({ count: 3 });
});

it("rejects over-budget input and can run the next script", async () => {
  const options = scriptOptions('expect(res.json().count).to.equal(3);');
  const normalBody = options.res.body;
  options.res.body = "x".repeat(MAX_TRANSPORT_BYTES + 1);
  const { error } = await executeCollectionTestScript(options);

  expect(error?.message).toMatch(/^Test script failed: Script input exceeds /);
  expect(options.assertionResults).toEqual([{ name: "script execution", passed: false, error: error?.message }]);
  options.res.body = normalBody;
  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults.at(-1)).toEqual({ name: "assertion 1", passed: true });
});

it("checks the UTF-8 size of the source and launches the checked string", async () => {
  const options = scriptOptions('await test("checked source", () => {});');
  const oversizedSource = `/*${"é".repeat(MAX_TRANSPORT_BYTES / 2)}*/`;
  const pending = executeCollectionTestScript(options);
  options.code = oversizedSource;

  await expect(pending).resolves.toEqual({});
  expect(options.assertionResults).toEqual([{ name: "checked source", passed: true }]);
  await expect(executeCollectionTestScript(options)).resolves.toMatchObject({
    error: { message: expect.stringMatching(/^Test script failed: Test script source exceeds /) },
  });
});

it("rejects source that would exceed the budget when cloned as two-byte text", async () => {
  const padding = "x".repeat(MAX_TRANSPORT_BYTES / 2);
  const options = scriptOptions(`/*${padding}Ā*/`);
  expect(Buffer.byteLength(options.code)).toBeLessThan(MAX_TRANSPORT_BYTES);

  await expect(executeCollectionTestScript(options)).resolves.toMatchObject({
    error: { message: expect.stringMatching(/^Test script failed: Test script source exceeds /) },
  });
});

it("preserves long Latin-1 source sliced from two-byte text", async () => {
  const padding = "x".repeat(MAX_TRANSPORT_BYTES / 2);
  const options = scriptOptions(`Ā/*${padding}*/ expect("é".charCodeAt(0)).to.equal(233);`.slice(1));

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toEqual([{ name: "assertion 1", passed: true }]);
});

it("abbreviates an oversized assertion diagnostic", async () => {
  const options = scriptOptions(`
    await test("body comparison", () => expect("x".repeat(65_537)).to.equal("small"));
  `);

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults).toEqual([{
    name: "body comparison",
    passed: false,
    expected: "small",
    actual: "[text of 65537 characters left out]",
    error: expect.stringMatching(/^\[text of \d+ characters left out\]$/),
  }]);
});

it("shortens a report with more assertions than one call can take as arguments", async () => {
  // A worker thread accepts about 500,000 arguments in one call.
  const recorded = 600_000;
  const options = scriptOptions(`
    const assertion = expect(1).to;
    for (let index = 0; index < ${recorded}; index += 1) assertion.equal(1);
  `);
  options.timeoutMs = 25_000;

  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults[0]).toEqual({ name: "assertion 1", passed: true });
  expect(options.assertionResults.length).toBeLessThan(recorded);
  expect(options.assertionResults.at(-1)).toEqual({
    name: "assertion results",
    passed: false,
    error: "Assertion results exceeded the transport limit and were shortened",
  });
}, 30_000);

it.each([
  [20_000, /^Test script failed: x+…$/],
  [80_000, /^\[text of \d+ characters left out\]$/],
])("bounds a %i-character terminal error before posting it to the host", async (length, expected) => {
  const emitted = vi.spyOn(Worker.prototype, "emit");
  const options = scriptOptions(`throw "x".repeat(${length});`);
  const { error } = await executeCollectionTestScript(options);

  expect(error?.message).toMatch(expected);
  expect(error?.message.length).toBeLessThanOrEqual(16 * 1024);
  expect(emitted).toHaveBeenCalledWith("message", { kind: "test-result", error });
  expect(options.assertionResults).toEqual([{
    name: "script execution",
    passed: false,
    error: expect.stringMatching(expected),
  }]);
});

it("sends a detached rejection as a bounded protocol error and discards staged assertions", async () => {
  const emitted = vi.spyOn(Worker.prototype, "emit");
  const options = scriptOptions(`
    expect(1).to.equal(1);
    void Promise.reject(new Error("x".repeat(80_000)));
  `);
  const summary = "[text of 80000 characters left out]";
  const message = `Test script failed: ${summary}`;

  await expect(executeCollectionTestScript(options)).resolves.toEqual({ error: { message } });
  expect(emitted).toHaveBeenCalledWith("message", { kind: "error", error: summary });
  expect(emitted).not.toHaveBeenCalledWith("error", expect.anything());
  expect(options.assertionResults).toEqual([{ name: "script execution", passed: false, error: message }]);
});

it.each([
  ["reports a detached failure", 'void Promise.reject(new Error("detached failure"));', "error"],
  ["exits cleanly", "", "exit"],
])("discards staged assertions when the worker %s after the deadline", async (_scenario, tail, lateEvent) => {
  const timeoutMs = 60_000;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { emit } = Worker.prototype;
  let resultArrivedInTime = false;
  vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event, ...args) {
    if (event === "message" && args[0]?.kind === "test-result") resultArrivedInTime = now < timeoutMs;
    if ((event === "message" && args[0]?.kind === lateEvent) || event === lateEvent) now = timeoutMs;
    return Reflect.apply(emit, this, [event, ...args]);
  });
  const options = { ...scriptOptions(`expect(1).to.equal(1); ${tail}`), timeoutMs };
  const message = `Test script failed: Script execution timed out after ${timeoutMs}ms`;

  await expect(executeCollectionTestScript(options)).resolves.toEqual({ error: { message } });
  expect(resultArrivedInTime).toBe(true);
  expect(options.assertionResults).toEqual([{ name: "script execution", passed: false, error: message }]);
});

it.each(["error", "messageerror"])("reports a timeout when the worker's native %s event arrives after the deadline", async (lateEvent) => {
  const timeoutMs = 60_000;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { emit } = Worker.prototype;
  vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event, ...args) {
    if (event === "online") {
      now = timeoutMs;
      Reflect.apply(emit, this, [lateEvent, new Error("late worker failure")]);
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });
  const options = { ...scriptOptions("await null;"), timeoutMs };

  await expect(executeCollectionTestScript(options)).resolves.toEqual({
    error: { message: `Test script failed: Script execution timed out after ${timeoutMs}ms` },
  });
});

it("rejects a timeout longer than a timer can wait and accepts the longest one", async () => {
  const longestDelay = 2_147_483_647;
  const options = scriptOptions("await null; expect(1).to.equal(1);");
  options.timeoutMs = longestDelay + 1;

  await expect(executeCollectionTestScript(options)).resolves.toEqual({
    error: { message: `Test script failed: Test script timeout exceeds ${longestDelay}ms` },
  });
  options.timeoutMs = longestDelay;
  await expect(executeCollectionTestScript(options)).resolves.toEqual({});
  expect(options.assertionResults.at(-1)).toEqual({ name: "assertion 1", passed: true });
});

it("terminates a script that keeps running after it yields", async () => {
  const terminate = vi.spyOn(Worker.prototype, "terminate");
  const options = scriptOptions("await null; while (true) {}");
  options.timeoutMs = 500;

  await expect(executeCollectionTestScript(options)).resolves.toEqual({
    error: { message: "Test script failed: Script execution timed out after 500ms" },
  });
  expect(terminate).toHaveBeenCalledTimes(1);
  expect(terminate.mock.contexts[0]).toHaveProperty("threadId", -1);
});

it("loads collections and runs pre-request scripts without the host WebAssembly global", async () => {
  vi.resetModules();
  vi.stubGlobal("WebAssembly", undefined);
  try {
    await import("../src/index.js");
    const { executeCollectionPreRequestScript } = await import("../src/runner/collection-script.js");
    const { req, env } = scriptOptions("");
    await expect(executeCollectionPreRequestScript({ code: 'env.set("sample", "edited");', req, env })).resolves.toEqual({});
    expect(env.sample).toBe("edited");
  } finally {
    vi.unstubAllGlobals();
  }
});
