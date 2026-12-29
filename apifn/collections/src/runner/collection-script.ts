import { serialize } from "node:v8";
import type { AssertionResult, CookieJar } from "../types.js";
import { executePreRequestScript, SCRIPT_TIMEOUT_MS } from "./script-sandbox.js";
import type { ExecutePreRequestScriptOptions, ExecuteTestScriptOptions, ScriptExecutionError } from "./script-sandbox.js";
import {
  COOKIE_REPLIES_EXHAUSTED,
  LATE_COOKIE_CALL,
  boundedTestError,
  checkCookieArguments,
  decodeScriptArgument,
  decodeScriptResult,
  encodeScriptRequest,
  scriptErrorMessage,
  type CookieReply,
  type PreRequestWorkerInput,
  type ScriptCookieCall,
  type ScriptWorkerInput,
  type ScriptWorkerMessage,
  type ScriptWorkerResult,
  type TestEditFrame,
  type TestWorkerFeedMessage,
  type TestWorkerInput,
  type TestWorkerResult,
} from "./script-worker-protocol.js";
import type { PendingArrayEdits, TransportOp } from "./response-transport.js";
import { getScriptWorkerUrl } from "./script-worker-url.js";

/** Node fires a timer with a longer delay after 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const COOKIE_MUTATORS = new Set<keyof CookieJar>(["set", "delete", "clear", "storeFromResponse"]);
const COOKIE_METHODS = new Set<keyof CookieJar>([...COOKIE_MUTATORS, "get", "getCookieHeader", "toJSON"]);

function isCookieUrl(value: unknown): boolean {
  return typeof value === "string" || value instanceof URL;
}

// The jar removes expired cookies before it parses the URL, so refuse an invalid one here.
function isValidCookieUrl(value: unknown): boolean {
  return isCookieUrl(value) && URL.canParse(String(value));
}

function validCookieArguments(method: keyof CookieJar, args: unknown[]): boolean {
  const [first, second, third] = args;
  switch (method) {
    case "get":
      return args.length <= 2 && typeof first === "string" &&
        // The jar treats empty text as an omitted URL.
        (second === undefined || second === "" || isValidCookieUrl(second));
    case "delete":
      // Only an omitted URL should allow deletion across domains and paths.
      return args.length <= 2 && typeof first === "string" &&
        (args.length === 1 || isValidCookieUrl(second));
    case "set":
      return args.length <= 3 && typeof first === "string" && typeof second === "string" &&
        (third === undefined || isCookieUrl(third));
    case "getCookieHeader":
      return args.length === 1 && isValidCookieUrl(first);
    case "storeFromResponse":
      if (args.length !== 2 || !isCookieUrl(first) || !Array.isArray(second)) return false;
      // The jar stores each header as it parses it, so validate the whole list first.
      for (const header of second) {
        if (typeof header !== "string") return false;
      }
      return true;
    case "clear":
      return args.length === 0;
    case "toJSON":
      // JSON.stringify supplies the key of the value it is serializing.
      return args.length === 0 || (args.length === 1 && typeof first === "string");
  }
}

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

/**
 * Streams input to a running worker. `turn` yields to the event loop. Both `send` and `turn`
 * throw once the call has ended or its deadline has passed.
 */
type ScriptFeed = (send: (message: unknown) => void, turn: () => Promise<void>) => Promise<void>;
interface TestWorkerOutput {
  assertions(frame: Uint8Array): void;
  edits(frame: TestEditFrame): void;
  cookies: {
    decode(payload: Uint8Array): ScriptCookieCall;
    encode(reply: CookieReply): Uint8Array;
    exhausted: Uint8Array;
    reserveReply(): void;
  };
}

/**
 * Runs one script worker until its result, a failure or the deadline in `input`, and always terminates it.
 * A `feed` that fails before the deadline ends the call with its error. The worker starts before this
 * function first yields, so state the caller captured together with `input` matches what the worker receives.
 */
