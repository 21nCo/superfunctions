/**
 * HTTP sink for batched, bounded log transport
 */

import type { LogEvent, PipelineStage, Sink } from "../types.js";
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
  /** Events in the request being sent */
  inFlight: number;
  /** Events accepted by the collector */
  sent: number;
  /** Events dropped (queue overflow, failed delivery, closed sink, redaction failure) */
  dropped: number;
  /** The same events by reason; every reason is always present */
  droppedByReason: Record<HttpSinkDropReason, number>;
  /** Batches that failed after all attempts */
  failedBatches: number;
}

/** Sink returned by sinkHttp */
export interface HttpSink extends Sink {
  /**
   * Send or drop every event accepted before the call; never rejects. With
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

/** `rejected`: the collector refused the content of the events, not the request as such */
type DeliveryFailure = { error: Error; rejected?: boolean };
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

// Tells collectors apart that differ in the query only (`?project=a`), without
// storing the query: its text is hashed, and the values of parameters named
// like a credential are left out, so that a new token keeps the queue.
function queryFingerprint(params: URLSearchParams, secretKeys?: string[]): string {
  const text = JSON.stringify([...params].map(([name, value]) => (isSensitiveKey(name, secretKeys) ? [name] : [name, value])));
  // Two FNV-1a hashes with different offsets
  const hash = (offset: number) =>
    encoder.encode(text).reduce((sum, byte) => Math.imul(sum ^ byte, 0x01000193) >>> 0, offset).toString(16);
  return `${hash(0x811c9dc5)}-${hash(0x9747b28c)}`;
}

// Opened on first use, so constructing a sink performs no I/O.
function openStoredQueue(options: HttpSinkOptions, maxQueue: number): IndexedDbQueue {
  if (typeof indexedDB === "undefined") {
    throw new Error('sinkHttp: offlineBuffer "indexeddb" requires IndexedDB support');
  }
  const { auth, headers, offlineKey } = options;
  const { origin, pathname, search, searchParams, hash } = new URL(options.url);
  const mayHoldSecret = auth?.token || auth?.secretHeader || Object.keys(headers ?? {}).length > 0 || search || hash;
  if (mayHoldSecret && !offlineKey) {
    throw new Error(
      'sinkHttp: offlineBuffer "indexeddb" with auth, headers or a url query requires a non-secret offlineKey'
    );
  }
  const destination = origin + pathname + (search ? `?${queryFingerprint(searchParams, options.redact?.keys)}` : "");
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

// Browsers reject keepalive requests whose body is over 64 KiB.
const KEEPALIVE_MAX_BYTES = 60_000;

// Pause after a failed delivery of stored events, which are kept and retried.
const STORED_RETRY_MS = 30_000;

// Events refused in a row, with none accepted between, before a delivery stops.
const MAX_REFUSALS = 10;

// These can describe the events sent. Other failures (credentials, routing, an
// outage) can be repaired, so stored events wait for that.
function isContentRejection(status: number): boolean {
  return status === 400 || status === 413 || status === 422;
}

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

  const queue: LogEvent[] = [];
  const counters = { sent: 0, dropped: 0, failedBatches: 0 };
  const droppedByReason: Record<HttpSinkDropReason, number> = { queue_full: 0, delivery_failed: 0, closed: 0, redaction_failed: 0 };
  // Positions in the stream of accepted events: `accepted` events were queued
  // so far, `removed` left the front of the queue (sent, in flight or
  // dropped). Each batch in flight is recorded by its first position, so no
  // drain can hide another's batch from flush().
  let accepted = 0;
  let removed = 0;
  const inFlight = new Set<{ start: number; count: number }>();
  let closed = false;
  let flushTimer: Timer | null = null;
  let draining: Promise<void> | null = null;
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
    return new Promise((resolve) => startTimer(resolve, ms));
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

  async function attempt(body: string): Promise<AttemptResult> {
    const fetchImpl: HttpSinkFetch =
      options.fetch ??
      ((target, init) => (globalThis.fetch as unknown as HttpSinkFetch)(target, init));
    if (!options.fetch && typeof globalThis.fetch !== "function") {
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
    // Checked in UTF-8 bytes: a body of multibyte text is longer than its
    // string length, and an oversized keepalive request always fails.
    const keepalive =
      typeof window !== "undefined" && encoder.encode(body).length <= KEEPALIVE_MAX_BYTES;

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
        rejected: isContentRejection(response.status),
      };
    } catch (error) {
      return { kind: "retry", error: toError(error) };
    } finally {
      stopTimer(timer);
      // Ends whatever the attempt still holds (a timed-out request, a body
      // stream) on every outcome; a settled request is not affected.
      controller?.abort();
    }
  }

