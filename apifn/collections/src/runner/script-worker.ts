import { types } from "node:util";
import { serialize } from "node:v8";
import { parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";
import type { AssertionResult, CookieJar } from "../types.js";
import {
  executePreRequestScript, executeTestScriptInline,
  type CollectionPrototype, type CollectionRealm, type ConfigureCollections, type ScriptRequestContext, type ScriptResponseContext,
} from "./script-sandbox.js";
import {
  COOKIE_REPLIES_EXHAUSTED,
  LATE_COOKIE_CALL,
  boundedTestError,
  decodeScriptRequest,
  encodeScriptArgument,
  encodeScriptRequest,
  scriptErrorMessage,
  type CookieReply,
  type ScriptCookieCall,
  type ScriptWorkerInput,
  type ScriptWorkerMessage,
  type TestEditFrame,
  type TestWorkerFeedMessage,
  type TestWorkerInput,
} from "./script-worker-protocol.js";
import type { CollectedEdits, CollectionRemovals } from "./response-transport.js";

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

interface CookieFrames {
  encode(call: ScriptCookieCall): Uint8Array;
  decode(payload: Uint8Array): CookieReply;
}

function createCookieProxy(signal: Int32Array, deadline: number, frames?: CookieFrames): CookieJar {
  let repliesExhausted = false;
  function call<K extends keyof CookieJar>(method: K, ...args: Parameters<CookieJar[K]>): ReturnType<CookieJar[K]> {
    // The port closes after the result, so the host could not answer and the wait would last until the deadline.
    if (finished) throw cookieError(LATE_COOKIE_CALL);
    if (repliesExhausted) throw cookieError(COOKIE_REPLIES_EXHAUSTED);
    const request: ScriptCookieCall = { kind: "cookie", method, args: args.map(encodeScriptArgument) };
    const message: ScriptWorkerMessage = frames ? { kind: "cookie-frame", payload: frames.encode(request) } : request;
    Atomics.store(signal, 0, 0);
    port.postMessage(message);
    if (Atomics.wait(signal, 0, 0, Math.max(0, deadline - performance.now())) === "timed-out") {
      throw new Error("Script deadline elapsed while calling the cookie jar");
    }
    const received = receiveMessageOnPort(port);
    if (!received) throw new Error("Missing reply from the collection cookie jar");
    const reply = frames ? frames.decode(received.message) : received.message as CookieReply;
    if ("error" in reply) {
      repliesExhausted = frames !== undefined && reply.code === COOKIE_REPLIES_EXHAUSTED.code;
      throw cookieError(reply);
    }
    return ("returnsJar" in reply ? proxy : reply.value) as ReturnType<CookieJar[K]>;
  }

  const proxy: CookieJar = {
    get: (...args) => call("get", ...args),
    set: (...args) => call("set", ...args),
    delete: (...args) => call("delete", ...args),
    clear: (...args) => frames ? call("clear", ...args) : call("clear"),
    getCookieHeader: (...args) => call("getCookieHeader", ...args),
    storeFromResponse: (...args) => call("storeFromResponse", ...args),
    toJSON: (...args) => frames ? call("toJSON", ...args) : call("toJSON"),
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

async function receiveGraph(): Promise<{ objects: object[]; roots: unknown[] }> {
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
        resolve({ objects, roots: message.roots.map((root) => resolveTransportValue(objects, root, texts)) });
      } catch (error) {
        port.off("message", receive);
        reject(error);
      }
    }
    port.on("message", receive);
  });
}

const { getOwnPropertyDescriptor, isFrozen } = Object;
const { set: setProperty } = Reflect;

