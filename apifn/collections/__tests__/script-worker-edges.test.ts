import { once } from "node:events";
import { BroadcastChannel } from "node:worker_threads";
import { executeCollectionPreRequestScript } from "../src/runner/collection-script.js";
import { createCookieJar } from "../src/runner/http-client.js";

const worker = vi.hoisted(() => ({ url: "" }));
vi.mock("../src/runner/script-worker-url.js", () => ({ getScriptWorkerUrl: async () => worker.url }));

const CHANNEL = "apifn-script-worker-edges";
let channel: BroadcastChannel;

beforeEach(() => {
  channel = new BroadcastChannel(CHANNEL);
});

afterEach(() => {
  channel.close();
  vi.restoreAllMocks();
});

// Stands in for the script worker, so each test controls the order and timing of its messages.
function stubWorker(body: string): string {
  return `data:text/javascript,${encodeURIComponent(`
    import { BroadcastChannel, parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";
    const channel = new BroadcastChannel(${JSON.stringify(CHANNEL)});
    function setCookie(name) {
      const signal = workerData.cookieSignal;
      Atomics.store(signal, 0, 0);
      const args = [name, "test-value", workerData.req.url].map((value) => ({ kind: "value", value }));
      parentPort.postMessage({ kind: "cookie", method: "set", args });
      const woken = Atomics.wait(signal, 0, 0, 3_000) !== "timed-out";
      return { woken, reply: receiveMessageOnPort(parentPort)?.message };
    }
    function postResult() {
      const headers = { ...workerData.req.headers, "x-kept": "yes" };
      parentPort.postMessage({
        kind: "result",
        req: { ...workerData.req, headers, body: "kept" },
        urlIsObject: workerData.urlIsObject,
        env: { ...workerData.env, kept: "yes" },
        originalHeaders: headers,
      });
    }
    ${body}
  `)}`;
}

function scriptContext() {
  return {
    req: { method: "GET", url: "http://localhost/", headers: {} as Record<string, string>, body: undefined as unknown },
    env: {} as Record<string, string>,
  };
}

it("answers a cookie call made after the result with an error and leaves the jar alone", async () => {
  worker.url = stubWorker(`
    const before = setCookie("before");
    postResult();
    const after = setCookie("after");
    channel.postMessage({ before, after });
    channel.close();
  `);
  const { req, env } = scriptContext();
  const cookies = createCookieJar();
  const set = vi.spyOn(cookies, "set");
  const calls = once(channel as unknown as EventTarget, "message");

  const result = await executeCollectionPreRequestScript({ code: "", req, env, cookies, timeoutMs: 4_000 });

  expect(result).toEqual({});
  expect(req).toMatchObject({ headers: { "x-kept": "yes" }, body: "kept" });
  expect(env).toEqual({ kept: "yes" });
  expect(set).toHaveBeenCalledExactlyOnceWith("before", "test-value", req.url);
  const [{ data }] = await calls;
  expect(data.before).toMatchObject({ woken: true, reply: expect.not.objectContaining({ error: expect.anything() }) });
  expect(data.after).toMatchObject({ woken: true, reply: { error: "The script has already finished" } });
});

it("reports the timeout when the first result is handled after the deadline but before the timer", async () => {
  worker.url = stubWorker(`
    channel.onmessage = () => {
      channel.close();
      postResult();
    };
    channel.postMessage("ready");
  `);
  const { req, env } = scriptContext();
  // The host timer needs a real minute, so only the late message can end this call.
  const timeoutMs = 60_000;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const ready = once(channel as unknown as EventTarget, "message");

  const run = executeCollectionPreRequestScript({ code: "", req, env, timeoutMs });
  await ready;
  now = timeoutMs;
  channel.postMessage("send the result");
  const result = await run;

  expect(result.error?.message).toBe(`Pre-request script failed: Script execution timed out after ${timeoutMs}ms`);
  expect(req).toEqual(scriptContext().req);
  expect(env).toEqual({});
});