  async function deliver(events: LogEvent[]): Promise<DeliveryFailure | null> {
    const body = JSON.stringify({ events });
    let failure: DeliveryFailure = { error: new Error("not sent") };
    for (let index = 0; index < attempts; index++) {
      if (index > 0) {
        // Exponential backoff with jitter
        await delay(backoffMs * Math.pow(2, index - 1) + Math.random() * 100);
      }
      const result = await attempt(body);
      if (result.kind === "sent") return null;
      failure = result;
      if (result.kind === "fail") break;
    }
    return failure;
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
  // for the next write and are sent only once stored. Diagnostics (see
  // `feedback`) are not stored but use the in-memory queue: during an outage
  // every retry could log more of them, until they displaced the real events.
  const unsaved: LogEvent[] = [];
  let writing = 0;
  let lastWrite: Promise<void> = Promise.resolve();
  let nextWrite: Promise<void> | null = null;
  // As of this sink's last transaction; other tabs may share the queue.
  let storedSize = 0;
  let storedInFlight = 0;
  let storedClosed = false;
  let storedFailures = 0;
  let storedError: Error | null = null;
  let writeFailures = 0;
  let writeError: Error | null = null;
  // Stored events refused alone (400, 413, 422), kept until it is proven that
  // the event is at fault and not every request.
  const refused = new Map<number, StoredEvent>();
  let lastRefusal: DeliveryFailure | null = null;
  let refusals = 0;
  let retryTimer: Timer | null = null;

  function clearRetryTimer(): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  }

  function sendableStored(): number {
    return closed || retryTimer ? 0 : storedSize;
  }

