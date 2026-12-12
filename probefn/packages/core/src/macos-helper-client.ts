import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import type { ErrorCode } from '@probefn/contracts/errors';
import { createProbefnError } from '@probefn/contracts/errors';
import type { JsonObject } from '@probefn/contracts/envelopes';

/** Helper protocol version this client speaks (macos-helper/PROTOCOL.md). */
export const MACOS_HELPER_PROTOCOL_VERSION = 1;

const DEFAULT_REQUEST_TIMEOUT_MS = 35_000;
/** A launch or screenshot may take 30 s inside the helper; leave room for its own answer. */
const MAX_RESPONSE_LINE_BYTES = 64 * 1024 * 1024;
const WAIT_GRACE_MS = 10_000;
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const MAX_REQUEST_LINE_BYTES = 1_048_576;
const SHUTDOWN_GRACE_MS = 2_000;
/** Error codes of macos-helper/PROTOCOL.md; any other code a helper sends is reported as `unknown`. */
const KNOWN_HELPER_CODES = new Set(['action_failed', 'app_not_found', 'app_not_running', 'app_terminated', 'element_not_found', 'invalid_request', 'malformed_json', 'no_session', 'permission_denied', 'timeout', 'unknown_type', 'backend_failure', 'line_too_long']);

export interface MacosHelperClientOptions {
  helperPath: string;
  /** Arguments placed before the protocol (for example a script path when the helper is `node`). */
  helperArgs?: string[];
  /** Per-request limit in milliseconds; `wait` requests extend it by their own timeout. */
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface MacosHelperRequest {
  type: string;
  [field: string]: unknown;
}

interface Pending {
  id: string;
  type: string;
  resolve: (result: JsonObject) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

/**
 * Drives `probefn-macos-helper` over its JSON line protocol, one request at a time.
 * Every failure is a ProbefnError: a helper that cannot start, crashes, stops answering
 * or breaks the protocol, and every error code the helper itself reports.
 */
export class MacosHelperClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private pending: Pending | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private chunks: Buffer[] = [];
  private chunkBytes = 0;
  private starting: Promise<void> | undefined;
  private exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  private startFailure: unknown;
  private stderrTail = '';

  public constructor(private readonly options: MacosHelperClientOptions) {}

  public start(): Promise<void> {
    if (this.child) return this.starting ?? Promise.resolve();
    this.exited = undefined;
    this.startFailure = undefined;
    this.stderrTail = '';
    this.chunks = [];
    this.chunkBytes = 0;
    this.starting = this.spawnAndHandshake();
    return this.starting;
  }