function instrumentCollectionMethod<K extends keyof CollectionPrototype>(
  prototype: CollectionPrototype,
  method: K,
  instrumented: CollectionPrototype[K],
  trackedGetters: WeakMap<() => unknown, CollectionPrototype>,
  AssignmentError: ErrorConstructor,
): () => void {
  const original = getOwnPropertyDescriptor(prototype, method)!;
  let implementation: unknown = instrumented;
  const get = () => implementation;
  trackedGetters.set(get, prototype);
  Object.defineProperty(prototype, method, {
    configurable: original.configurable,
    enumerable: original.enumerable,
    // A frozen accessor can still return the original method once tracking ends.
    get,
    set(this: object, value: unknown) {
      if (!isFrozen(prototype)) {
        if (this === prototype) {
          implementation = value;
          return;
        }
        if (setProperty({ [method]: implementation }, method, value, this)) return;
      }
      throw new AssignmentError(`Cannot assign to collection method ${method}`);
    },
  });
  return () => {
    implementation = original.value;
    trackedGetters.delete(get);
    if (!Reflect.defineProperty(prototype, method, original)) {
      // A script may have replaced our accessor with a sealed but writable method.
      Reflect.defineProperty(prototype, method, { value: original.value });
    }
  };
}

function reflectCollectionMethods(
  realm: Pick<CollectionRealm, "Object" | "Reflect">,
  trackedGetters: WeakMap<() => unknown, CollectionPrototype>,
  restore: Array<() => void>,
): void {
  function wrap(
    target: object, key: string,
    apply: (native: (...args: unknown[]) => unknown, receiver: unknown, args: unknown[]) => unknown,
  ): void {
    const original = getOwnPropertyDescriptor(target, key)!;
    Object.defineProperty(target, key, { ...original, value: new Proxy(original.value, { apply }) });
    restore.push(() => { Reflect.defineProperty(target, key, original); });
  }

  // Expose the method through data descriptors while its backing accessor can still be restored after a freeze.
  function describe(descriptor: PropertyDescriptor | undefined): PropertyDescriptor | undefined {
    const get = descriptor?.get;
    const prototype = get && trackedGetters.get(get);
    if (!descriptor || !get || !prototype) return descriptor;
    return Object.assign(Object.create(Object.getPrototypeOf(descriptor)), {
      value: get(),
      writable: !isFrozen(prototype),
      enumerable: descriptor.enumerable,
      configurable: descriptor.configurable,
    });
  }
  for (const target of [realm.Object, realm.Reflect]) {
    wrap(target, "getOwnPropertyDescriptor", (native, receiver, args) =>
      describe(Reflect.apply(native, receiver, args) as PropertyDescriptor | undefined));
  }
  wrap(realm.Object, "getOwnPropertyDescriptors", (native, receiver, args) => {
    const descriptors = Reflect.apply(native, receiver, args) as Record<PropertyKey, PropertyDescriptor>;
    for (const method of ["delete", "clear"]) {
      const entry = getOwnPropertyDescriptor(descriptors, method);
      if (entry) descriptors[method] = describe(entry.value)!;
    }
    return descriptors;
  });
  wrap(realm.Reflect, "set", (native, receiver, args) => {
    const [target, key] = args;
    if ((key === "delete" || key === "clear") && target !== null &&
        (typeof target === "object" || typeof target === "function")) {
      for (let object: object | null = target; object && !types.isProxy(object); object = Reflect.getPrototypeOf(object)) {
        const descriptor = getOwnPropertyDescriptor(object, key);
        if (!descriptor) continue;
        const prototype = descriptor.get && trackedGetters.get(descriptor.get);
        if (prototype && isFrozen(prototype)) return false;
        break;
      }
    }
    return Reflect.apply(native, receiver, args);
  });
}

/** Records successful removals of original entries, including those reinserted at the same position. */
async function trackCollectionRemovals<T>(
  removals: WeakMap<object, CollectionRemovals>,
  runScript: (configure?: ConfigureCollections) => Promise<T>,
): Promise<T> {
  const restore: Array<() => void> = [];
  const trackedGetters = new WeakMap<() => unknown, CollectionPrototype>();
  const instrument = (prototype: CollectionPrototype, AssignmentError: ErrorConstructor) => {
    const { delete: deleteEntry, clear } = prototype;
    restore.push(instrumentCollectionMethod(prototype, "delete", function (this: object, key: unknown) {
      const deleted = deleteEntry.call(this, key);
      const removed = deleted ? removals.get(this) : undefined;
      if (removed && !removed.cleared && removed.original.has(key)) (removed.keys ??= new Set()).add(key);
      return deleted;
    }, trackedGetters, AssignmentError));
    restore.push(instrumentCollectionMethod(prototype, "clear", function (this: object) {
      clear.call(this);
      const removed = removals.get(this);
      if (removed) {
        removed.cleared = true;
        removed.keys = undefined;
      }
    }, trackedGetters, AssignmentError));
  };

  try {
    return await runScript((realm) => {
      // Explicit prototype calls in the script use the VM's own intrinsics.
      for (const prototype of [Map.prototype, Set.prototype, realm.map, realm.set]) {
        instrument(prototype, realm.TypeError);
      }
      reflectCollectionMethods({ Object, Reflect }, trackedGetters, restore);
      reflectCollectionMethods(realm, trackedGetters, restore);
    });
  } finally {
    for (const restorePrototype of restore.reverse()) restorePrototype();
  }
}

