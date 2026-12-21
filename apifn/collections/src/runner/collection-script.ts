import type { AssertionResult, CookieJar } from "../types.js";
import { boundedDiagnostic, decodeCookieFrame, encodeCookieFrame } from "./assertion-transport.js";
import { applyTransportOps, createMeter, encodeGraph, type ResponseFeedMessage, type TransportOp } from "./response-transport.js";
import { executePreRequestScript, executeTestScriptInline, SCRIPT_TIMEOUT_MS } from "./script-vm.js";
import type { ExecutePreRequestScriptOptions, ExecuteTestScriptOptions, ScriptExecutionError } from "./script-vm.js";
import {
  decodeScriptArgument,
  decodeScriptRequest,
  encodeScriptRequest,
  scriptErrorMessage,
  type CookieReply,
  type ScriptCookieCall,
  type ScriptWorkerInput,
  type ScriptWorkerMessage,
  type ScriptWorkerResult,
} from "./script-worker-protocol.js";
import { getScriptWorkerUrl } from "./script-worker-url.js";

const COOKIE_MUTATORS = new Set<keyof CookieJar>(["set", "delete", "clear", "storeFromResponse"]);
const COOKIE_METHODS = new Set<keyof CookieJar>([...COOKIE_MUTATORS, "get", "getCookieHeader", "toJSON"]);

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

type WorkerThreads = typeof import("node:worker_threads");
/** Streams extra input to a running worker. `turn` yields to the event loop and stops at the deadline. */
type Feed = (worker: InstanceType<WorkerThreads["Worker"]>, turn: () => Promise<void>) => Promise<void>;

async function loadWorkerThreads(): Promise<WorkerThreads | undefined> {
  const workerThreads = await import("node:worker_threads").catch(() => undefined);
  return typeof workerThreads?.Worker === "function" ? workerThreads : undefined;
}

/**
 * Runs one script in a deadline-bound worker. Pre-request scripts exchange the
 * request and environment directly. Test scripts stream these with the response
 * graph and return edit and assertion frames before completion.
 */
