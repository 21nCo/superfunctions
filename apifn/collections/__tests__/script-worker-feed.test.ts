import { once } from "node:events";
import * as workerThreads from "node:worker_threads";
import type { MockInstance } from "vitest";
import { runScriptWorker } from "../src/runner/collection-script.js";

const { Worker } = workerThreads;

// Stands in for a worker that reads its script input from messages. It reports what arrived as the environment.
const entry = new URL(`data:text/javascript,${encodeURIComponent(`
  import { parentPort, workerData } from "node:worker_threads";
  const { req, urlIsObject } = workerData;
  const received = [];
  parentPort.on("message", (message) => {
    received.push(message);
    if (message !== "end") return;
    parentPort.postMessage({ kind: "result", req, urlIsObject, env: { received: received.join() }, originalHeaders: {} });
    if (workerData.code !== "stay alive") parentPort.close();
  });
`)}`);

type Feed = NonNullable<Parameters<typeof runScriptWorker>[4]>;

function run(feed: Feed, timeoutMs: number, code = "") {
  const req = { method: "GET", url: "http://localhost/", headers: {} };
  const input = { code, req, urlIsObject: false, env: {}, timeoutMs, deadline: performance.now() + timeoutMs };
  return runScriptWorker(workerThreads, entry, input, undefined, feed);
}

const pause = (ms: number) => new Promise((next) => { setTimeout(next, ms); });

let terminate: MockInstance<InstanceType<typeof Worker>["terminate"]>;

beforeEach(() => {
  terminate = vi.spyOn(Worker.prototype, "terminate");
});

afterEach(() => {
  // Every call has stopped its worker by the time it settles; a stopped worker reports the thread ID -1.
  const threadIds = terminate.mock.contexts.map((worker) => (worker as InstanceType<typeof Worker>).threadId);
  vi.restoreAllMocks();
  expect(threadIds).toEqual([-1]);
});

it("delivers streamed input in order", async () => {
  const chunks = Array.from({ length: 50 }, (_, index) => `chunk-${index}`);

  const result = await run(async (send, turn) => {
    for (const chunk of chunks) {
      send(chunk);
      await turn();
    }
    send("end");
  }, 10_000);

  expect(result.env).toEqual({ received: [...chunks, "end"].join() });
});

it("stops the feed at the deadline, reports the timeout and terminates the worker", async () => {
  let sent = 0;
  let stopped: unknown;

  const call = run(async (send, turn) => {
    try {
      for (;;) {
        send("more");
        sent += 1;
        await turn();
      }
    } catch (error) {
      stopped = error;
      throw error;
    }
  }, 300);

  await expect(call).rejects.toThrow("Script execution timed out after 300ms");
  await vi.waitFor(() => expect(stopped).toBeInstanceOf(Error));
  const sentAtStop = sent;
  await pause(50);
  expect(sentAtStop).toBeGreaterThan(0);
  expect(sent).toBe(sentAtStop);
});

it("reports the timeout from the feed when the deadline timer has not fired yet", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let resumed = false;

  // The timer needs a real minute, so only the feed's own check can end this call.
  const call = run(async (_send, turn) => {
    now = 60_000;
    await turn();
    resumed = true;
  }, 60_000);

  await expect(call).rejects.toThrow("Script execution timed out after 60000ms");
  expect(resumed).toBe(false);
});

it.each([
  ["sends a message", true],
  ["throws a preparation error", false],
])("times out when input preparation crosses the deadline and the feed %s", async (_case, sends) => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const postMessage = vi.spyOn(Worker.prototype, "postMessage");

  const call = run(async (send, turn) => {
    send("on time");
    await turn();
    now = 60_000;
    if (sends) send("late");
    throw new RangeError("test input failure");
  }, 60_000);

  const outcome = await call.catch((error: unknown) => error);
  expect(postMessage.mock.calls).toEqual([["on time"]]);
  expect(outcome).toEqual(new Error("Script execution timed out after 60000ms"));
});

it("keeps a result received in time when the feed reaches the deadline", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { emit } = Worker.prototype;
  const results = new EventTarget();
  vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: InstanceType<typeof Worker>, ...args) {
    const handled = Reflect.apply(emit, this, args);
    if (args[0] as unknown === "message") results.dispatchEvent(new Event("handled"));
    return handled;
  });

  const result = await run(async (send, turn) => {
    const handled = once(results, "handled");
    send("end");
    await handled;
    now = 60_000;
    await turn();
  }, 60_000, "stay alive");

  expect(result.env).toEqual({ received: "end" });
});

it.each([
  ["before the first message", 0],
  ["after some messages", 3],
])("ends the call with the error when preparing input fails %s", async (_case, messages) => {
  const failure = new RangeError("test input failure");

  const call = run(async (send, turn) => {
    for (let index = 0; index < messages; index++) {
      send(`chunk-${index}`);
      await turn();
    }
    throw failure;
  }, 60_000);

  await expect(call).rejects.toBe(failure);
});

it("refuses queued input after a synchronous preparation failure", async () => {
  const failure = new RangeError("test input failure");
  const postMessage = vi.spyOn(Worker.prototype, "postMessage");
  let queuedSend: Promise<unknown> | undefined;

  const call = run((send) => {
    queuedSend = Promise.resolve().then(() => send("queued input")).catch((error: unknown) => error);
    throw failure;
  }, 60_000);

  await expect(call).rejects.toBe(failure);
  expect(await queuedSend).toEqual(new Error("Script worker stopped"));
  expect(postMessage).not.toHaveBeenCalled();
});