  // One write at a time; events accepted meanwhile share the next one. The
  // result rejects when the events could not be stored: they are dropped, as
  // sending them unstored would lose them silently in an outage.
  function save(queueStore: IndexedDbQueue): Promise<void> {
    if (nextWrite) return nextWrite;
    const write = lastWrite.then(async () => {
      nextWrite = null;
      const events = unsaved.splice(0);
      writing = events.length;
      try {
        const { evicted, size } = await queueStore.add(events);
        storedSize = size;
        drop(evicted, "queue_full");
      } catch (error) {
        writeFailures += 1;
        writeError = toError(error);
        drop(events.length, "delivery_failed");
        report(error);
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

  async function deliverRows(rows: StoredEvent[]): Promise<DeliveryFailure | null> {
    storedInFlight = rows.length;
    try {
      return await deliver(rows.map((row) => row.event));
    } finally {
      storedInFlight = 0;
    }
  }

  // Removes from the store what the collector accepted. A batch refused for
  // its content is halved until the refused events are alone; those are set
  // aside, so that they do not block the events behind them.
  async function sendRows(queueStore: IndexedDbQueue, rows: StoredEvent[]): Promise<DeliveryFailure | null> {
    const groups = [rows];
    for (let group = groups.shift(); group; group = groups.shift()) {
      const failure = await deliverRows(group);
      if (failure?.rejected && group.length > 1) {
        const middle = Math.ceil(group.length / 2);
        groups.unshift(group.slice(0, middle), group.slice(middle));
      } else if (failure?.rejected) {
        refused.set(group[0].id, group[0]);
        lastRefusal = failure;
        refusals += 1;
        if (refusals >= MAX_REFUSALS) return failure;
      } else if (failure) {
        return failure;
      } else {
        refusals = 0;
        counters.sent += group.length;
        storedSize = await queueStore.acknowledge(group);
        const unsettledRefusal = await settleRefused(queueStore);
        if (unsettledRefusal) return unsettledRefusal;
      }
    }
    return null;
  }

  // Runs after the collector accepted an event, so it is not refusing every
  // request: an event it now refuses again is itself at fault and is dropped.
  async function settleRefused(queueStore: IndexedDbQueue): Promise<DeliveryFailure | null> {
    for (const row of [...refused.values()]) {
      const failure = await deliverRows([row]);
      if (failure && !failure.rejected) return failure;
      if (!failure) counters.sent += 1;
      storedSize = await queueStore.acknowledge([row]);
      refused.delete(row.id);
      if (failure) {
        counters.failedBatches += 1;
        drop(1, "delivery_failed");
        report(failure.error);
      }
    }
    return null;
  }

  // Sends the events stored when it starts, including those of earlier page
  // loads; returns why it stopped before all were settled.
  async function sendStored(queueStore: IndexedDbQueue): Promise<DeliveryFailure | null> {
    await lastWrite;
    const { size, lastId } = await queueStore.tail();
    storedSize = size;
    let refusal: DeliveryFailure | null = null;
    refusals = 0;
    for (;;) {
      const oldest = await queueStore.batch(batchSize + refused.size);
      if (oldest.length === 0) storedSize = 0;
      const rows = oldest.filter((row) => row.id <= lastId && !refused.has(row.id)).slice(0, batchSize);
      if (rows.length > 0) {
        const failure = await sendRows(queueStore, rows);
        // After many refusals the next delivery goes on behind these events.
        if (failure) return failure;
        refusal = refused.size > 0 ? lastRefusal : null;
      } else if (refused.size === 0) {
        return null;
      } else {
        // Everything was refused: the next delivery starts over. Events set
        // aside by an earlier delivery are tried again in this one.
        refused.clear();
        if (refusal) return refusal;
      }
    }
  }

  // On a failure the events stay stored and are retried after a pause.
  async function drainStored(queueStore: IndexedDbQueue): Promise<void> {
    let failed: Error | null = null;
    try {
      const failure = await sendStored(queueStore);
      if (failure) {
        counters.failedBatches += 1;
        failed = failure.error;
      }
    } catch (error) {
      failed = toError(error);
    }
    if (!failed) return;
    report(failed);
    // Counted after onError ran: a flush() called there sees this failure and
    // does not start another delivery.
    storedError = failed;
    storedFailures += 1;
    if (!closed && !retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void drain();
      }, Math.max(flushIntervalMs, STORED_RETRY_MS));
      unref(retryTimer);
    }
  }

  // Waits until every event accepted before the call is stored and its
  // delivery was tried; a delivery that fails meanwhile counts as the try.
  // Returns what failed.
  async function flushStored(): Promise<Error | null> {
    const failuresBefore = storedFailures;
    const writeFailuresBefore = writeFailures;
    await lastWrite;
    const unwritten = writeFailures === writeFailuresBefore ? null : writeError;
    if (storedFailures === failuresBefore) {
      // First, so that every drain that starts from here on sends stored events.
      clearRetryTimer();
      if (draining) await draining;
      if (storedFailures === failuresBefore) await drain();
    }
    return storedFailures === failuresBefore ? unwritten : storedError;
  }

  // Sends the events queued when it starts, one batch at a time. Later events
  // are picked up by the next drain so a flush cannot be held open forever.
  // The guard is set before any caller code runs: fetch, onDrop and onError
  // run synchronously inside the drain and may log to this sink or call
  // flush()/close(), which then join this drain instead of starting another.
  function drain(): Promise<void> {
    if (draining) return draining;
    clearFlushTimer();
    let settle!: () => void;
    const current = new Promise<void>((resolve) => {
      settle = resolve;
    });
    draining = current;
    void (async () => {
      try {
        if (stored && !storedClosed && !retryTimer) await drainStored(stored);
        let budget = queue.length;
        while (budget > 0 && queue.length > 0) {
          const events = queue.splice(0, Math.min(batchSize, budget));
          budget -= events.length;
          const batch = { start: removed, count: events.length };
          removed += events.length;
          inFlight.add(batch);
          try {
            const failure = await deliver(events);
            if (failure) throw failure.error;
            counters.sent += events.length;
          } catch (error) {
            const fromFeedback = onlyFeedback(events);
            counters.failedBatches += 1;
            drop(events.length, "delivery_failed", fromFeedback);
            report(error, fromFeedback);
          } finally {
            inFlight.delete(batch);
          }
        }
      } finally {
        draining = null;
        settle();
        wake();
      }
    })();
    return current;
  }

  // Sends a full batch at once and leaves a partial one to the interval timer.
  function wake(): void {
    if (
      (queue.length >= batchSize && !queue.every((event) => fetchLogged.has(event))) ||
      sendableStored() >= batchSize
    ) {
      void drain();
    } else if ((queue.length > 0 || sendableStored() > 0) && !closed) {
      scheduleFlush();
    }
  }

  function trimQueue(): void {
    if (queue.length > maxQueue) {
      const overflow = queue.splice(0, queue.length - maxQueue);
      removed += overflow.length;
      drop(overflow.length, "queue_full", onlyFeedback(overflow));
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
      if (excess > 0) drop(excess, "queue_full");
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
          if (stored && !diagnostic) {
            unsaved.push(redacted);
            continue;
          }
          if (diagnostic) feedback.add(redacted);
          if (callingFetch) fetchLogged.add(redacted);
          queue.push(redacted);
          accepted += 1;
        }
      }
      let write: Promise<void> | undefined;
      if (stored && unsaved.length > 0) {
        const overflow = unsaved.splice(0, unsaved.length - maxQueue);
        write = save(stored);
        drop(overflow.length, "queue_full");
      }
      trimQueue();
      if (queue.length >= batchSize) {
        void drain();
      } else if (queue.length > 0) {
        scheduleFlush();
      }
      return write;
    } catch (error) {
      report(error);
    }
  } as HttpSink;

