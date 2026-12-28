import type { AssertionResult, CookieJar } from "../types.js";
import { executePreRequestScript, SCRIPT_TIMEOUT_MS } from "./script-sandbox.js";
import type { ExecutePreRequestScriptOptions, ExecuteTestScriptOptions, ScriptExecutionError } from "./script-sandbox.js";
import {
  LATE_COOKIE_CALL,
  boundedTestError,
  decodeScriptArgument,
  decodeScriptRequest,
  encodeScriptRequest,
  scriptErrorMessage,
  type CookieReply,
  type PreRequestWorkerInput,
  type ScriptWorkerInput,
  type ScriptWorkerMessage,
  type ScriptWorkerResult,
  type TestWorkerFeedMessage,
  type TestWorkerInput,
  type TestWorkerResult,
} from "./script-worker-protocol.js";
import { getScriptWorkerUrl } from "./script-worker-url.js";

/** Node fires a timer with a longer delay after 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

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

/**
 * Streams input to a running worker. `turn` yields to the event loop. Both `send` and `turn`
 * throw once the call has ended or its deadline has passed.
 */
type ScriptFeed = (send: (message: unknown) => void, turn: () => Promise<void>) => Promise<void>;
type ReceiveAssertions = (frame: Uint8Array) => void;

/**
 * Runs one script worker until its result, a failure or the deadline in `input`, and always terminates it.
 * A `feed` that fails before the deadline ends the call with its error. The worker starts before this
 * function first yields, so state the caller captured together with `input` matches what the worker receives.
 */
export function runScriptWorker(
  workerThreads: WorkerThreads,
  entry: URL,
  input: TestWorkerInput,
  cookies: undefined,
  feed: ScriptFeed,
  receiveAssertions: ReceiveAssertions,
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
  receiveAssertions?: ReceiveAssertions,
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
      worker.on("message", (message: ScriptWorkerMessage) => {
        if (completed && message.kind === "cookie" && signal) {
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
        } else if (message.kind === "assertions" && receiveAssertions && !completed) {
          try {
            receiveAssertions(message.assertions);
          } catch (error) {
            reject(error);
          }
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

/** Runs tests with bounded input and assertions. Only the assertions and error are returned. */
export async function executeCollectionTestScript(
  options: ExecuteTestScriptOptions,
): Promise<{ error?: ScriptExecutionError }> {
  const { assertionResults } = options;
  try {
    // Read the source once, before any await, and launch that same string.
    const { code, req, res, env, timeoutMs = SCRIPT_TIMEOUT_MS } = options;
    if (typeof code !== "string") throw new TypeError("Test script source must be text");
    const { status, responseTime } = res;
    const { MAX_TRANSPORT_BYTES, createMeter, encodeGraph } = await import("./response-transport.js");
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
    const { decodeAssertionFrame } = await import("./assertion-transport.js");
    const entry = new URL(await getScriptWorkerUrl());
    const input = { code: workerCode, tests: { status, responseTime }, timeoutMs, deadline: performance.now() + timeoutMs };
    const feed: ScriptFeed = async (send, turn) => {
      const { roots } = await encodeGraph(
        [res.headers, res.body, req, env],
        (ops) => send({ kind: "ops", ops } satisfies TestWorkerFeedMessage),
        turn,
      );
      send({ kind: "end", roots } satisfies TestWorkerFeedMessage);
    };
    const assertionChunks: AssertionResult[][] = [];
    const assertionsBudget = createMeter("Assertion results");
    const result = await runScriptWorker(workerThreads, entry, input, undefined, feed, (frame) => {
      if (!(frame instanceof Uint8Array)) throw new TypeError("Invalid collection script assertion frame");
      assertionsBudget.spend(frame.byteLength);
      assertionChunks.push(decodeAssertionFrame(frame));
    });
    // Only publish assertions after the result and a clean worker exit within the deadline.
    for (const chunk of assertionChunks) assertionResults.push(...chunk);
    return result.error ? { error: result.error } : {};
  } catch (error) {
    const message = boundedTestError(`Test script failed: ${scriptErrorMessage(error)}`);
    assertionResults.push({ name: "script execution", passed: false, error: message });
    return { error: { message } };
  }
}