  private async spawnAndHandshake(): Promise<void> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.options.helperPath, this.options.helperArgs ?? [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.options.env ?? process.env,
      });
    } catch (error) {
      throw this.unavailable(`The macOS helper could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.child = child;
    child.stdout.on('data', chunk => this.onStdout(chunk));
    child.stderr.on('data', chunk => { this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-2000); });
    child.stdin.on('error', () => { /* a dead helper is reported through exit */ });
    child.on('error', error => { if (this.child !== child) return; this.startFailure = error; this.onGone(); });
    child.on('exit', (code, signal) => { if (this.child !== child) return; this.exited = { code, signal }; this.onGone(); });
    const ready = await this.send({ type: 'ping' });
    this.starting = undefined;
    const protocol = ready.protocol;
    if (protocol !== MACOS_HELPER_PROTOCOL_VERSION) {
      // Stop it directly: a queued request must not delay (or be ahead of) this cleanup.
      this.child = undefined;
      child.kill('SIGKILL');
      throw createProbefnError({
        code: 'E_MACOS_HELPER_UNAVAILABLE',
        message: `macOS helper speaks protocol ${typeof protocol === 'number' && Number.isInteger(protocol) ? protocol : 'an unrecognized version'}; this client needs ${MACOS_HELPER_PROTOCOL_VERSION}.`,
        retryable: false,
        details: { helperPath: this.options.helperPath },
      });
    }
  }

  /** Sends one request and returns its `result`. Requests are answered in order, one at a time. */
  public request(request: MacosHelperRequest): Promise<JsonObject> {
    // The handshake owns the pipe until the protocol is negotiated.
    const run = this.queue.then(async () => { await this.starting; return this.send(request); });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Asks the helper to end, then stops it if it does not. Never throws. */
  public async close(): Promise<void> {
    // Let a handshake in flight finish first, so shutdown cannot take its place.
    await this.starting?.catch(() => undefined);
    const child = this.child;
    if (!child) return;
    // A helper that never started has nothing to stop and will never emit `exit`.
    if (!this.startFailure && !this.exited) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.request({ type: 'shutdown' }).catch(() => undefined),
        new Promise(resolve => { timer = setTimeout(resolve, SHUTDOWN_GRACE_MS); }),
      ]);
      clearTimeout(timer);
      if (!this.exited) {
        child.stdin.end();
        await new Promise<void>(resolve => {
          const term = setTimeout(() => { child.kill('SIGTERM'); }, SHUTDOWN_GRACE_MS);
          const hard = setTimeout(() => { child.kill('SIGKILL'); }, SHUTDOWN_GRACE_MS * 3);
          const done = () => { clearTimeout(term); clearTimeout(hard); resolve(); };
          child.once('exit', done);
          if (this.exited) done();
        });
      }
    }
    this.child = undefined;
  }

  private send(request: MacosHelperRequest): Promise<JsonObject> {
    const child = this.child;
    if (!child) return Promise.reject(this.unavailable('The macOS helper is not running.'));
    if (this.exited || this.startFailure) return Promise.reject(this.goneError(request.type));
    const id = String(this.nextId++);
    const line = `${JSON.stringify({ ...request, id })}\n`;
    // The helper's limit excludes the terminating newline.
    if (Buffer.byteLength(line, 'utf8') - 1 > MAX_REQUEST_LINE_BYTES) {
      return Promise.reject(createProbefnError({
        code: 'E_CONFIG_INVALID',
        message: `The ${request.type} request is larger than the helper's ${MAX_REQUEST_LINE_BYTES}-byte line limit.`,
        retryable: false,
        details: { request: request.type },
      }));
    }
    const waitMs = request.type === 'wait'
      ? (typeof request.timeoutMs === 'number' ? request.timeoutMs : DEFAULT_WAIT_TIMEOUT_MS) + WAIT_GRACE_MS
      : 0;
    const limit = Math.max(this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, waitMs);
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        reject(createProbefnError({
          code: 'E_MACOS_HELPER_TIMEOUT',
          message: `The macOS helper did not answer ${request.type} within ${limit} ms.`,
          retryable: true,
          details: { request: request.type, timeoutMs: limit },
        }));
        // An unanswered helper cannot be trusted with the next request.
        child.kill('SIGKILL');
      }, limit);
      this.pending = { id, type: request.type, resolve, reject, timer };
      child.stdin.write(line, error => {
        if (error && this.pending?.id === id) this.settle(this.goneError(request.type));
      });
    });
  }

  private onStdout(chunk: Buffer): void {
    // Search only the new chunk for a newline; join the pieces once a whole line has arrived.
    let rest = chunk;
    for (;;) {
      const newline = rest.indexOf(0x0a);
      if (newline < 0) break;
      if (this.chunkBytes + newline > MAX_RESPONSE_LINE_BYTES) return this.protocolFailure('a response line exceeded the size limit');
      this.chunks.push(rest.subarray(0, newline));
      const line = Buffer.concat(this.chunks).toString('utf8').trim();
      this.chunks = [];
      this.chunkBytes = 0;
      rest = rest.subarray(newline + 1);
      if (line) this.onLine(line);
    }
    if (rest.length > 0) { this.chunks.push(rest); this.chunkBytes += rest.length; }
    if (this.chunkBytes > MAX_RESPONSE_LINE_BYTES) this.protocolFailure('a response line exceeded the size limit');
  }

  private onLine(line: string): void {
    const pending = this.pending;
    if (!pending) return this.protocolFailure('the helper sent a line nobody asked for');
    let message: unknown;
    try { message = JSON.parse(line); } catch { return this.protocolFailure('the helper sent a line that is not JSON'); }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return this.protocolFailure('the helper sent a line that is not an object');
    const response = message as { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
    if (response.id !== pending.id) return this.protocolFailure('the helper answered a different request');
    if (response.ok !== true && response.ok !== false) return this.protocolFailure('a response had no boolean ok');
    if (response.ok === true && 'error' in response) return this.protocolFailure('a success response also carried an error');
    if (response.ok === true) {
      const result = response.result;
      if (typeof result !== 'object' || result === null || Array.isArray(result)) return this.protocolFailure('a success response had no result object');
      this.settle(undefined, result as JsonObject);
      return;
    }
    if ('result' in response) return this.protocolFailure('a failure response also carried a result');
    const error = typeof response.error === 'object' && response.error !== null ? response.error as { code?: unknown; message?: unknown } : {};
    if (typeof error.code !== 'string' || typeof error.message !== 'string') return this.protocolFailure('a failure response had no code and message');
    const helperCode = error.code;
    const helperMessage = error.message;
    this.settle(this.helperError(pending.type, helperCode, helperMessage));
  }

  private helperError(requestType: string, helperCode: string, helperMessage: string) {
    const mapping: Record<string, ErrorCode> = {
      element_not_found: 'E_ACTION_TARGET_NOT_FOUND',
      timeout: 'E_ACTION_SETTLE_TIMEOUT',
      permission_denied: 'E_MACOS_PERMISSION_DENIED',
    };
    return createProbefnError({
      code: (Object.hasOwn(mapping, helperCode) ? mapping[helperCode] : undefined) ?? 'E_MACOS_ACTION_FAILED',
      message: `macOS helper ${requestType} failed (${KNOWN_HELPER_CODES.has(helperCode) ? helperCode : 'unknown'}): ${helperMessage}`,
      retryable: helperCode === 'timeout' || helperCode === 'action_failed',
      details: { request: requestType, helperCode: KNOWN_HELPER_CODES.has(helperCode) ? helperCode : 'unknown' },
    });
  }

  private protocolFailure(reason: string): void {
    const pending = this.pending;
    const request = pending?.type ?? 'unknown';
    this.settle(createProbefnError({
      code: 'E_MACOS_HELPER_CRASHED',
      message: `The macOS helper broke the line protocol: ${reason}.`,
      retryable: false,
      details: { request, reason },
    }));
    this.child?.kill('SIGKILL');
  }

  private onGone(): void {
    if (this.pending) this.settle(this.goneError(this.pending.type));
  }

  private goneError(request: string) {
    const failure = this.startFailure;
    if (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      return this.unavailable(`The macOS helper could not start: ${message}`);
    }
    const exit = this.exited;
    return createProbefnError({
      code: 'E_MACOS_HELPER_CRASHED',
      message: `The macOS helper exited${exit?.signal ? ` on ${exit.signal}` : exit?.code !== undefined && exit?.code !== null ? ` with code ${exit.code}` : ''} during ${request}.`,
      retryable: false,
      details: {
        request,
        exitCode: exit?.code ?? null,
        signal: exit?.signal ?? null,
        ...(this.stderrTail ? { stderr: this.stderrTail } : {}),
      },
    });
  }

  private unavailable(message: string) {
    return createProbefnError({
      code: 'E_MACOS_HELPER_UNAVAILABLE',
      message,
      retryable: false,
      details: { helperPath: this.options.helperPath },
    });
  }

  private settle(error?: unknown, result?: JsonObject): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    if (error) pending.reject(error); else pending.resolve(result ?? {});
  }
}