async function runTests({ code, timeoutMs, tests, cookieSignal, deadline }: TestWorkerInput & Pick<ScriptWorkerInput, "cookieSignal">): Promise<void> {
  const { assertionFrames, encodeCookieFrame, decodeCookieFrame } = await import("./assertion-transport.js");
  const { chunkOps, createMeter, snapshotGraph, TRANSPORT_CHUNK_BYTES } = await import("./response-transport.js");
  const { objects, roots: [headers, body, req, env] } = await receiveGraph();
  const traffic = createMeter("Cookie requests");
  const cookies = cookieSignal && createCookieProxy(cookieSignal, deadline, {
    encode: (call) => encodeCookieFrame(call, traffic),
    decode: decodeCookieFrame<CookieReply>,
  });
  const removals = new WeakMap<object, CollectionRemovals>();
  const captureEdits = (only?: object): (() => CollectedEdits) => {
    try {
      return snapshotGraph(objects, only, removals);
    } catch (error) {
      // A refused snapshot still lets the script run and return its assertions.
      return () => { throw error; };
    }
  };
  const environment = env as Record<string, string>;
  const collectEnvEdits = captureEdits(environment);
  const collectEdits = captureEdits();
  const assertionResults: AssertionResult[] = [];
  const res: ScriptResponseContext = { ...tests, headers: headers as ScriptResponseContext["headers"], body };
  const runScript = (configure?: ConfigureCollections) =>
    executeTestScriptInline({
      code, timeoutMs, res, req: req as ScriptRequestContext, env: environment, cookies, assertionResults,
    }, configure);
  const { error } = await (objects.some((object) => removals.has(object))
    ? trackCollectionRemovals(removals, runScript)
    : runScript());
  if (testFailed) return;
  const replayBudget = createMeter("Replay traffic");
  const stageEdits = (collect: () => CollectedEdits, target?: "env"): TestEditFrame[] => {
    const { edits, skipped } = collect();
    const frames: TestEditFrame[] = [];
    let bytes = 0;
    for (const ops of chunkOps(edits)) {
      const frame: TestEditFrame = { kind: "edits", ops, target };
      const size = serialize(frame).byteLength;
      if (size > TRANSPORT_CHUNK_BYTES) throw new RangeError("An edit frame exceeds the script transport chunk limit");
      bytes += size;
      replayBudget.reserve(bytes);
      frames.push(frame);
    }
    replayBudget.spend(bytes);
    if (skipped) assertionResults.push({
      name: target === "env" ? "script environment edits" : "script response edits",
      passed: false,
      error: `${skipped} edit(s) were not applied because the assigned value cannot be carried back`,
    });
    return frames;
  };
  let editFrames: TestEditFrame[] = [];
  try {
    editFrames = stageEdits(collectEdits);
  } catch (editError) {
    assertionResults.push({
      name: "script response edits", passed: false,
      error: `Response edits were discarded: ${boundedTestError(scriptErrorMessage(editError))}. ` +
        "Any environment edits that fit still apply wherever the environment object is shared.",
    });
    try {
      editFrames = stageEdits(collectEnvEdits, "env");
    } catch (envError) {
      assertionResults.push({
        name: "script environment edits", passed: false,
        error: `Environment edits were discarded: ${boundedTestError(scriptErrorMessage(envError))}`,
      });
    }
  }
  for (const frame of editFrames) port.postMessage(frame);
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
