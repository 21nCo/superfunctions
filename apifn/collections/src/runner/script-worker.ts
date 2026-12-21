import { parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";
import { serialize } from "node:v8";
import type { AssertionResult, CookieJar } from "../types.js";
import { assertionFrames, boundedDiagnostic, requireCookieFrame } from "./assertion-transport.js";
import {
  applyTransportOps,
  chunkOps,
  createMeter,
  resolveTransportValue,
  snapshotGraph,
  type ResponseFeedMessage,
  type TransportOp,
  type TransportValue,
} from "./response-transport.js";
import { executePreRequestScript, executeTestScriptInline, type ScriptRequestContext } from "./script-vm.js";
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

function createCookieProxy(signal: Int32Array, deadline: number, bounded: boolean): CookieJar {
  const traffic = createMeter("Cookie requests");
  function call<K extends keyof CookieJar>(method: K, ...args: Parameters<CookieJar[K]>): ReturnType<CookieJar[K]> {
    const message = { kind: "cookie", method, args: args.map(encodeScriptArgument) } satisfies ScriptWorkerMessage;
    if (bounded) requireCookieFrame(message, traffic);
    Atomics.store(signal, 0, 0);
    port.postMessage(message);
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

/** Rebuilds the request and response the host streams in. Cookie replies only arrive while the script waits, so they never reach this listener. */
function receiveGraph(): Promise<{ objects: object[]; roots: unknown[] }> {
  return new Promise((resolve) => {
    const objects: object[] = [];
    const texts: string[][] = [];
    port.on("message", (message: ResponseFeedMessage) => {
      if (message.kind === "ops") applyTransportOps(objects, message.ops, texts);
      else if (message.kind === "end") {
        const at = (value: TransportValue) => resolveTransportValue(objects, value, texts);
        resolve({ objects, roots: message.roots.map(at) });
      }
    });
  });
}

/**
 * Track explicit deletion of original entries so replay can reproduce a
 * reinsertion whose final position otherwise looks unchanged in the worker.
 * Only collection objects transferred from the caller participate.
 */
async function trackCollectionRemovals<T>(
  objects: object[], removed: WeakMap<object, { keys: Set<unknown>; cleared: boolean }>, runScript: () => Promise<T>,
): Promise<T> {
  const tracked = new WeakMap<object, Set<unknown>>();
  const removed = new WeakMap<object, { keys: Set<unknown>; cleared: boolean }>();
  const mapDelete = Map.prototype.delete;
  const setDelete = Set.prototype.delete;
  const mapClear = Map.prototype.clear;
  const setClear = Set.prototype.clear;
  for (const object of objects) {
    if (object instanceof Map) tracked.set(object, new Set(Map.prototype.keys.call(object)));
    else if (object instanceof Set) tracked.set(object, new Set(Set.prototype.values.call(object)));
  }
  const state = (object: object) => {
    const data = removed.get(object) ?? { keys: new Set<unknown>(), cleared: false };
    removed.set(object, data);
    return data;
  };
  const noteDeletion = (object: object, key: unknown) => {
    if (tracked.get(object)?.has(key)) state(object).keys.add(key);
  };
  const noteClear = (object: object) => {
    if (tracked.has(object)) state(object).cleared = true;
  };

  Map.prototype.delete = function (this: Map<unknown, unknown>, key: unknown) {
    const deleted = mapDelete.call(this, key);
    if (deleted) noteDeletion(this, key);
    return deleted;
  };
  Set.prototype.delete = function (this: Set<unknown>, key: unknown) {
    const deleted = setDelete.call(this, key);
    if (deleted) noteDeletion(this, key);
    return deleted;
  };
  Map.prototype.clear = function (this: Map<unknown, unknown>) {
    mapClear.call(this);
    noteClear(this);
  };
  Set.prototype.clear = function (this: Set<unknown>) {
    setClear.call(this);
    noteClear(this);
  };
  try {
    return await runScript();
  } finally {
    Map.prototype.delete = mapDelete;
    Set.prototype.delete = setDelete;
    Map.prototype.clear = mapClear;
    Set.prototype.clear = setClear;
  }
}

async function run(): Promise<void> {
  const input = workerData as ScriptWorkerInput;
  const { code, cookieSignal, deadline, timeoutMs, tests } = input;
  const cookies = cookieSignal && createCookieProxy(cookieSignal, deadline, !!tests);
  if (!tests) {
    const req = decodeScriptRequest({ req: input.req!, urlIsObject: input.urlIsObject! });
    const env = input.env!;
    const originalHeaders = req.headers;
    const { error } = await executePreRequestScript({ code, req, env, cookies, timeoutMs });
    port.postMessage({ kind: "result", ...encodeScriptRequest(req), env, originalHeaders, error } satisfies ScriptWorkerMessage);
    return;
  }
  const { objects, roots } = await receiveGraph();
  const env = roots[3] as Record<string, string>;
  const removed = new WeakMap<object, { keys: Set<unknown>; cleared: boolean }>();
  const collectEnvEdits = snapshotGraph(objects, env);
  const collectEdits = snapshotGraph(objects, undefined, removed);
  const results: AssertionResult[] = [];
  const req = roots[2] as ScriptRequestContext;
  const res = { ...tests, headers: roots[0] as Record<string, string>, body: roots[1] };
  const { error } = await trackCollectionRemovals(objects, removed, () =>
    executeTestScriptInline({ code, req, env, cookies, timeoutMs, res, assertionResults: results }),
  );
  // Edits that cannot be carried back are reported as a failed assertion; the rest of the result still returns.
  const editFrames: Array<Extract<ScriptWorkerMessage, { kind: "edits" }>> = [];
  const meter = createMeter("Replay traffic");
  const stage = (edits: TransportOp[], target?: "env") => {
    const frames = [];
    let bytes = 0;
    for (const ops of chunkOps(edits)) {
      const frame = { kind: "edits", ops, target } as const;
      bytes += serialize(frame).byteLength;
      meter.reserve(bytes);
      frames.push(frame);
    }
    meter.spend(bytes);
    for (const frame of frames) editFrames.push(frame);
  };
  let skipped = 0;
  try {
    const collected = collectEdits();
    stage(collected.edits);
    skipped += collected.skipped;
  } catch (editError) {
    results.push({ name: "script response edits", passed: false, error: `Response edits were discarded: ${scriptErrorMessage(editError)}` });
    try {
      const collected = collectEnvEdits();
      stage(collected.edits, "env");
      skipped += collected.skipped;
    } catch (envError) {
      results.push({ name: "script environment edits", passed: false, error: `Environment edits were discarded: ${scriptErrorMessage(envError)}` });
    }
  }
  if (skipped) {
    results.push({
      name: "script response edits",
      passed: false,
      error: `${skipped} edit(s) were not applied because the assigned value cannot be carried back`,
    });
  }
  for (const frame of editFrames) port.postMessage(frame);
  for (const assertions of assertionFrames(results)) {
    port.postMessage({ kind: "assertions", assertions } satisfies ScriptWorkerMessage);
  }
  port.postMessage({
    kind: "result",
    error: error ? { message: boundedDiagnostic(error.message) } : undefined,
  } satisfies ScriptWorkerMessage);
}

void run()
  .catch((error) => {
    port.postMessage({ kind: "error", error: boundedDiagnostic(scriptErrorMessage(error)) } satisfies ScriptWorkerMessage);
  })
  .finally(() => port.close());
