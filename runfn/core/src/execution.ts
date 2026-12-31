import { Buffer } from "node:buffer";
import { addAbortListener } from "node:events";
import { types } from "node:util";
import { providerError, RunFnError } from "./errors.js";
import { validateWorkspacePath } from "./files.js";
import { readOptions } from "./input.js";
import { checkedStringMap, ownValue, secretMatcher, type SecretCheck } from "./secrets.js";
import type { AdapterExecOptions } from "./types.js";

const DEFAULT_MAX_BUFFER_BYTES = 1_048_576;
const CANCEL_GRACE_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;

export type ExecCommand = string | readonly string[];

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxBufferBytes?: number;
  readonly signal?: AbortSignal;
  /** Execution callbacks are synchronous. Throwing cancels execution. */
  readonly onStart?: () => void;
  readonly onStdout?: (text: string) => void;
  readonly onStderr?: (text: string) => void;
}

export type ExecResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly durationMs: number;
} & (
  | { readonly reason: "exited"; readonly exitCode: number }
  | { readonly reason: "timeout" | "aborted"; readonly exitCode: null }
);

export interface ExecutionContext {
  maxExecMs: number;
  leaseLost?: AbortSignal;
  containsSecret: SecretCheck;
  outputSecrets?(): SecretCheck;
  /** Provide credential-safe streams and resolve only after confirming command cleanup. */
  exec(options: AdapterExecOptions): Promise<{ exitCode: number }>;
  /** Stop this allocation with a bounded, verified stop. */
  stop(): Promise<void>;
}

export function checkedArgs(input: readonly string[], containsSecret: (value: string) => boolean): string[] {
  if (!Array.isArray(input) || types.isProxy(input) || input.length === 0) {
    throw new RunFnError("INVALID_INPUT");
  }
  const args: string[] = [];
  for (let index = 0; index < input.length; index++) {
    const arg = ownValue(input, index);
    if (typeof arg !== "string" || (index === 0 && !arg) || arg.includes("\0") || containsSecret(arg)) {
      throw new RunFnError("INVALID_INPUT");
    }
    args.push(arg);
  }
  return args;
}

/** Quote an argv vector for adapters that accept a POSIX shell command string. */
export function quoteArgs(args: readonly string[]): string {
  return checkedArgs(args, () => false).map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
}

export function checkedWorkdir(cwd: unknown, containsSecret: SecretCheck): string {
  if (typeof cwd === "string" && containsSecret(cwd)) throw new RunFnError("INVALID_INPUT");
  return cwd === "." ? cwd : validateWorkspacePath(cwd);
}

export function checkedEnvironment(env: unknown, containsSecret: SecretCheck): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  const environment = checkedStringMap(env, containsSecret);
  if (!environment || Object.entries(environment).some(([name, value]) =>
    !/^[A-Za-z_]/.test(name) || /[^A-Za-z0-9_]/.test(name) || value.includes("\0")
  )) {
    throw new RunFnError("INVALID_INPUT");
  }
  return environment;
}

function outputFilter() {
  let pending = "";
  let releasedTail = "";
  let unsafe = false;
  return (chunk: string, check: SecretCheck, end: boolean, redact = false) => {
    const raw = pending + chunk;
    const combined = redact ? check.replaceOutput?.(raw) ?? raw : raw;
    // The released tail can start inside an escape and shift the decoding. The pending text starts at a whole one.
    if (unsafe || check(releasedTail + combined, true) || (/[\\%]/.test(releasedTail) && check(combined, true))) {
      unsafe = true;
      throw new RunFnError("PROVIDER_UNAVAILABLE", { mayHaveRun: true });
    }
    let cutoff: number;
    try {
      cutoff = end ? combined.length : combined.length - (check.pendingOutput?.(combined) ?? 0);
    } catch {
      unsafe = true;
      throw new RunFnError("PROVIDER_UNAVAILABLE", { mayHaveRun: true });
    }
    // A provider can split a surrogate pair across text events. Encode it only once both halves arrive.
    if (!end && /[\uD800-\uDBFF]/.test(combined.charAt(cutoff - 1))) cutoff--;
    pending = combined.slice(cutoff);
    const ready = combined.slice(0, cutoff);
    // Keep alignment context for a base64 field whose safe prefix was emitted earlier.
    releasedTail = (releasedTail + ready).slice(-12);
    return ready;
  };
}

