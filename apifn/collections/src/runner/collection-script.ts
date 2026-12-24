import type { CookieJar } from "../types.js";
import { executePreRequestScript, SCRIPT_TIMEOUT_MS } from "./script-sandbox.js";
import type { ExecutePreRequestScriptOptions, ScriptExecutionError } from "./script-sandbox.js";
import {
  decodeScriptArgument,
  decodeScriptRequest,
  encodeScriptRequest,
  scriptErrorMessage,
  type CookieReply,
  type ScriptWorkerInput,
  type ScriptWorkerMessage,
  type ScriptWorkerResult,
} from "./script-worker-protocol.js";
import { getScriptWorkerUrl } from "./script-worker-url.js";

const COOKIE_MUTATORS = new Set<keyof CookieJar>(["set", "delete", "clear", "storeFromResponse"]);
const COOKIE_METHODS = new Set<keyof CookieJar>([...COOKIE_MUTATORS, "get", "getCookieHeader", "toJSON"]);
const LATE_COOKIE_CALL = "ERR_APIFN_LATE_COOKIE_CALL";

function applyPropertyChanges(target: object, before: object, after: object): void {
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) Reflect.deleteProperty(target, key);
  }
  for (const [key, value] of Object.entries(after)) {
    if (!Object.hasOwn(before, key) || !Object.is(Reflect.get(before, key), value)) {
      if (Object.hasOwn(target, key)) Object.assign(target, { [key]: value });
      else Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
}

export async function executeCollectionPreRequestScript(
  { code, req, env, cookies, timeoutMs = SCRIPT_TIMEOUT_MS }: ExecutePreRequestScriptOptions,
): Promise<{ error?: ScriptExecutionError }> {
  try {
    const workerThreads = await import("node:worker_threads").catch(() => undefined);
    if (typeof workerThreads?.Worker !== "function") {
      return executePreRequestScript({ code, req, env, cookies, timeoutMs });
    }

    const entry = new URL(await getScriptWorkerUrl());
    const deadline = performance.now() + timeoutMs;
    const requestHeaders = req.headers;
    const before = { req: { ...req }, env: { ...env }, requestHeaders: { ...requestHeaders } };
    const signal = cookies && new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const workerData: ScriptWorkerInput = {
      code, ...encodeScriptRequest(req), env, timeoutMs, deadline, cookieSignal: signal,
    };
    const worker = new workerThreads.Worker(entry, {
      workerData,
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    let timer: NodeJS.Timeout | undefined;
    let result: ScriptWorkerResult;
    try {
      result = await new Promise<ScriptWorkerResult>((resolve, reject) => {
        let completed: ScriptWorkerResult | undefined;
        let endedByRefusal = false;
        const timeOut = () => reject(new Error(`Script execution timed out after ${timeoutMs}ms`));
        // A result received in time is kept even while the worker is still flushing output.
        const reachDeadline = () => (completed ? resolve(completed) : timeOut());
        timer = setTimeout(reachDeadline, Math.max(0, deadline - performance.now()));
        const wakeWorker = (cookieSignal: Int32Array) => {
          Atomics.store(cookieSignal, 0, 1);
          Atomics.notify(cookieSignal, 0);
        };
        worker.on("message", (message: ScriptWorkerMessage) => {
          if (completed && message.kind === "cookie" && signal) {
            // The script's unawaited work must not change the jar once its result is kept.
            worker.postMessage({ error: "The script has already finished", code: LATE_COOKIE_CALL } satisfies CookieReply);
            wakeWorker(signal);
            // Settle before the worker can report that its own wait for this reply timed out.
            if (performance.now() >= deadline) reachDeadline();
          } else if (performance.now() >= deadline) {
            reachDeadline();
          } else if (message.kind === "result") {
            completed = message;
          } else if (message.kind === "error") {
            reject(new Error(message.error));
          } else if (message.kind === "cookie" && cookies && signal) {
            try {
              try {
                if (!COOKIE_METHODS.has(message.method)) throw new TypeError("Unsupported collection cookie method");
                const value = Reflect.apply(cookies[message.method], cookies, message.args.map(decodeScriptArgument));
                const reply: CookieReply = value === cookies
                  ? { returnsJar: true }
                  : { value: COOKIE_MUTATORS.has(message.method) ? undefined : value };
                worker.postMessage(reply);
              } catch (error) {
                worker.postMessage({
                  error: scriptErrorMessage(error),
                  name: error instanceof Error ? error.name : undefined,
                  code: error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined,
                } satisfies CookieReply);
              }
            } catch (error) {
              reject(new Error(scriptErrorMessage(error)));
            } finally {
              wakeWorker(signal);
            }
          }
        });
        worker.once("messageerror", reject);
        worker.once("error", (error: NodeJS.ErrnoException) => {
          // Unawaited work can leave the refusal unhandled, which ends the worker. Any other error is a script failure.
          if (completed && error?.code === LATE_COOKIE_CALL) endedByRefusal = true;
          else reject(error);
        });
        worker.once("exit", (exitCode) => {
          // A natural exit lets Node deliver the worker's standard output.
          if (completed && (exitCode === 0 || endedByRefusal)) resolve(completed);
          else if (performance.now() >= deadline) timeOut();
          else reject(new Error(`Script worker exited without a result (code ${exitCode})`));
        });
      });
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }

    applyPropertyChanges(env, before.env, result.env);
    applyPropertyChanges(requestHeaders, before.requestHeaders, result.originalHeaders);
    const request = decodeScriptRequest(result);
    if (request.headers === result.originalHeaders) request.headers = requestHeaders;
    applyPropertyChanges(req, before.req, request);
    return result.error ? { error: result.error } : {};
  } catch (error) {
    return { error: { message: `Pre-request script failed: ${scriptErrorMessage(error)}` } };
  }
}
