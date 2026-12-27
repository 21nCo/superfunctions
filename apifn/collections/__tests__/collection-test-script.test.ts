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

it("bounds the terminal error before posting it to the host", async () => {
  const emitted = vi.spyOn(Worker.prototype, "emit");
  const options = scriptOptions('throw "x".repeat(80_000);');
  const { error } = await executeCollectionTestScript(options);

  expect(error?.message).toMatch(/^Test script failed: x+…$/);
  expect(error?.message.length).toBeLessThanOrEqual(16 * 1024);
  expect(emitted).toHaveBeenCalledWith("message", { kind: "test-result", error });
  expect(options.assertionResults).toEqual([{
    name: "script execution",
    passed: false,
    error: expect.stringMatching(/^\[text of \d+ characters left out\]$/),
  }]);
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
