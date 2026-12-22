import { parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";
import type { CookieJar } from "../types.js";
import { executePreRequestScript } from "./script-sandbox.js";
import {
  decodeScriptRequest,
  encodeScriptArgument,
  encodeScriptRequest,
  scriptErrorMessage,
  type CookieReply,
  type ScriptWorkerInput,
  type ScriptWorkerMessage,
} from "./script-worker-protocol.js";

if (!parentPort) throw new Error("Collection script workers require a parent port");
const port = parentPort;
port.ref(); // Keep pending scripts alive until the parent reaches the deadline.

function createCookieProxy(signal: Int32Array, deadline: number): CookieJar {
  function call<K extends keyof CookieJar>(method: K, ...args: Parameters<CookieJar[K]>): ReturnType<CookieJar[K]> {
    Atomics.store(signal, 0, 0);
    port.postMessage({ kind: "cookie", method, args: args.map(encodeScriptArgument) } satisfies ScriptWorkerMessage);
    if (Atomics.wait(signal, 0, 0, Math.max(0, deadline - performance.now())) === "timed-out") {
      throw new Error("Script deadline elapsed while calling the cookie jar");
    }
    const reply = receiveMessageOnPort(port)?.message as CookieReply | undefined;
    if (!reply) throw new Error("Missing reply from the collection cookie jar");
    if ("error" in reply) {
      const error = reply.name === "TypeError" ? new TypeError(reply.error) : new Error(reply.error);
      if (reply.name) error.name = reply.name;
      if (reply.code) Object.assign(error, { code: reply.code });
      throw error;
    }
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
  const input = workerData as ScriptWorkerInput;
  const { code, env, cookieSignal, deadline, timeoutMs } = input;
  const req = decodeScriptRequest(input);
  const originalHeaders = req.headers;
  const cookies = cookieSignal && createCookieProxy(cookieSignal, deadline);
  const { error } = await executePreRequestScript({ code, req, env, cookies, timeoutMs });
  port.postMessage({ kind: "result", ...encodeScriptRequest(req), env, originalHeaders, error } satisfies ScriptWorkerMessage);
}

void run()
  .catch((error) => {
    port.postMessage({ kind: "error", error: scriptErrorMessage(error) } satisfies ScriptWorkerMessage);
  })
  .finally(() => port.close());
