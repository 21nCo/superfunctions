/**
 * HTTP sink for batched, bounded log transport
 */

import type { LogEvent, PipelineStage, Sink } from "../types.js";
import { beforeUnloadFlushDone } from "../browser/error-capture.js";
import { ignoreRejection, isSensitiveKey, redactSecFn, setOwn, toError, type RedactionOptions } from "../pipeline/redact.js";
import { sanitizeEvent, validateAndSerialize } from "../validation.js";
import { IndexedDbQueue, type StoredEvent } from "./indexeddb-queue.js";

/** Request passed to the fetch implementation */
export interface HttpSinkRequest {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
  keepalive?: boolean;
  /** Always "manual": a redirect is a failed delivery, never followed */
  redirect: "manual";
  /** Set with offlineBuffer "indexeddb": stored events never travel with a browser session's cookies */
  credentials?: "omit";
}

/** Response fields used by the sink */
export interface HttpSinkResponse {
  ok: boolean;
  status: number;
  statusText?: string;
  type?: string;
  /** Never read: the sink cancels it so the connection is released */
  body?: { cancel?(): Promise<void> } | null;
}

/** Minimal fetch contract used by the sink */
export type HttpSinkFetch = (url: string, init: HttpSinkRequest) => Promise<HttpSinkResponse>;

/** Why events were dropped instead of delivered */
export type HttpSinkDropReason =
  | "queue_full"
  | "delivery_failed"
  | "closed"
  | "redaction_failed";

/**
 * HTTP sink options
 */
export interface HttpSinkOptions {
  /** Target http(s) URL for log ingestion; must not embed credentials */
  url: string;

  /** Events per request; a full batch is sent immediately (default: 50) */
  batch?: number;

  /** Flush interval in milliseconds for partial batches (default: 1000) */
  flushIntervalMs?: number;

  /** Per-attempt request timeout in milliseconds, above 0 (default: 3000) */
  timeoutMs?: number;

  /** Additional headers */
  headers?: Record<string, string>;

  /**
   * Authentication: the token is sent as `Authorization: Bearer <token>`, or
   * as the value of `secretHeader` when that is set.
   */
  auth?: {
    token?: string;
    secretHeader?: string;
  };

  /**
   * Retry configuration for network errors, timeouts, 408, 429 and 5xx.
   * Redirects are not followed and fail the batch without a retry.
   */
  retry?: {
    /** Total attempts per batch (default: 5) */
    attempts?: number;
    /** Base backoff, doubled per attempt (default: 200) */
    backoffMs?: number;
  };

  /**
   * Where undelivered events wait (default: "memory"). "indexeddb" stores
   * them in the browser before sending, so they survive a page load, and
   * throws when IndexedDB is not available. Delivery is then at least once,
   * requests carry no cookies, and the promise returned by the sink call
   * rejects when its events could not be stored.
   */
  offlineBuffer?: "memory" | "indexeddb";

  /**
   * Names the stored queue; it is stored as is, so never use a secret.
   * Required with "indexeddb" when the sink has auth, headers or a url with a
   * query or fragment. Use one per account, so that no event is sent with
   * another account's credentials.
   */
  offlineKey?: string;

  /**
   * With "indexeddb": the statuses by which this collector says that it will
   * never accept the event it was sent, whatever is changed around it. Such an
   * event is dropped. Without this (default: none) a refused event stays
   * stored, as a proxy can answer the same for reasons that pass.
   */
  permanentRejections?: Array<400 | 413 | 422>;

  /** Maximum queued events; the oldest are dropped beyond it (default: 5000) */
  maxQueue?: number;

  /**
   * Extra redaction options. Every event is made JSON-safe, redacted (every
   * field, keys included) and size-bounded before it is queued; this cannot
   * be disabled.
   */
  redact?: RedactionOptions;

  /** fetch implementation (default: globalThis.fetch, resolved per request) */
  fetch?: HttpSinkFetch;

  /** Receives delivery failures (default: console.error) */
  onError?: (error: Error) => void;

  /** Receives the number of events dropped and why */
  onDrop?: (count: number, reason: HttpSinkDropReason) => void;
}

/** Delivery counters */
export interface HttpSinkStats {
  /** Events waiting in the queue, stored ones included */
  queued: number;
  /** Events in the requests being sent */
  inFlight: number;
  /** Events accepted by the collector */
  sent: number;
  /**
   * Events dropped (queue overflow, failed delivery, closed sink, redaction
   * failure). Events that could not be stored are not included: the promise of
   * their sink call rejected.
   */
  dropped: number;
  /** The same events by reason; every reason is always present */
  droppedByReason: Record<HttpSinkDropReason, number>;
  /** Batches that failed after all attempts */
  failedBatches: number;
}

/** Sink returned by sinkHttp */
export interface HttpSink extends Sink {
  /**
   * Send or drop every event accepted before the call; never rejects. On a hidden
   * browser page or during a pending beforeunload hook, the memory queue flushes
   * only what fits in keepalive requests and resolves with the rest still queued. With
   * offlineBuffer "indexeddb" it rejects when events could not be stored, sent
   * or removed after sending; stored events stay stored.
   */
  flush(): Promise<void>;
  /**
   * Stop accepting events, then flush everything accepted. Rejects only when
   * flush() does; the stored queue then stays open and close() can be retried.
   */
  close(): Promise<void>;
  /** Snapshot of the delivery counters */
  stats(): HttpSinkStats;
}

/**
 * `refusal`: the status, when it can be about the events sent. `diagnostic`:
 * only events that the sink's own callbacks logged were affected.
 */