/** Use core's credential matching at provider text boundaries before returning data to a caller. */
export function protectAdapterText(secrets: readonly string[]) {
  const contains = secretMatcher(secrets.filter(Boolean));
  return {
    contains: (value: string) => contains(value),
    error: (error: unknown) => providerError(error, contains),
    output({ replaceKnown = false } = {}) {
      const filter = outputFilter();
      return (chunk: string, end = false) => filter(chunk, contains, end, replaceKnown);
    },
  };
}

function captureStream(maxBytes: number) {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let text = "";
  let remaining = maxBytes;
  let truncated = false;

  return {
    get text() { return text; },
    get truncated() { return truncated; },
    decode: (bytes?: Uint8Array) => decoder.decode(bytes, { stream: bytes !== undefined }),
    release: outputFilter(),
    capture(chunk: string) {
      if (!chunk || truncated) return;
      const size = Buffer.byteLength(chunk);
      if (size <= remaining) {
        text += chunk;
        remaining -= size;
        return;
      }
      let end = 0;
      for (const character of chunk) {
        const size = Buffer.byteLength(character);
        if (size > remaining) break;
        remaining -= size;
        end += character.length;
      }
      text += chunk.slice(0, end);
      truncated = true;
    },
  };
}

const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;

function isAbortSignal(signal: unknown): signal is AbortSignal {
  try {
    return !types.isProxy(signal) && typeof signalAborted.call(signal) === "boolean";
  } catch {
    return false;
  }
}

type Cancellation = "timeout" | "aborted" | "callback" | "unsafeOutput";

