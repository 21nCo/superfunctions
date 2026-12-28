import { types } from "node:util";
import { parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";
import type { AssertionResult, CookieJar } from "../types.js";
import { executePreRequestScript, executeTestScript, type ScriptRequestContext, type ScriptResponseContext } from "./script-sandbox.js";
import {
  LATE_COOKIE_CALL,
  boundedTestError,
  decodeScriptRequest,
  encodeScriptArgument,
  encodeScriptRequest,
  scriptErrorMessage,
  type CookieReply,
  type ScriptWorkerInput,
  type ScriptWorkerMessage,
  type TestWorkerFeedMessage,
  type TestWorkerInput,
} from "./script-worker-protocol.js";

if (!parentPort) throw new Error("Collection script workers require a parent port");
const port = parentPort;
port.ref(); // Keep pending scripts alive until the parent reaches the deadline.

let finished = false;
function finish(message: ScriptWorkerMessage): void {
  port.postMessage(message);
  finished = true;
}

function cookieError(reply: Extract<CookieReply, { error: string }>): Error {
  const error = reply.name === "TypeError" ? new TypeError(reply.error) : new Error(reply.error);
  if (reply.name) error.name = reply.name;
  if (reply.code) Object.assign(error, { code: reply.code });
  return error;
}

function createCookieProxy(signal: Int32Array, deadline: number): CookieJar {
  function call<K extends keyof CookieJar>(method: K, ...args: Parameters<CookieJar[K]>): ReturnType<CookieJar[K]> {
    // The port closes after the result, so the host could not answer and the wait would last until the deadline.
    if (finished) throw cookieError(LATE_COOKIE_CALL);
    Atomics.store(signal, 0, 0);
    port.postMessage({ kind: "cookie", method, args: args.map(encodeScriptArgument) } satisfies ScriptWorkerMessage);
    if (Atomics.wait(signal, 0, 0, Math.max(0, deadline - performance.now())) === "timed-out") {
      throw new Error("Script deadline elapsed while calling the cookie jar");
    }
    const reply = receiveMessageOnPort(port)?.message as CookieReply | undefined;
    if (!reply) throw new Error("Missing reply from the collection cookie jar");
    if ("error" in reply) throw cookieError(reply);
    return ("returnsJar" in reply ? proxy : reply.value) as ReturnType<CookieJar[K]>;
  }

  const proxy: CookieJar = {
    get: (...args) => call("get", ...args),
    set: (...args) => call("set", ...args),
    delete: (...args) => call("delete", ...args),
    clear: () => call("clear"),
    getCookieHeader: (...args) => call("getCookieHeader", ...args),
    storeFromResponse: (...args) => call("storeFromResponse", ...args),
    toJSON: () => call("toJSON"),
  };
  return proxy;
}

async function run(): Promise<void> {
  if (input.tests) return runTests(input);
  const { code, env, cookieSignal, deadline, timeoutMs } = input;
  const req = decodeScriptRequest(input);
  const originalHeaders = req.headers;
  const cookies = cookieSignal && createCookieProxy(cookieSignal, deadline);
  const { error } = await executePreRequestScript({ code, req, env, cookies, timeoutMs });
  finish({ kind: "result", ...encodeScriptRequest(req), env, originalHeaders, error });
}

async function receiveGraph(): Promise<unknown[]> {
  const { applyTransportOps, resolveTransportValue } = await import("./response-transport.js");
  const objects: object[] = [];
  const texts: string[][] = [];
  return new Promise((resolve, reject) => {
    function receive(message: TestWorkerFeedMessage) {
      try {
        if (message.kind === "ops") {
          applyTransportOps(objects, message.ops, texts);
          return;
        }
        if (message.kind !== "end" || message.roots.length !== 4) throw new TypeError("Invalid test script input");
        port.off("message", receive);
        resolve(message.roots.map((root) => resolveTransportValue(objects, root, texts)));
      } catch (error) {
        port.off("message", receive);
        reject(error);
      }
    }
    port.on("message", receive);
  });
}

async function runTests({ code, timeoutMs, tests }: TestWorkerInput): Promise<void> {
  const { assertionFrames } = await import("./assertion-transport.js");
  const [headers, body, req, env] = await receiveGraph();
  const assertionResults: AssertionResult[] = [];
  const res: ScriptResponseContext = { ...tests, headers: headers as ScriptResponseContext["headers"], body };
  const { error } = await executeTestScript({
    code, timeoutMs, res, req: req as ScriptRequestContext, env: env as Record<string, string>, assertionResults,
  });
  if (testFailed) return;
  for (const assertions of assertionFrames(assertionResults)) {
    port.postMessage({ kind: "assertions", assertions } satisfies ScriptWorkerMessage);
  }
  finish({ kind: "test-result", error: error && { message: boundedTestError(error.message) } });
}

const input = workerData as ScriptWorkerInput;
let testFailed = false;
function failTestWorker(error: unknown): void {
  if (testFailed) return;
  testFailed = true;
  const message: unknown = types.isNativeError(error) ? Object.getOwnPropertyDescriptor(error, "message")?.value : error;
  finish({ kind: "error", error: boundedTestError(typeof message === "string" ? message : "Test script worker failed") });
  port.close();
}

if (input.tests) {
  // Send script failures on the bounded protocol instead of Node's native error channel.
  process.on("unhandledRejection", failTestWorker);
  process.on("uncaughtException", failTestWorker);
}
void run()
  .catch((error) => {
    if (input.tests) failTestWorker(error);
    else finish({ kind: "error", error: scriptErrorMessage(error) });
  })
  .finally(() => {
    // Keep the test port available for detached failures until exit without keeping the worker alive.
    if (input.tests) port.unref();
    else port.close();
  });
