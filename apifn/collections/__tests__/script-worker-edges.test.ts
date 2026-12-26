import { once } from "node:events";
import { BroadcastChannel, Worker } from "node:worker_threads";
import { executeCollectionPreRequestScript } from "../src/runner/collection-script.js";
import { createCookieJar } from "../src/runner/http-client.js";

const worker = vi.hoisted(() => ({ url: "" }));
vi.mock("../src/runner/script-worker-url.js", async (importOriginal) => {
  const { getScriptWorkerUrl } = await importOriginal<typeof import("../src/runner/script-worker-url.js")>();
  return { getScriptWorkerUrl: async () => worker.url || getScriptWorkerUrl() };
});

const CHANNEL = "apifn-script-worker-edges";
let channel: BroadcastChannel;

beforeEach(() => {
  worker.url = "";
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

it("keeps the result when the error from a late cookie call is left unhandled", async () => {
  const { req, env } = scriptContext();
  const cookies = createCookieJar();
  const set = vi.spyOn(cookies, "set");

  // The real worker runs unawaited work that is still calling the jar when the result is posted.
  const result = await executeCollectionPreRequestScript({
    code: `
      env.set("kept", "yes");
      req.headers["x-kept"] = "yes";
      (async () => {
        for (let call = 0; call < 1_000; call++) {
          await null;
          cookies.set("call", String(call), req.url);
        }
      })();
    `,
    req, env, cookies, timeoutMs: 4_000,
  });

  expect(result).toEqual({});
  expect(req.headers).toEqual({ "x-kept": "yes" });
  expect(env).toEqual({ kept: "yes" });
  // The loop stops at the first refused call, so a full count would mean no call was late.
  expect(set.mock.calls.length).toBeGreaterThan(0);
  expect(set.mock.calls.length).toBeLessThan(1_000);
});

describe("a cookie call from a timer after the real worker posted its result", () => {
  // The worker's port is closed by the time the timer runs, so only the worker itself can refuse the call.
  const timeoutMs = 20_000;

  async function runLateCall(lateCall: string) {
    const { req, env } = scriptContext();
    const cookies = createCookieJar();
    const set = vi.spyOn(cookies, "set");
    const started = performance.now();
    const result = await executeCollectionPreRequestScript({
      code: `
        env.set("kept", "yes");
        req.headers["x-kept"] = "yes";
        // Scripts get no timers of their own, so take the host's through a host function.
        const { setTimeout } = console.log.constructor("return globalThis")();
        setTimeout(() => { ${lateCall} }, 100);
      `,
      req, env, cookies, timeoutMs,
    });
    expect(performance.now() - started).toBeLessThan(timeoutMs / 2);
    expect(set).not.toHaveBeenCalled();
    return { result, req, env };
  }

  const setCookie = `cookies.set("late", "test-value", req.url);`;

  it.each([
    ["left unhandled", setCookie],
    // Any other outcome of the call throws a different error, which fails the script.
    ["caught by the script", `
      let refusal;
      try { ${setCookie} } catch (error) { refusal = error; }
      if (refusal?.message !== "The script has already finished" || refusal.code !== "ERR_APIFN_LATE_COOKIE_CALL") {
        throw new Error("unexpected outcome: " + refusal);
      }
    `],
  ])("is refused at once and keeps the result when the error is %s", async (_case, lateCall) => {
    const { result, req, env } = await runLateCall(lateCall);

    expect(result).toEqual({});
    expect(req.headers).toEqual({ "x-kept": "yes" });
    expect(env).toEqual({ kept: "yes" });
  });

  it("keeps the result when the host receives the error first", async () => {
    // Node sends worker errors and messages over separate ports, so either can come first.
    // Hold a result that beats the error until the error is handled; one that follows it needs no help.
    const { emit } = Worker.prototype;
    const order: string[] = [];
    let errorHandled = false;
    let heldMessage: unknown[] | undefined;
    vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
      const deliver = (name: string | symbol, ...values: unknown[]): boolean => {
        if (["error", "message", "exit"].includes(String(name))) order.push(String(name));
        return Reflect.apply(emit, this, [name, ...values]);
      };
      if (event === "message" && !errorHandled) {
        heldMessage = args;
        return true;
      }
      const handled = deliver(event, ...args);
      if (event === "error") {
        errorHandled = true;
        if (heldMessage) deliver("message", ...heldMessage);
      }
      return handled;
    });

    const { result, req, env } = await runLateCall(setCookie);

    expect(order).toEqual(["error", "message", "exit"]);
    expect(result).toEqual({});
    expect(req.headers).toEqual({ "x-kept": "yes" });
    expect(env).toEqual({ kept: "yes" });
  });

  it("still reports an unrelated failure from the timer", async () => {
    const { result, env } = await runLateCall(`try { ${setCookie} } finally { throw new Error("test cleanup failure"); }`);

    expect(result.error?.message).toBe("Pre-request script failed: test cleanup failure");
    expect(env).toEqual({});
  });
});