export async function execute(context: ExecutionContext, command: ExecCommand, options: ExecOptions): Promise<ExecResult> {
  const startedAt = performance.now();
  const {
    cwd, env, timeoutMs, maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES, signal: callerSignal, onStart, onStdout, onStderr,
  } = readOptions(options);
  const { maxExecMs } = context;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 ||
      !Number.isSafeInteger(maxExecMs) || maxExecMs <= 0 ||
      !Number.isSafeInteger(maxBufferBytes) || maxBufferBytes < 0 ||
      (callerSignal !== undefined && !isAbortSignal(callerSignal)) ||
      [onStart, onStdout, onStderr].some((callback) => callback !== undefined && typeof callback !== "function")) {
    throw new RunFnError("INVALID_INPUT");
  }
  if (timeoutMs > maxExecMs) throw new RunFnError("UNSUPPORTED");
  const containsSecret = (value: string) => context.containsSecret(value);

  if (typeof command === "string" && (!command || command.includes("\0") || containsSecret(command))) {
    throw new RunFnError("INVALID_INPUT");
  }
  const checkedCommand = typeof command === "string" ? command : checkedArgs(command, containsSecret);
  const workdir = cwd === undefined ? undefined : checkedWorkdir(cwd, containsSecret);
  const environment = checkedEnvironment(env, containsSecret);
  const { leaseLost } = context;
  const signal = callerSignal && leaseLost ? AbortSignal.any([callerSignal, leaseLost]) : callerSignal ?? leaseLost;
  const durationMs = () => Math.floor(performance.now() - startedAt);
  if (signal?.aborted) {
    return { reason: "aborted", exitCode: null, stdout: "", stderr: "", truncated: false, durationMs: durationMs() };
  }

  const controller = new AbortController();
  const stdout = captureStream(maxBufferBytes);
  const stderr = captureStream(maxBufferBytes);
  let started = false;
  let receivedOutput = false;
  let closed = false;
  let cancellation: Cancellation | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let endGrace!: () => void;
  const grace = new Promise<undefined>((resolve) => { endGrace = () => resolve(undefined); });

  function cancel(reason: Cancellation) {
    if (cancellation || closed) return;
    cancellation = reason;
    graceTimer = setTimeout(endGrace, CANCEL_GRACE_MS);
    controller.abort();
  }

  const deadline = performance.now() + timeoutMs;
  function setDeadlineTimer() {
    const remaining = deadline - performance.now();
    if (remaining <= 0) cancel("timeout");
    else timeout = setTimeout(setDeadlineTimer, Math.min(Math.ceil(remaining), MAX_TIMER_MS));
  }

  const callbackError = () => new Error("RunFn execution callback failed.");
  let flushCallbackFailed = false;
  function callCallback<Args extends unknown[]>(callback: ((...args: Args) => void) | undefined, ...args: Args) {
    try {
      const result = callback?.(...args);
      if (result !== undefined) void Promise.resolve(result).catch(() => {
        if (closed) flushCallbackFailed = true;
        else cancel("callback");
      });
    } catch {
      if (closed) throw callbackError();
      cancel("callback");
    }
  }

  function deliver(
    stream: ReturnType<typeof captureStream>,
    callback: ((text: string) => void) | undefined,
    bytes?: Uint8Array,
  ) {
    if (bytes !== undefined) {
      if (closed || cancellation) return;
      if (performance.now() >= deadline) {
        cancel("timeout");
        return;
      }
    }
    let text: string;
    try {
      text = stream.decode(bytes);
      if (!text && bytes !== undefined) return;
      if (text) receivedOutput = true;
      text = stream.release(text, context.outputSecrets?.() ?? context.containsSecret, bytes === undefined);
      if (!text) return;
      stream.capture(text);
    } catch {
      if (closed) throw new RunFnError("PROVIDER_UNAVAILABLE", { mayHaveRun: true });
      cancel("unsafeOutput");
      return;
    }
    callCallback(callback, text);
  }

  const subscription = signal && addAbortListener(signal, () => cancel("aborted"));
  let outcome: { exitCode: number } | { error: unknown } | undefined;
  const unknown = () => new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
  try {
    timeout = setTimeout(setDeadlineTimer, Math.min(timeoutMs, MAX_TIMER_MS));
    const completion = (async () => {
      try {
        const response = await context.exec({
          command: checkedCommand,
          cwd: workdir,
          env: environment,
          timeoutMs,
          signal: controller.signal,
          onStart() {
            if (closed || cancellation || started) return;
            started = true;
            if (performance.now() >= deadline) {
              cancel("timeout");
              return;
            }
            callCallback(onStart);
          },
          onStdout: (bytes) => deliver(stdout, onStdout, bytes),
          onStderr: (bytes) => deliver(stderr, onStderr, bytes),
        });
        const exitCode = ownValue(response, "exitCode");
        if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)) throw unknown();
        if (performance.now() >= deadline) cancellation ??= "timeout";
        return { exitCode };
      } catch (error) {
        if (performance.now() >= deadline) cancel("timeout");
        return { error };
      }
    })();
    outcome = await Promise.race([completion, grace]);
  } finally {
    closed = true;
    clearTimeout(timeout);
    clearTimeout(graceTimer);
    subscription?.[Symbol.dispose]();
  }

  if (cancellation && (!outcome || "error" in outcome)) {
    try {
      await context.stop();
    } catch {
      throw unknown();
    }
  }

  if (cancellation === "callback") throw callbackError();
  if (cancellation === "unsafeOutput") throw new RunFnError("PROVIDER_UNAVAILABLE", { mayHaveRun: true });
  deliver(stdout, onStdout);
  deliver(stderr, onStderr);
  // Observe immediately rejected flush callbacks without waiting for callback work to finish.
  await Promise.resolve();
  if (flushCallbackFailed) throw callbackError();
  if (containsSecret(stdout.text) || containsSecret(stderr.text)) {
    throw new RunFnError("PROVIDER_UNAVAILABLE", { mayHaveRun: true });
  }
  const result = {
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.truncated || stderr.truncated,
    durationMs: durationMs(),
  };
  if (cancellation) return { ...result, reason: cancellation, exitCode: null };
  if (!outcome) throw unknown();
  if ("error" in outcome) {
    const error = providerError(outcome.error, containsSecret);
    if (!started && !receivedOutput && !error.mayHaveRun) throw error;
    if (error.code === "MACHINE_LOST") throw new RunFnError(error.code, { ...error, mayHaveRun: true });
    throw unknown();
  }
  return { ...result, reason: "exited", exitCode: outcome.exitCode };
}