  // Whether an event accepted before position `target` is still queued or in flight
  function unsettled(target: number): boolean {
    if (removed < target) return true;
    for (const batch of inFlight) if (batch.start < target) return true;
    return false;
  }

  // Waits until every event accepted before the call is sent or dropped, across
  // as many drains as that takes (a drain only sends what was queued when it
  // started). Events logged while this waits are not part of it; drain()
  // leaves them with an interval timer (or a new drain for a full batch).
  async function flush(): Promise<void> {
    const release = hold();
    const target = accepted;
    try {
      clearFlushTimer();
      const failure = stored && !storedClosed ? await flushStored() : null;
      while (unsettled(target)) await drain();
      if (failure) throw failure;
    } finally {
      release();
    }
  }

  // onError was already told of a failure, so a caller may ignore the result.
  sink.flush = (): Promise<void> => {
    const flushed = flush();
    ignoreRejection(flushed);
    return flushed;
  };

  let closing: Promise<void> | null = null;

  async function closeStored(queueStore: IndexedDbQueue): Promise<void> {
    await flush();
    while (draining) await draining;
    storedClosed = true;
    await queueStore.close();
  }

  sink.close = (): Promise<void> => {
    closed = true;
    if (!stored) return flush();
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
    inFlight: [...inFlight].reduce((total, batch) => total + batch.count, storedInFlight),
    sent: counters.sent,
    dropped: counters.dropped,
    droppedByReason: { ...droppedByReason },
    failedBatches: counters.failedBatches,
  });

  return sink;
}