it("reports an unrelated failure that follows a refused late cookie call", async () => {
  const { req, env } = scriptContext();
  const cookies = createCookieJar();
  const set = vi.spyOn(cookies, "set");

  const result = await executeCollectionPreRequestScript({
    code: `
      env.set("kept", "yes");
      (async () => {
        try {
          for (let call = 0; call < 1_000; call++) {
            await null;
            cookies.set("call", String(call), req.url);
          }
        } finally {
          throw new Error("test cleanup failure");
        }
      })();
    `,
    req, env, cookies, timeoutMs: 4_000,
  });

  expect(result.error?.message).toBe("Pre-request script failed: test cleanup failure");
  expect(env).toEqual({});
  // Fewer calls than the full loop means one was refused before the cleanup failed.
  expect(set.mock.calls.length).toBeLessThan(1_000);
});

it("refuses a late cookie call that is handled after the deadline and keeps the result", async () => {
  worker.url = stubWorker(`
    channel.onmessage = () => {
      const late = setCookie("late");
      channel.postMessage(late);
      channel.close();
      // The real worker throws this when its wait ends before the host handles the call.
      throw new Error("Script deadline elapsed while calling the cookie jar");
    };
    postResult();
    // Answered with an error, which shows that the host has the result.
    setCookie("first");
    channel.postMessage("ready");
  `);
  const { req, env } = scriptContext();
  const cookies = createCookieJar();
  const set = vi.spyOn(cookies, "set");
  const timeoutMs = 60_000;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const ready = once(channel as unknown as EventTarget, "message");

  const run = executeCollectionPreRequestScript({ code: "", req, env, cookies, timeoutMs });
  await ready;
  now = timeoutMs;
  const reply = once(channel as unknown as EventTarget, "message");
  // The call settles as soon as the message is handled, so let the worker report its reply before it is stopped.
  const { terminate } = Worker.prototype;
  vi.spyOn(Worker.prototype, "terminate").mockImplementation(async function (this: Worker) {
    await reply;
    return terminate.call(this);
  });
  channel.postMessage("call the jar");

  expect(await run).toEqual({});
  expect(env).toEqual({ kept: "yes" });
  expect(set).not.toHaveBeenCalled();
  const [{ data }] = await reply;
  expect(data).toMatchObject({ woken: true, reply: { error: "The script has already finished" } });
});

it("still reports a worker failure after the result when no cookie call was refused", async () => {
  worker.url = stubWorker(`
    channel.close();
    postResult();
    throw new Error("test worker failure");
  `);
  const { req, env } = scriptContext();

  const result = await executeCollectionPreRequestScript({ code: "", req, env, timeoutMs: 4_000 });

  expect(result.error?.message).toBe("Pre-request script failed: test worker failure");
  expect(env).toEqual({});
});

it("reports the timeout when the first result is handled after the deadline but before the timer", async () => {
  worker.url = stubWorker(`
    channel.onmessage = () => {
      channel.close();
      postResult();
      // Stay alive, so the host has to act on the message rather than on this worker's exit.
      setTimeout(() => {}, 30_000);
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