type DeliveryFailure = { error: Error; refusal?: number; diagnostic?: boolean };
/** Which stored events failed: those with these `ids`, and all from the id `unread` on, which could not be read */
type StoredFailure = DeliveryFailure & { ids: number[]; unread: number };
/**
 * A flush() that runs. It covers the events accepted up to `position` (counted
 * by `toStore`): those stored before the call, and those in `written`, the ids
 * written during it. `failures` are the failed deliveries during the call.
 */
type StoredFlush = { position: number; written: Set<number>; failures: StoredFailure[] };
/**
 * An event of the memory queue: its place among the accepted events, and its UTF-8 size
 * once measured. `done`: sent or dropped. `keep`: under way at a handover, so it is queued
 * again if that fails; false once it was.
 */
type MemoryEvent = { event: LogEvent; position: number; bytes?: number; done?: boolean; keep?: boolean; retry?: MemoryRetry };
type MemoryRetry = { index: number; at: number; failure: DeliveryFailure };
type AttemptResult = { kind: "sent" } | ({ kind: "retry" | "fail" } & DeliveryFailure);

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new Error(`sinkHttp: ${name} must be a positive integer`);
  }
  return resolved;
}

function nonNegative(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved < 0) {
    throw new Error(`sinkHttp: ${name} must be a non-negative number`);
  }
  return resolved;
}

function positive(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new Error(`sinkHttp: ${name} must be a positive number`);
  }
  return resolved;
}

function validateUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("sinkHttp: url must be an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("sinkHttp: url must be an absolute http(s) URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("sinkHttp: url must not contain credentials; use auth.token");
  }
}

// Tells collectors apart that differ in the query only (`?project=a`). The
// query is hashed, as it can hold a secret under any name, and as it is sent:
// a collector may read `a+b` and `a%20b` as different values.
function queryFingerprint(query: string): string {
  // Two FNV-1a hashes with different offsets
  const hash = (offset: number) =>
    encoder.encode(query).reduce((sum, byte) => Math.imul(sum ^ byte, 0x01000193) >>> 0, offset).toString(16);
  return `${hash(0x811c9dc5)}-${hash(0x9747b28c)}`;
}

// Opened on first use, so constructing a sink performs no I/O.
function openStoredQueue(options: HttpSinkOptions, maxQueue: number): IndexedDbQueue {
  if (typeof indexedDB === "undefined") {
    throw new Error('sinkHttp: offlineBuffer "indexeddb" requires IndexedDB support');
  }
  const { auth, headers, offlineKey } = options;
  const { origin, pathname, search, searchParams, hash, href } = new URL(options.url);
  const mayHoldSecret = auth?.token || auth?.secretHeader || Object.keys(headers ?? {}).length > 0 || search || hash;
  if (mayHoldSecret && !offlineKey) {
    throw new Error(
      'sinkHttp: offlineBuffer "indexeddb" with auth, headers or a url query requires a non-secret offlineKey'
    );
  }
  // Such a value may be a secret, which must not reach the queue name, or may
  // select the destination, which must. Neither can be assumed.
  for (const name of searchParams.keys()) {
    if (isSensitiveKey(name, options.redact?.keys)) {
      throw new Error(
        `sinkHttp: offlineBuffer "indexeddb" cannot tell whether url parameter ${JSON.stringify(name)} is a secret; ` +
          "send it in auth or headers, or add it in options.fetch and name the destination in offlineKey"
      );
    }
  }
  // Not `search`, which is empty for a url that ends in "?".
  const query = href.split("#")[0].slice((origin + pathname).length);
  const destination = origin + pathname + (query ? `?${queryFingerprint(query)}` : "");
  return new IndexedDbQueue(JSON.stringify([destination, offlineKey || null]), maxQueue);
}

type Timer = ReturnType<typeof setTimeout>;

function unref(timer: Timer): void {
  (timer as { unref?: () => void }).unref?.();
}

function ref(timer: Timer): void {
  (timer as { ref?: () => void }).ref?.();
}

const encoder = new TextEncoder();

// Browsers reject a keepalive request when the bodies of all open ones come to
// over 64 KiB, so every sink on the page shares this limit.
const KEEPALIVE_MAX_BYTES = 60_000;
let keepaliveBytes = 0;
const EMPTY_BODY_BYTES = '{"events":[]}'.length;

// Pause after a failed delivery of stored events, which are kept and retried.
const STORED_RETRY_MS = 30_000;

// Events refused in a row, with none accepted between, before a delivery stops.
const MAX_REFUSALS = 10;

// These can describe the events sent, or the request as such: a proxy answers
// the same to headers it finds too large. Other failures (credentials,
// routing, an outage) are never about single events.
const REFUSAL_STATUSES = [400, 413, 422];

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isRedirect(response: { status: number; type?: string }): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

// Only the status is used. An unread body keeps its connection (and stream)
// open for as long as the collector holds it, so it is cancelled at once.
function release(response: HttpSinkResponse | undefined): void {
  try {
    const cancelled = response?.body?.cancel?.();
    if (cancelled && typeof cancelled.then === "function") cancelled.then(undefined, () => {});
  } catch {
    // A locked or already closed body needs no release.
  }
}

/**
 * Create an HTTP sink. Constructing it performs no I/O; events are redacted,
 * queued (bounded by maxQueue) and posted as `{"events": [...]}` in batches.
 * Calling the sink never throws and never waits for the network.
 */