export function runScriptWorker(
  workerThreads: WorkerThreads,
  entry: URL,
  input: TestWorkerInput,
  cookies: CookieJar | undefined,
  feed: ScriptFeed,
  output: TestWorkerOutput,
): Promise<TestWorkerResult>;
export function runScriptWorker(
  workerThreads: WorkerThreads,
  entry: URL,
  input: PreRequestWorkerInput,
  cookies?: CookieJar,
  feed?: ScriptFeed,
): Promise<ScriptWorkerResult>;
export async function runScriptWorker(
  workerThreads: WorkerThreads,
  entry: URL,
  input: PreRequestWorkerInput | TestWorkerInput,
  cookies?: CookieJar,
  feed?: ScriptFeed,
  output?: TestWorkerOutput,
): Promise<ScriptWorkerResult | TestWorkerResult> {
  const { deadline, timeoutMs } = input;
  const isTest = Boolean(input.tests);
  const signal = cookies && new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new workerThreads.Worker(entry, {
    workerData: { ...input, cookieSignal: signal } satisfies ScriptWorkerInput,
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  try {
    return await new Promise<ScriptWorkerResult | TestWorkerResult>((resolve, reject) => {
      let completed: ScriptWorkerResult | TestWorkerResult | undefined;
      let endedByRefusal = false;
      let cookieRepliesClosed = false;
      const timeOut = () => reject(new Error(`Script execution timed out after ${timeoutMs}ms`));
      // Pre-request edits can be kept while output drains. Test assertions need a clean exit
      // within the deadline so a detached failure cannot arrive after they have been accepted.
      const reachDeadline = () => (completed && !isTest ? resolve(completed) : timeOut());
      timer = setTimeout(reachDeadline, Math.max(0, deadline - performance.now()));
      const checkFeedActive = () => {
        if (settled) throw new Error("Script worker stopped");
        if (performance.now() >= deadline) {
          reachDeadline();
          throw new Error("Script deadline elapsed");
        }
      };
      const send = (message: unknown) => {
        checkFeedActive();
        worker.postMessage(message);
      };
      const turn = async () => {
        await new Promise<void>((next) => { setImmediate(next); });
        checkFeedActive();
      };
      const runFeed = async (stream: ScriptFeed) => {
        try {
          checkFeedActive();
          await stream(send, turn);
        } catch (error) {
          if (settled) return;
          // Close the feed before any queued sends can run ahead of worker cleanup.
          settled = true;
          if (performance.now() >= deadline) reachDeadline();
          else reject(error);
        }
      };
      const wakeWorker = (cookieSignal: Int32Array) => {
        Atomics.store(cookieSignal, 0, 1);
        Atomics.notify(cookieSignal, 0);
      };
      const sendCookieReply = (reply: CookieReply) => {
        worker.postMessage(output ? output.cookies.encode(reply) : reply);
      };
      worker.on("message", (message: ScriptWorkerMessage) => {
        if (!isTest && completed && message.kind === "cookie" && signal) {
          // The script's unawaited work must not change the jar once its result is kept.
          worker.postMessage(LATE_COOKIE_CALL);
          wakeWorker(signal);
          // Settle before the worker can report that its own wait for this reply timed out.
          if (performance.now() >= deadline) reachDeadline();
        } else if (performance.now() >= deadline) {
          reachDeadline();
        } else if (message.kind === "result" || message.kind === "test-result") {
          if ((message.kind === "test-result") === isTest) completed = message;
          else reject(new Error("Unexpected collection script result"));
        } else if (output && !completed && (message.kind === "assertions" || message.kind === "edits")) {
          try {
            if (message.kind === "assertions") output.assertions(message.assertions);
            else output.edits(message);
          } catch (error) {
            reject(error);
          }
        } else if (message.kind === "error") {
          reject(new Error(message.error));
        } else if ((message.kind === "cookie" || message.kind === "cookie-frame") && cookies && signal) {
          try {
            if (cookieRepliesClosed) return;
            try {
              if (isTest && completed) {
                sendCookieReply(LATE_COOKIE_CALL);
                return;
              }
              output?.cookies.reserveReply();
              const call = message.kind === "cookie-frame"
                ? output?.cookies.decode(message.payload)
                : isTest ? undefined : message;
              if (call?.kind !== "cookie") throw new TypeError("Invalid collection cookie frame");
              if (!COOKIE_METHODS.has(call.method)) throw new TypeError("Unsupported collection cookie method");
              const args = call.args.map(decodeScriptArgument);
              if (!isTest) checkCookieArguments(call.method, args);
              else if (!validCookieArguments(call.method, args)) {
                throw new TypeError(`Invalid arguments for collection cookie method ${call.method}`);
              }
              if (isTest && performance.now() >= deadline) {
                reachDeadline();
                return;
              }
              // Match the jar's zero-argument signature after validating the serialization key.
              const value = Reflect.apply(cookies[call.method], cookies, isTest && call.method === "toJSON" ? [] : args);
              const reply: CookieReply = value === cookies
                ? { returnsJar: true }
                : { value: COOKIE_MUTATORS.has(call.method) ? undefined : value };
              sendCookieReply(reply);
            } catch (error) {
              const message = scriptErrorMessage(error);
              const name = error instanceof Error ? error.name : undefined;
              const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
              sendCookieReply(isTest ? {
                error: boundedTestError(message),
                name: typeof name === "string" ? boundedTestError(name) : undefined,
                code: typeof code === "string" ? boundedTestError(code) : undefined,
              } : { error: message, name, code });
            }
          } catch (error) {
            if (output) {
              // This frame was charged up front, so a script can receive the refusal even at the budget.
              cookieRepliesClosed = true;
              try {
                worker.postMessage(output.cookies.exhausted);
              } catch (postError) {
                reject(new Error(scriptErrorMessage(postError)));
              }
            } else reject(new Error(scriptErrorMessage(error)));
          } finally {
            wakeWorker(signal);
          }
        }
      });
      // A test failure that reaches the host after the deadline is a timeout, like every other late outcome.
      const fail = (error: Error) => (isTest && performance.now() >= deadline ? timeOut() : reject(error));
      worker.once("messageerror", fail);
      worker.once("error", (error: NodeJS.ErrnoException) => {
        // Unawaited work can leave the refusal unhandled, which ends the worker. Any other error is a script failure.
        // Errors travel on their own port, so this one can arrive before the result; exit follows both.
        if (!isTest && error?.code === LATE_COOKIE_CALL.code) endedByRefusal = true;
        else fail(error);
      });
      worker.once("exit", (exitCode) => {
        // A natural exit lets Node deliver the worker's standard output.
        if (isTest && performance.now() >= deadline) timeOut();
        else if (completed && (exitCode === 0 || endedByRefusal)) resolve(completed);
        else if (performance.now() >= deadline) timeOut();
        else reject(new Error(`Script worker exited without a result (code ${exitCode})`));
      });
      if (feed) void runFeed(feed);
    });
  } finally {
    settled = true;
    clearTimeout(timer);
    await worker.terminate();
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
    const input = { code, ...encodeScriptRequest(req), env, timeoutMs, deadline };
    const result = await runScriptWorker(workerThreads, entry, input, cookies);

    // Decode first, so a refused field leaves the caller's request and environment unchanged.
    const request = decodeScriptResult(result);
    applyPropertyChanges(env, before.env, result.env);
    applyPropertyChanges(requestHeaders, before.requestHeaders, result.originalHeaders);
    if (request.headers === result.originalHeaders) request.headers = requestHeaders;
    applyPropertyChanges(req, before.req, request);
    return result.error ? { error: result.error } : {};
  } catch (error) {
    return { error: { message: `Pre-request script failed: ${scriptErrorMessage(error)}` } };
  }
}

/** Runs tests with bounded input, edits, cookie calls and assertions. */
export async function executeCollectionTestScript(
  options: ExecuteTestScriptOptions,
): Promise<{ error?: ScriptExecutionError }> {
  const { assertionResults } = options;
  try {
    // Read the source once, before any await, and launch that same string.
    const { code, req, res, env, cookies, timeoutMs = SCRIPT_TIMEOUT_MS } = options;
    if (typeof code !== "string") throw new TypeError("Test script source must be text");
    const { status, responseTime } = res;
    const { MAX_TRANSPORT_BYTES, TRANSPORT_CHUNK_BYTES, applyTransportOps, createMeter, encodeGraph } =
      await import("./response-transport.js");
    const source = createMeter("Test script source");
    source.reserve(code.length);
    const wideBytes = code.length * 2;
    const needsOneByteClone = wideBytes > MAX_TRANSPORT_BYTES;
    const cloneBytes = !needsOneByteClone || /[^\x00-\xff]/.test(code) ? wideBytes : code.length;
    source.spend(Math.max(Buffer.byteLength(code), cloneBytes));
    // A Latin-1 slice of a two-byte string can still clone as two bytes per code unit.
    const workerCode = needsOneByteClone ? Buffer.from(code, "latin1").toString("latin1") : code;

    if (typeof status !== "number" || typeof responseTime !== "number" || !Number.isFinite(timeoutMs)) {
      throw new TypeError("Invalid test script response metadata or timeout");
    }
    if (timeoutMs > MAX_TIMER_DELAY_MS) throw new RangeError(`Test script timeout exceeds ${MAX_TIMER_DELAY_MS}ms`);
    const workerThreads = await import("node:worker_threads").catch(() => undefined);
    if (typeof workerThreads?.Worker !== "function") throw new Error("Collection test scripts require worker threads");
    const { decodeAssertionFrame, decodeCookieFrame, encodeCookieFrame } = await import("./assertion-transport.js");
    const entry = new URL(await getScriptWorkerUrl());
    const input = { code: workerCode, tests: { status, responseTime }, timeoutMs, deadline: performance.now() + timeoutMs };
    let graph: Awaited<ReturnType<typeof encodeGraph>> | undefined;
    const feed: ScriptFeed = async (send, turn) => {
      graph = await encodeGraph(
        [res.headers, res.body, req, env],
        (ops) => send({ kind: "ops", ops } satisfies TestWorkerFeedMessage),
        turn,
      );
      send({ kind: "end", roots: graph.roots } satisfies TestWorkerFeedMessage);
    };
    const assertionChunks: AssertionResult[][] = [];
    const assertionsBudget = createMeter("Assertion results");
    const editBudget = createMeter("Replay traffic");
    const editChunks: TransportOp[][] = [];
    const envChunks: TransportOp[][] = [];
    const replies = createMeter("Cookie replies");
    const exhausted = encodeCookieFrame(COOKIE_REPLIES_EXHAUSTED, replies);
    const ack = createMeter("Cookie acknowledgement");
    encodeCookieFrame({ returnsJar: true } satisfies CookieReply, ack);
    const result = await runScriptWorker(workerThreads, entry, input, cookies, feed, {
      assertions(frame) {
        if (!(frame instanceof Uint8Array)) throw new TypeError("Invalid collection script assertion frame");
        assertionsBudget.spend(frame.byteLength);
        assertionChunks.push(decodeAssertionFrame(frame));
      },
      edits(frame) {
        const size = serialize(frame).byteLength;
        if (size > TRANSPORT_CHUNK_BYTES) throw new RangeError("An edit frame exceeds the script transport chunk limit");
        editBudget.spend(size);
        (frame.target === "env" ? envChunks : editChunks).push(frame.ops);
      },
      cookies: {
        decode: decodeCookieFrame<ScriptCookieCall>,
        encode: (reply) => encodeCookieFrame(reply, replies),
        exhausted,
        reserveReply: () => replies.reserve(ack.used),
      },
    });
    // Only apply edits and publish assertions after a clean exit within the deadline.
    if (!graph) throw new TypeError("Missing collection test script input graph");
    const { live, arrayShrinkRevisions } = graph;
    let envRefused = 0;
    let responseRefused = 0;
    for (const chunks of [envChunks, editChunks]) {
      const texts: string[][] = [];
      const pendingArrays: PendingArrayEdits = new Map();
      for (const ops of chunks) {
        applyTransportOps(live, ops, texts, (target) => {
          if (target === env) envRefused++;
          else responseRefused++;
        }, pendingArrays, arrayShrinkRevisions);
        await new Promise<void>((next) => { setImmediate(next); });
      }
      if (pendingArrays.size) throw new TypeError("Incomplete array changes in script edits");
    }
    for (const chunk of assertionChunks) assertionResults.push(...chunk);
    for (const [target, refused] of [["environment", envRefused], ["response", responseRefused]] as const) {
      if (refused) assertionResults.push({
        name: `script ${target} edits`, passed: false,
      error: `${refused} edit(s) to the ${target} could not be applied because the target is read-only or changed during the script`,
      });
    }
    return result.error ? { error: result.error } : {};
  } catch (error) {
    const message = boundedTestError(`Test script failed: ${scriptErrorMessage(error)}`);
    assertionResults.push({ name: "script execution", passed: false, error: message });
    return { error: { message } };
  }
}