async function runScriptWorker(
  workerThreads: WorkerThreads,
  { code, req, env, cookies, timeoutMs = SCRIPT_TIMEOUT_MS }: ExecutePreRequestScriptOptions,
  tests?: ScriptWorkerInput["tests"],
  feed?: Feed,
): Promise<ScriptWorkerResult & {
  editChunks: TransportOp[][];
  envChunks: TransportOp[][];
  assertionChunks: AssertionResult[][];
}> {
  const entry = new URL(await getScriptWorkerUrl());
  const deadline = performance.now() + timeoutMs;
  const requestHeaders = tests ? undefined : req.headers;
  const before = tests ? undefined : { req: { ...req }, env: { ...env }, headers: { ...requestHeaders } };
  const signal = cookies && new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const workerData: ScriptWorkerInput = {
    code, ...(tests ? {} : { ...encodeScriptRequest(req), env }), timeoutMs, deadline, cookieSignal: signal, tests,
  };
  const editChunks: TransportOp[][] = [];
  const envChunks: TransportOp[][] = [];
  const assertionChunks: AssertionResult[][] = [];
  const cookieReplies = createMeter("Cookie replies");
  const worker = new workerThreads.Worker(entry, {
    workerData,
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  const sendCookieReply = (reply: CookieReply) => {
    worker.postMessage(tests ? encodeCookieFrame(reply, cookieReplies) : reply);
  };
  let timer: NodeJS.Timeout | undefined;
  let result: ScriptWorkerResult;
  let settled = false;
  try {
    result = await new Promise<ScriptWorkerResult>((resolve, reject) => {
      let completed: ScriptWorkerResult | undefined;
      const timeOut = () => reject(new Error(`Script execution timed out after ${timeoutMs}ms`));
      // A result received in time is kept even while the worker is still flushing output.
      const reachDeadline = () => (completed ? resolve(completed) : timeOut());
      timer = setTimeout(reachDeadline, Math.max(0, deadline - performance.now()));
      const turn = async () => {
        await new Promise((next) => setImmediate(next));
        if (settled) throw new Error("Script worker stopped");
        if (performance.now() >= deadline) {
          timeOut();
          throw new Error("Script deadline elapsed");
        }
      };
      worker.on("message", (message: ScriptWorkerMessage) => {
        if (performance.now() >= deadline) {
          reachDeadline();
        } else if (message.kind === "edits") {
          (message.target === "env" ? envChunks : editChunks).push(message.ops);
        } else if (message.kind === "assertions") {
          assertionChunks.push(message.assertions);
        } else if (message.kind === "result") {
          completed = message;
        } else if (message.kind === "error") {
          reject(new Error(message.error));
        } else if ((message.kind === "cookie" || message.kind === "cookie-frame") && cookies && signal) {
          try {
            try {
              const call = message.kind === "cookie-frame" ? decodeCookieFrame<ScriptCookieCall>(message.payload) : message;
              if (!COOKIE_METHODS.has(call.method)) throw new TypeError("Unsupported collection cookie method");
              const value = Reflect.apply(cookies[call.method], cookies, call.args.map(decodeScriptArgument));
              const reply: CookieReply = value === cookies
                ? { returnsJar: true }
                : { value: COOKIE_MUTATORS.has(call.method) ? undefined : value };
              sendCookieReply(reply);
            } catch (error) {
              const message = scriptErrorMessage(error);
              const rawCode = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
              const detail = (text: string) => tests ? boundedDiagnostic(text) : text;
              const reply: CookieReply = {
                error: detail(message),
                name: error instanceof Error ? detail(error.name) : undefined,
                code: !tests || typeof rawCode === "number" ? rawCode
                  : typeof rawCode === "string" ? boundedDiagnostic(rawCode) : undefined,
              };
              sendCookieReply(reply);
            }
          } catch (error) {
            reject(new Error(scriptErrorMessage(error)));
          } finally {
            Atomics.store(signal, 0, 1);
            Atomics.notify(signal, 0);
          }
        }
      });
      worker.once("messageerror", reject);
      worker.once("error", reject);
      worker.once("exit", (exitCode) => {
        // A natural exit lets Node deliver the worker's standard output.
        if (exitCode === 0 && completed) resolve(completed);
        else if (performance.now() >= deadline) timeOut();
        else reject(new Error(`Script worker exited without a result (code ${exitCode})`));
      });
      feed?.(worker, turn).catch(reject);
    });
  } finally {
    settled = true;
    clearTimeout(timer);
    await worker.terminate();
  }

  if (before && result.env) applyPropertyChanges(env, before.env, result.env);
  if (before && requestHeaders && result.req && result.originalHeaders) {
    applyPropertyChanges(requestHeaders, before.headers, result.originalHeaders);
    const request = decodeScriptRequest({ req: result.req, urlIsObject: result.urlIsObject ?? false });
    if (request.headers === result.originalHeaders) request.headers = requestHeaders;
    applyPropertyChanges(req, before.req, request);
  }
  return { ...result, editChunks, envChunks, assertionChunks };
}

export async function executeCollectionPreRequestScript(
  options: ExecutePreRequestScriptOptions,
): Promise<{ error?: ScriptExecutionError }> {
  try {
    const workerThreads = await loadWorkerThreads();
    if (!workerThreads) return executePreRequestScript(options);
    const { error } = await runScriptWorker(workerThreads, options);
    return error ? { error } : {};
  } catch (error) {
    return { error: { message: `Pre-request script failed: ${scriptErrorMessage(error)}` } };
  }
}

/**
 * Runs a test script in the worker. The request and response are streamed to it as one
 * graph in bounded chunks, so shared objects stay shared, and only the script's own
 * edits come back. They are replayed one chunk per turn onto the caller's objects.
 */
export async function executeCollectionTestScript(
  options: ExecuteTestScriptOptions,
): Promise<{ error?: ScriptExecutionError }> {
  const { code, req, res, env, cookies, timeoutMs, assertionResults } = options;
  const script = { code, req, env, cookies, timeoutMs };
  try {
    const source = createMeter("Test script source");
    source.reserve(code.length);
    source.spend(Buffer.byteLength(code));
    const workerThreads = await loadWorkerThreads();
    if (!workerThreads) return await executeTestScriptInline({ ...script, res, assertionResults });
    let live: object[] = [];
    const feed: Feed = async (worker, turn) => {
      const graph = await encodeGraph(
        [res.headers, res.body, req, env],
        (ops) => worker.postMessage({ kind: "ops", ops } satisfies ResponseFeedMessage),
        turn,
      );
      live = graph.live;
      worker.postMessage({ kind: "end", roots: graph.roots } satisfies ResponseFeedMessage);
    };
    const result = await runScriptWorker(workerThreads, script, { status: res.status, responseTime: res.responseTime }, feed);
    let envRefused = 0;
    let responseRefused = 0;
    const countRefusal = (target: object) => {
      if (target === env) envRefused += 1;
      else responseRefused += 1;
    };
    for (const chunks of [result.envChunks, result.editChunks]) {
      const texts: string[][] = [];
      for (const ops of chunks) {
        applyTransportOps(live, ops, texts, countRefusal);
        await new Promise((next) => setImmediate(next));
      }
    }
    for (const assertions of result.assertionChunks) {
      assertionResults.push(...assertions);
      await new Promise((next) => setImmediate(next));
    }
    for (const [target, refused] of [["environment", envRefused], ["response", responseRefused]] as const) {
      if (refused) assertionResults.push({
        name: `script ${target} edits`,
        passed: false,
        error: `${refused} edit(s) to the ${target} could not be applied because the target is read-only`,
      });
    }
    return result.error ? { error: result.error } : {};
  } catch (error) {
    const failure = { message: `Test script failed: ${scriptErrorMessage(error)}` };
    assertionResults.push({ name: "script execution", passed: false, error: failure.message });
    return { error: failure };
  }
}