export function sinkHttp(options: HttpSinkOptions): HttpSink {
  const { url, headers = {}, auth } = options;
  validateUrl(url);
  const batchSize = positiveInteger(options.batch, 50, "batch");
  const maxQueue = positiveInteger(options.maxQueue, 5000, "maxQueue");
  const attempts = positiveInteger(options.retry?.attempts, 5, "retry.attempts");
  const backoffMs = nonNegative(options.retry?.backoffMs, 200, "retry.backoffMs");
  const flushIntervalMs = nonNegative(options.flushIntervalMs, 1000, "flushIntervalMs");
  // A zero timeout would fail every attempt and drop every batch.
  const timeoutMs = positive(options.timeoutMs, 3000, "timeoutMs");
  const declared: number[] = options.permanentRejections ?? [];
  const invalidRejections = "sinkHttp: permanentRejections may only list 400, 413 and 422";
  if (!Array.isArray(declared)) throw new Error(invalidRejections);
  // Copy by index so validation and delivery use the same statuses even if the caller supplies a custom iterator.
  const permanentRejections: number[] = [];
  const rejectionCount = declared.length;
  for (let index = 0; index < rejectionCount; index += 1) {
    const status = declared[index];
    if (!REFUSAL_STATUSES.includes(status)) throw new Error(invalidRejections);
    permanentRejections.push(status);
  }
  const stored = options.offlineBuffer === "indexeddb" ? openStoredQueue(options, maxQueue) : null;
  const redact: PipelineStage = redactSecFn(options.redact);
  // What is sent is exactly what was redacted: JSON-safe values first, so
  // serialization cannot add text (toJSON, bigint), then size-bounded.
  const prepare = (event: LogEvent): LogEvent | null => {
    const redacted = redact(sanitizeEvent(event));
    return redacted ? validateAndSerialize(redacted).event : null;
  };
  const onError =
    options.onError ??
    ((error: Error) => {
      console.error("[logfn http-sink error]", error);
    });

  // Sources apply in order, never pre-merged; each name drops every earlier spelling (names are case-insensitive).
  const requestHeaders: Record<string, string> = {};
  const credential = auth?.token ? { [auth.secretHeader || "Authorization"]: auth.secretHeader ? auth.token : `Bearer ${auth.token}` } : {};
  for (const [name, value] of [{ "Content-Type": "application/json" }, headers, credential].flatMap((source) => Object.entries(source))) {
    for (const key of Object.keys(requestHeaders)) if (key.toLowerCase() === name.toLowerCase()) delete requestHeaders[key];
    setOwn(requestHeaders, name, value);
  }

  let queue: MemoryEvent[] = [];
  const counters = { sent: 0, dropped: 0, failedBatches: 0 };
  const droppedByReason: Record<HttpSinkDropReason, number> = { queue_full: 0, delivery_failed: 0, closed: 0, redaction_failed: 0 };
  let accepted = 0;
  // The running batch and the events actually carried by its current request
  let active: MemoryEvent[] = [];
  let activeRequest: { items: MemoryEvent[]; keepalive: boolean } | null = null;
  // Events in the open requests of handOver(), some of them also in `active`
  const handed = new Set<MemoryEvent>();
  // `accepted` at the last handOver()
  let offered = 0;
  // Set for a memory queue in a browser; stored events outlive the page and need no handover.
  const page = !stored && typeof window !== "undefined" && typeof document !== "undefined" ? window : undefined;
  let closed = false;
  let flushTimer: Timer | null = null;
  let draining: Promise<void> | null = null;
  let retryPaused = false;
  let endBackoff: (() => void) | undefined;
  let memoryRetryTimer: Timer | undefined;
  let waitingForUnload: Promise<void> | undefined;
  let deferredForUnload = false;
  // Background timers never keep a Node process alive, but while a caller
  // awaits flush() or close() the retry backoff and request timeout must.
  const deliveryTimers = new Set<Timer>();
  let holders = 0;

  function startTimer(callback: () => void, ms: number): Timer {
    const timer = setTimeout(() => {
      deliveryTimers.delete(timer);
      callback();
    }, ms);
    deliveryTimers.add(timer);
    if (holders === 0) unref(timer);
    return timer;
  }

  function stopTimer(timer: Timer | undefined): void {
    if (timer === undefined) return;
    clearTimeout(timer);
    deliveryTimers.delete(timer);
  }

  function hold(): () => void {
    holders += 1;
    if (holders === 1) deliveryTimers.forEach(ref);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holders -= 1;
      if (holders === 0) deliveryTimers.forEach(unref);
    };
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = startTimer(() => end(), ms);
      const end = () => {
        endBackoff = undefined;
        stopTimer(timer);
        resolve();
      };
      endBackoff = end;
    });
  }

  function safely(callback: () => unknown): void {
    try {
      ignoreRejection(callback());
    } catch {
      // Callbacks supplied by the caller must not break delivery.
    }
  }

  // onError and onDrop may log to this sink, which can fail or drop again (a
  // closed sink, a full queue). Such a nested error or drop is counted but
  // not reported to the callback that is running, so a callback is never
  // re-entered and one event cannot start a recursion.
  let reportingError = false;
  let reportingDrop = false;
  // Events accepted while onError, onDrop or the sink's own fetch call ran
  // (their diagnostics). A batch made only of them that fails or is dropped
  // later is counted, and its error goes to console.error, but neither
  // callback is called for it: otherwise a collector that always fails would
  // turn one event into an endless chain of requests and callbacks.
  const feedback = new WeakSet<LogEvent>();
  // Sending what fetch logged makes fetch log again, so a queue made only of
  // those events waits for the interval timer instead of draining at once.
  const fetchLogged = new WeakSet<LogEvent>();
  let callingFetch = false;

  function onlyFeedback(events: LogEvent[]): boolean {
    return events.length > 0 && events.every((event) => feedback.has(event));
  }

  function report(error: unknown, fromFeedback = false): void {
    if (fromFeedback) {
      safely(() => console.error("[logfn http-sink error]", toError(error)));
      return;
    }
    if (reportingError) return;
    reportingError = true;
    try {
      safely(() => onError(toError(error)));
    } finally {
      reportingError = false;
    }
  }

  function drop(count: number, reason: HttpSinkDropReason, fromFeedback = false): void {
    if (count <= 0) return;
    counters.dropped += count;
    droppedByReason[reason] += count;
    if (!options.onDrop || reportingDrop || fromFeedback) return;
    reportingDrop = true;
    try {
      safely(() => options.onDrop?.(count, reason));
    } finally {
      reportingDrop = false;
    }
  }

  // While the page is hidden, only close() starts ordinary requests from the
  // memory queue. Read each time: other listeners may run first.
  function parked(): boolean {
    return page !== undefined && !closed && typeof document !== "undefined" && document.visibilityState === "hidden";
  }

  function pendingUnload(): boolean {
    return !closed && page !== undefined && beforeUnloadFlushDone(page) !== undefined;
  }

  function deferForUnload(limit: number): boolean {
    // A pending hook can contain arbitrary caller code. Defer the ordinary
    // drain only while this sink's own keepalive handover still holds events.
    if (!pendingUnload() || !handoverPending(limit)) return false;
    deferredForUnload = true;
    return true;
  }

  function retryBlocked(items: MemoryEvent[]): boolean {
    if (retryPaused || parked()) return true;
    return pendingUnload() && items.some(({ keep }) => keep);
  }

  // `handover` is the size of a body for which handOver() took the room.
  async function attempt(items: MemoryEvent[], handover = 0): Promise<AttemptResult> {
    const requested = items.filter(({ done }) => !done);
    const body = JSON.stringify({ events: requested.map(({ event }) => event) });
    const fetchImpl: HttpSinkFetch =
      options.fetch ??
      ((target, init) => (globalThis.fetch as unknown as HttpSinkFetch)(target, init));
    if (!options.fetch && typeof globalThis.fetch !== "function") {
      keepaliveBytes -= handover;
      return { kind: "fail", error: new Error("fetch is not available; pass options.fetch") };
    }

    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    let timer: Timer | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = startTimer(() => {
        controller?.abort();
        reject(new Error(`timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    // Counted in UTF-8 bytes: a body of multibyte text is longer than its
    // string length, and a keepalive request over the limit always fails.
    const size = handover || (typeof window === "undefined" ? Infinity : encoder.encode(body).length);
    const keepalive = handover > 0 || size <= KEEPALIVE_MAX_BYTES - keepaliveBytes;
    // Taken before fetch is called, which may itself log to another sink.
    const reserved = keepalive ? size : 0;
    if (!handover) {
      keepaliveBytes += reserved;
      activeRequest = { items: requested, keepalive };
    }

    // Every response is released, also one that arrives after the timeout (a
    // fetch that ignores the abort signal). The async wrapper turns a fetch
    // that throws synchronously into a rejection.
    callingFetch = true;
    let request: Promise<HttpSinkResponse>;
    try {
      request = (async () =>
        fetchImpl(url, {
          method: "POST",
          headers: requestHeaders,
          body,
          signal: controller?.signal,
          redirect: "manual",
          // Cookies may belong to another account by the time events are sent.
          ...(stored ? { credentials: "omit" as const } : {}),
          ...(keepalive ? { keepalive } : {}),
        }))();
    } finally {
      callingFetch = false;
    }
    // A fetch that never settles keeps its bytes: later bodies may go without keepalive.
    const settled = () => {
      keepaliveBytes -= reserved;
    };
    request.then(settled, settled);
    request.then(release, () => {});

    try {
      const response = await Promise.race([request, timeout]);
      if (isRedirect(response)) {
        // Following could send the body and credentials to another origin.
        return {
          kind: "fail",
          error: new Error(`HTTP ${response.status}: redirects are not followed`),
        };
      }
      if (response.ok) return { kind: "sent" };
      const error = new Error(
        `HTTP ${response.status}${response.statusText ? `: ${response.statusText}` : ""}`
      );
      return {
        kind: isRetryableStatus(response.status) ? "retry" : "fail",
        error,
        ...(REFUSAL_STATUSES.includes(response.status) ? { refusal: response.status } : {}),
      };
    } catch (error) {
      return { kind: "retry", error: toError(error) };
    } finally {
      if (!handover) {
        activeRequest = null;
        progressed();
      }
      stopTimer(timer);
      // Ends whatever the attempt still holds (a timed-out request, a body
      // stream) on every outcome; a settled request is not affected.
      controller?.abort();
    }
  }

  async function deliver(items: MemoryEvent[], retry?: MemoryRetry): Promise<DeliveryFailure | null> {
    let index = retry?.index ?? 0;
    if (retry) {
      for (const item of items) item.retry = undefined;
      if (index === attempts) return retry.failure;
    }
    for (;;) {
      // A handover may have sent the events meanwhile.
      if (items.every(({ done }) => done)) return null;
      const result = await attempt(items);
      if (result.kind === "sent") return null;
      index = result.kind === "fail" ? attempts : index + 1;
      // Plan the next retry once. If beforeunload cuts the wait short, the
      // original attempt number and deadline travel with the requeued events.
      const wait = result.kind === "retry" && index < attempts
        ? backoffMs * Math.pow(2, index - 1) + Math.random() * 100
        : 0;
      const at = Date.now() + wait;
      if (index < attempts && !retryBlocked(items)) {
        await delay(wait);
        if (!retryBlocked(items)) continue;
      }
      if (!retryPaused && !parked() && pendingUnload() && items.some(({ keep }) => keep)) {
        const retry = { index, at, failure: result };
        for (const item of items) item.retry = retry;
      }
      return result;
    }
  }

  function clearFlushTimer(): void {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function scheduleFlush(): void {
    if (flushTimer || draining) {
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void drain();
    }, flushIntervalMs);
    unref(flushTimer);
  }

  // Durable mode (offlineBuffer "indexeddb"). Accepted events wait in `unsaved`
  // for the next write and are sent only once stored; `queue` stays empty.
  const unsaved: LogEvent[] = [];
  // About the next write: events that no longer fit in it, whether these are
  // more than diagnostics (see `feedback`), and whether it was asked for by more.
  let unsavedOverflow = 0;
  let unsavedOverflowIndependent = false;
  let unsavedIndependent = false;
  let writing = 0;
  let lastWrite: Promise<void> = Promise.resolve();
  let nextWrite: Promise<void> | null = null;
  // As of this sink's last transaction; other tabs may share the queue.
  let storedSize = 0;
  // Diagnostics stored since the last delivery started. They wait for the
  // interval timer: sending them at once could make fetch log the next one.
  let storedDiagnostics = 0;
  let storedInFlight = 0;
  let storedClosed = false;
  const flushes = new Set<StoredFlush>();
  let toStore = 0;
  // Flushes wake at delivery progress and check their own event cutoff.
  let progress = 0;
  const progressWaiters: Array<() => void> = [];
  // The stored events that are affected when the store fails now
  let delivering: Pick<StoredFailure, "ids" | "unread" | "diagnostic"> = { ids: [], unread: 0 };
  // Whether onError knows that flush() cannot read the store. It is not called
  // for that again until a flush() can: it may itself call flush().
  let unreadableReported = false;
  let writeFailures = 0;
  let writeError: Error | null = null;
  // After too many refusals: the id behind which the next delivery goes on.
  let resumeAfter = 0;
  let retryTimer: Timer | null = null;

  function clearRetryTimer(): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  }

  function progressed(): void {
    progress += 1;
    for (const resume of progressWaiters.splice(0)) resume();
  }

  function sendableStored(): number {
    return closed || retryTimer ? 0 : storedSize;
  }

  // One write at a time; events accepted meanwhile share the next one. The
  // result rejects when the events could not be stored. They are lost then, as
  // sending them unstored would lose them silently in an outage, and are left
  // out of the drop counters: the logger counts the rejected call.
  function save(queueStore: IndexedDbQueue): Promise<void> {
    if (nextWrite) return nextWrite;
    const write = lastWrite.then(async () => {
      nextWrite = null;
      const events = unsaved.splice(0);
      const overflow = unsavedOverflow;
      const overflowIndependent = unsavedOverflowIndependent;
      // A write of diagnostics alone calls no callback, which would log again.
      const fromFeedback = !unsavedIndependent;
      unsavedOverflow = 0;
      unsavedOverflowIndependent = false;
      unsavedIndependent = false;
      writing = events.length;
      const before = toStore - events.length;
      try {
        const { evicted, evictedDiagnostics, size, ids } = await queueStore.add(events, feedback);
        storedSize = size;
        for (const running of flushes) {
          for (const id of ids.slice(0, Math.max(0, running.position - before))) running.written.add(id);
        }
        storedDiagnostics += events.filter((event) => feedback.has(event)).length;
        // Nor is the loss of diagnostics alone reported, whoever displaced them.
        const lostIndependent = overflowIndependent || evicted > evictedDiagnostics;
        drop(overflow + evicted, "queue_full", fromFeedback || !lostIndependent);
      } catch (error) {
        writeFailures += 1;
        writeError = toError(error);
        report(error, fromFeedback);
        throw writeError;
      } finally {
        writing = 0;
        wake();
      }
    });
    // Reported above, so a caller may ignore the result.
    ignoreRejection(write);
    nextWrite = write;
    lastWrite = write.catch(() => {});
    return write;
  }

  async function deliverRows(rows: StoredEvent[]): Promise<StoredFailure | null> {
    storedInFlight = rows.length;
    try {
      const failure = await deliver(rows.map(({ id, event }) => ({ event, position: id })));
      return failure && { ...failure, ...delivering };
    } finally {
      storedInFlight = 0;
    }
  }

  // Sends the events stored when it starts, including those of earlier page
  // loads, and removes what the collector accepted; with `only`, just those it
  // accepts by id, up to the id `limit`. A refused batch is halved until the
  // refused events are alone; those stay stored, unless the status is a
  // declared permanent rejection, and the events behind them are sent. Returns
  // why events stay stored. Rows are read again for every group, so that none
  // is sent that another tab has removed meanwhile.
  async function sendStored(
    queueStore: IndexedDbQueue,
    limit: number,
    only?: (id: number) => boolean
  ): Promise<StoredFailure | null> {
    delivering = { ids: [], unread: 0 };
    if (limit === Infinity) {
      await lastWrite;
      storedDiagnostics = 0;
    }
    const newest = await queueStore.tail();
    storedSize = newest.size;
    const lastId = Math.min(newest.lastId, limit);
    let refused: StoredFailure | null = null;
    let refusals = 0;

    async function sendRange(after: number, upTo: number): Promise<StoredFailure | null> {
      // Ends of the halves still to be sent, the nearest last
      const ends: number[] = [];
      while (after < upTo) {
        const end = ends[ends.length - 1] ?? upTo;
        delivering = { ids: [], unread: after + 1 };
        const rows = await queueStore.batch(batchSize, after, end, only);
        if (rows.length === 0) {
          after = end;
          ends.pop();
          continue;
        }
        const last = rows[rows.length - 1].id;
        const diagnostic = rows.every((row) => row.diagnostic);
        delivering = { ids: rows.map((row) => row.id), unread: Infinity, diagnostic };
        const failure = await deliverRows(rows);
        if (failure?.refusal && rows.length > 1) {
          if (last < end) ends.push(last);
          ends.push(rows[Math.ceil(rows.length / 2) - 1].id);
          continue;
        }
        if (failure && !failure.refusal) return failure;
        after = last;
        if (!failure) {
          refusals = 0;
          counters.sent += rows.length;
          storedSize = await queueStore.acknowledge(rows);
        } else if (permanentRejections.includes(failure.refusal!)) {
          storedSize = await queueStore.acknowledge(rows);
          counters.failedBatches += 1;
          drop(1, "delivery_failed", failure.diagnostic);
          report(failure.error, failure.diagnostic);
        } else {
          refused = {
            ...failure,
            diagnostic: failure.diagnostic && (refused?.diagnostic ?? true),
            ids: [...(refused?.ids ?? []), ...failure.ids],
          };
          refusals += 1;
          if (refusals >= MAX_REFUSALS) {
            resumeAfter = after;
            return refused;
          }
        }
        progressed();
      }
      return null;
    }

    const resumed = resumeAfter;
    const stopped = await sendRange(resumed, lastId);
    if (stopped) return stopped;
    // Events above the limit are still to be gone on with.
    resumeAfter = resumed > limit ? resumed : 0;
    return (await sendRange(0, Math.min(resumed, lastId))) ?? refused;
  }

  // On a failure the events stay stored and are retried after a pause.
  async function drainStored(queueStore: IndexedDbQueue, limit: number, only?: (id: number) => boolean): Promise<void> {
    let failure: StoredFailure | null;
    try {
      failure = await sendStored(queueStore, limit, only);
      if (failure) counters.failedBatches += 1;
    } catch (error) {
      failure = { error: toError(error), ...delivering };
    }
    if (!failure) return;
    report(failure.error, failure.diagnostic);
    // Noted after onError ran: a flush() called there sees this failure and
    // does not start another delivery.
    for (const running of flushes) running.failures.push(failure);
    if (!closed && !retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void drain();
      }, Math.max(flushIntervalMs, STORED_RETRY_MS));
      unref(retryTimer);
    }
  }

  // Waits until every event accepted or stored before the call has left the
  // store or its delivery failed; a delivery that fails meanwhile counts.
  // Returns what failed. Later events can be sent meanwhile, but neither hold
  // this up nor change its result. What another tab stores before the newest id
  // is read counts as stored before the call.
  async function flushStored(queueStore: IndexedDbQueue): Promise<Error | null> {
    const running: StoredFlush = { position: toStore, written: new Set(), failures: [] };
    const fromOnError = reportingError;
    flushes.add(running);
    try {
      const writeFailuresBefore = writeFailures;
      // Asked for before anything else is written; a failure is handled below.
      const storedBefore = queueStore.tail();
      ignoreRejection(storedBefore);
      await lastWrite;
      const unwritten = writeFailures === writeFailuresBefore ? null : writeError;
      const backlog = (await storedBefore).lastId;
      const covers = (id: number) => id <= backlog || running.written.has(id);
      const target = [...running.written].reduce((last, id) => Math.max(last, id), backlog);
      for (;;) {
        const failure = running.failures.find(({ ids, unread }) => unread <= target || ids.some(covers));
        if (failure) return failure.error;
        const seen = progress;
        const left = await queueStore.batch(1, 0, target, covers);
        unreadableReported = false;
        if (left.length === 0) return unwritten;
        if (progress !== seen) continue;
        if (draining) {
          await new Promise<void>((resolve) => progressWaiters.push(resolve));
        } else {
          clearRetryTimer();
          await drain(target, covers);
        }
      }
    } catch (error) {
      const known = fromOnError || unreadableReported;
      if (!known) unreadableReported = true;
      report(error, known);
      return toError(error);
    } finally {
      flushes.delete(running);
      progressed();
    }
  }

  function waitForMemoryRetry(retry: MemoryRetry | undefined): boolean {
    if (!retry) return false;
    const unloading = !closed && page ? beforeUnloadFlushDone(page) : undefined;
    if (unloading) {
      if (waitingForUnload !== unloading) {
        waitingForUnload = unloading;
        void unloading.then(() => {
          waitingForUnload = undefined;
          if (queue[0]?.retry) void drain();
        });
      }
      return true;
    }
    const remaining = retry.at - Date.now();
    if (remaining <= 0) return false;
    memoryRetryTimer = startTimer(() => {
      memoryRetryTimer = undefined;
      void drain();
    }, remaining);
    return true;
  }

  // Sends the events queued when it starts, one batch at a time. Later events
  // are picked up by the next drain so a flush cannot be held open forever.
  // The guard is set before any caller code runs: fetch, onDrop and onError
  // run synchronously inside the drain and may log to this sink or call
  // flush()/close(), which then join this drain instead of starting another.
  // `limit` is the last position in memory or the last id in the store.
  // For the store, `only` tells which events to send up to that id.
  function drain(limit = stored ? Infinity : accepted, only?: (id: number) => boolean): Promise<void> {
    if (draining) return draining;
    clearFlushTimer();
    stopTimer(memoryRetryTimer);
    memoryRetryTimer = undefined;
    if (parked()) {
      handOver();
      return Promise.resolve();
    }
    if (deferForUnload(limit)) return Promise.resolve();
    if (waitForMemoryRetry(queue[0]?.retry)) return Promise.resolve();
    let settle!: () => void;
    const current = new Promise<void>((resolve) => {
      settle = resolve;
    });
    draining = current;
    void (async () => {
      try {
        if (stored && !storedClosed && !retryTimer) await drainStored(stored, limit, only);
        let sentThrough = 0;
        while (queue.length > 0 && !parked() && !deferForUnload(limit)) {
          // A handover can remove an entry or put an earlier one back.
          const start = queue.findIndex(({ position }) => position > sentThrough);
          if (start === -1 || queue[start].position > limit) break;
          const retry = queue[start].retry;
          if (start !== 0 && retry) break;
          let end = start + 1;
          while (end < queue.length && end - start < batchSize && queue[end].position <= limit &&
            queue[end].retry === retry) end += 1;
          const batch = queue.splice(start, end - start);
          sentThrough = batch[batch.length - 1].position;
          active = batch;
          retryPaused = false;
          const failure = await deliver(batch, retry).catch((error): DeliveryFailure => ({ error: toError(error) }));
          // An open handover can still send its events; it queues them if not.
          const failed = failure ? batch.filter((item) => !item.done && !handed.has(item)) : [];
          const kept = parked() ? failed : failed.filter(({ keep }) => keep);
          if (!failure) confirm(batch);
          else lose(failed.filter((item) => !kept.includes(item)), "delivery_failed", failure.error);
          active = [];
          if (kept.length > 0) requeue(kept);
          progressed();
          // Recheck the retry deadline before taking another memory batch.
          if (queue[0]?.retry) break;
        }
      } finally {
        draining = null;
        settle();
        wake();
        progressed();
      }
    })();
    return current;
  }

  // Sends a full batch at once and leaves a partial one to the interval timer.
  // On a hidden page only events logged since the last handover are worth one.
  function wake(): void {
    if (parked()) {
      if (queue.length > 0 && accepted > offered) scheduleFlush();
    } else if (
      queue[0]?.retry ||
      (queue.length >= batchSize && !queue.every(({ event }) => fetchLogged.has(event))) ||
      sendableStored() - storedDiagnostics >= batchSize
    ) {
      void drain();
    } else if ((queue.length > 0 || sendableStored() > 0) && !closed) {
      scheduleFlush();
    }
  }

  function trimQueue(): void {
    if (queue.length <= maxQueue) return;
    lose(queue.splice(0, queue.length - maxQueue), "queue_full");
    progressed();
  }

  // Two requests can hold an event; it counts once.
  function confirm(items: MemoryEvent[]): void {
    for (const item of items) {
      if (item.done) continue;
      counters.sent += 1;
      item.done = true;
    }
  }

  function lose(lost: MemoryEvent[], reason: HttpSinkDropReason, error?: Error): void {
    if (lost.length === 0) return;
    for (const item of lost) item.done = true;
    const fromFeedback = onlyFeedback(lost.map(({ event }) => event));
    if (error) counters.failedBatches += 1;
    drop(lost.length, reason, fromFeedback);
    if (error) report(error, fromFeedback);
  }

  function requeue(items: MemoryEvent[]): void {
    for (const item of items) item.keep = false;
    queue = [...items, ...queue].sort((a, b) => a.position - b.position);
    trimQueue();
  }

  // Hands the events that fit in the shared limit to the browser, as keepalive requests
  // that outlive the page; `active` too, unless its open request already is one.
  function handOver(): void {
    offered = accepted;
    if (parked()) {
      retryPaused = true;
      endBackoff?.();
    }
    for (const item of active) item.keep = true;
    let room = KEEPALIVE_MAX_BYTES - keepaliveBytes;
    const groups: Array<{ items: MemoryEvent[]; bytes: number }> = [];
    for (const item of activeRequest?.keepalive ? queue : [...active, ...queue]) {
      if (room <= EMPTY_BODY_BYTES) break;
      if (item.done || handed.has(item)) continue;
      item.bytes ??= encoder.encode(JSON.stringify(item.event)).length;
      const last = groups[groups.length - 1];
      const joins = last !== undefined && last.items.length < batchSize;
      // A comma separates it from the event before it.
      const bytes = item.bytes + (joins ? 1 : EMPTY_BODY_BYTES);
      if (bytes > room) continue;
      room -= bytes;
      handed.add(item);
      if (joins) {
        last.items.push(item);
        last.bytes += bytes;
      } else {
        groups.push({ items: [item], bytes });
      }
    }
    // All before the first request: fetch may log, to this sink or another.
    queue = queue.filter((item) => !handed.has(item));
    for (const { bytes } of groups) keepaliveBytes += bytes;
    for (const { items, bytes } of groups) {
      void attempt(items, bytes).catch((error): AttemptResult => {
        keepaliveBytes -= bytes; // No request holds them: options.fetch could not be read.
        return { kind: "fail", error: toError(error) };
      }).then((result) => {
        for (const item of items) handed.delete(item);
        if (result.kind === "sent") {
          confirm(items);
        } else {
          // The running drain queues the events it still holds.
          requeue(items.filter((item) => !item.done && !active.includes(item)));
        }
        progressed();
        const resume = deferredForUnload && handed.size === 0;
        if (resume) deferredForUnload = false;
        if (resume || result.kind !== "sent") {
          // Let a waiting flush observe the completed handover before a new
          // ordinary request can pick up the events that were left queued.
          queueMicrotask(() => {
            if (resume && !closed && !parked() && queue.length > 0) void drain();
            else if (result.kind !== "sent") wake();
          });
        }
      });
    }
  }

  const sink = function httpSink(batch: LogEvent[]): Promise<void> | void {
    try {
      if (!Array.isArray(batch) || batch.length === 0) return;
      if (closed) {
        drop(batch.length, "closed");
        return;
      }
      // Only the newest maxQueue events of a batch could stay queued, so the
      // older ones are dropped without being prepared (copied).
      const excess = batch.length - maxQueue;
      if (excess > 0 && !stored) drop(excess, "queue_full");
      let write: Promise<void> | undefined;
      for (const event of excess > 0 ? batch.slice(excess) : batch) {
        let redacted: LogEvent | null;
        try {
          redacted = prepare(event);
        } catch (error) {
          drop(1, "redaction_failed");
          report(error);
          continue;
        }
        // Preparation and onDrop/onError run caller code (toJSON, callbacks)
        // that could close the sink, so each event is checked again: one
        // arriving after close() started is dropped, never queued behind
        // close()'s flush (the Python sink checks under a lock).
        if (closed) {
          drop(1, "closed");
        } else if (redacted) {
          const diagnostic = reportingError || reportingDrop || callingFetch;
          if (diagnostic) feedback.add(redacted);
          if (stored) {
            unsaved.push(redacted);
            toStore += 1;
            if (!diagnostic) unsavedIndependent = true;
            // Asked for at once (it starts after this call), so that a flush()
            // or close() called while the next event is prepared waits for it.
            write = save(stored);
            continue;
          }
          if (callingFetch) fetchLogged.add(redacted);
          accepted += 1;
          queue.push({ event: redacted, position: accepted });
        }
      }
      if (stored) {
        // Counted once the write succeeds; else the calls reject instead.
        if (excess > 0 && write) {
          unsavedOverflow += excess;
          if (!(reportingError || reportingDrop || callingFetch)) unsavedOverflowIndependent = true;
        } else drop(excess, "queue_full");
        const overflow = unsaved.splice(0, Math.max(0, unsaved.length - maxQueue));
        unsavedOverflow += overflow.length;
        if (overflow.some((event) => !feedback.has(event))) unsavedOverflowIndependent = true;
        return write;
      }
      trimQueue();
      if (queue.length >= batchSize && !parked()) {
        void drain();
      } else if (queue.length > 0) {
        scheduleFlush();
      }
    } catch (error) {
      report(error);
    }
  } as HttpSink;

  function handoverPending(target: number): boolean {
    for (const { position } of handed) if (position <= target) return true;
    return false;
  }

  // Waits until every event accepted before the call is sent or dropped, across
  // as many drains as that takes (a drain only sends what was queued when it
  // started). Events logged while this waits are not part of it; drain()
  // leaves them with an interval timer (or a new drain for a full batch).
  // On a hidden page it hands over once what fits, and leaves the rest queued.
  async function flush(unloading = false): Promise<void> {
    const release = hold();
    const target = accepted;
    try {
      // A durable flush may find nothing to send and leave later events to the timer.
      if (!stored && !unloading) clearFlushTimer();
      if (unloading && retryBlocked(active)) endBackoff?.();
      const failure = stored && !storedClosed ? await flushStored(stored) : null;
      if (parked() || (unloading && accepted > offered)) handOver();
      let first = true;
      for (;;) {
        const queued = !unloading && !parked() && (queue[0]?.position ?? Infinity) <= target;
        const inHandover = handoverPending(target);
        const inDrain = active.some(({ done, position }) => !done && position <= target);
        const inRequest = activeRequest?.items.some(({ position }) => position <= target);
        if (!queued && !inHandover && !inDrain && !inRequest) break;
        const seen = progress;
        // After the initial pass, let a failed handover rejoin its batch before retrying.
        if (queued && !draining && (first || !inHandover)) void drain(target);
        first = false;
        if (progress === seen) await new Promise<void>((resolve) => progressWaiters.push(resolve));
      }
      if (failure) throw failure;
    } finally {
      release();
    }
  }

  // onError was already told of a failure, so a caller may ignore the result.
  sink.flush = (): Promise<void> => {
    const flushed = flush(pendingUnload());
    ignoreRejection(flushed);
    return flushed;
  };

  const onVisibilityChange = (): void => {
    if (document.visibilityState === "hidden") {
      clearFlushTimer();
      handOver();
      progressed();
    } else if (queue.length > 0) {
      void drain();
    }
  };
  // Capturing: these run before the listeners of attachFlushHooks.
  page?.addEventListener?.("visibilitychange", onVisibilityChange, true);
  page?.addEventListener?.("beforeunload", handOver, true);

  let closing: Promise<void> | null = null;

  async function closeStored(queueStore: IndexedDbQueue): Promise<void> {
    await flush();
    // Also for another flush() that still reads the store
    while (draining || flushes.size > 0) await new Promise<void>((resolve) => progressWaiters.push(resolve));
    clearRetryTimer();
    storedClosed = true;
    await queueStore.close();
  }

  sink.close = (): Promise<void> => {
    closed = true;
    if (!stored) {
      return flush().finally(() => {
        page?.removeEventListener?.("visibilitychange", onVisibilityChange, true);
        page?.removeEventListener?.("beforeunload", handOver, true);
      });
    }
    clearFlushTimer();
    if (!closing) {
      closing = closeStored(stored).catch((error: unknown) => {
        closing = null;
        throw error;
      });
      ignoreRejection(closing);
    }
    return closing;
  };

  // Events stored by an earlier page load are sent after the interval.
  if (stored) scheduleFlush();

  sink.stats = (): HttpSinkStats => ({
    queued: queue.length + unsaved.length + writing + Math.max(0, storedSize - storedInFlight),
    inFlight: [...new Set([...active, ...handed])].filter(({ done }) => !done).length + storedInFlight,
    sent: counters.sent,
    dropped: counters.dropped,
    droppedByReason: { ...droppedByReason },
    failedBatches: counters.failedBatches,
  });

  return sink;
}
