/**
 * Wait-and-retry policy for requests the server refuses with a rate limit.
 *
 * Clone and remote reads share the policy; they differ in their default
 * number of retries and in how they wait.
 */

import { createClientError } from "../errors.js";

/** Retry policy for requests refused as rate limited (HTTP 429). */
export interface DatafnRateLimitRetryConfig {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  multiplier?: number;
  jitterMs?: number;
}

type BackoffConfig = {
  baseDelayMs: number;
  multiplier: number;
  maxDelayMs: number;
  jitterMs: number;
};

/** One refusal: the wait the server asked for, if any, and the policy's own. */
type Refusal = { retryAfterMs: number | undefined; attempt: number; backoff: BackoffConfig };

/** Error codes a DataFn server or route sends with a 429 rate-limit response. */
const RATE_LIMIT_CODES = new Set(["RATE_LIMITED", "DATAFN_ROUTE_RATE_LIMITED"]);

export function isRateLimitCode(code: unknown): boolean {
  return RATE_LIMIT_CODES.has(String(code));
}

/** Largest delay setTimeout accepts; longer ones fire immediately. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const DEFAULT_READ_RETRIES = 3;

/** Longest total wait of one read: a full 60 s window, with room for jitter. */
const MAX_READ_WAIT_MS = 65_000;

/** Exponential backoff delay with jitter. */
export function computeBackoffDelay(attempt: number, config: BackoffConfig): number {
  const exponentialDelay = config.baseDelayMs * Math.pow(config.multiplier, attempt);
  const jitter = Math.random() * config.jitterMs;
  return Math.min(exponentialDelay + jitter, config.maxDelayMs);
}

/** Sleep that also honours delays longer than one timer allows. */
async function sleepLong(ms: number): Promise<void> {
  let remaining = ms;
  do {
    const chunk = Math.min(remaining, MAX_TIMER_DELAY_MS);
    await new Promise((resolve) => setTimeout(resolve, chunk));
    remaining -= chunk;
  } while (remaining > 0);
}

/**
 * Send a request, waiting and sending it again while the server answers that
 * the client is rate limited. `wait` returns false to stop retrying. Returns
 * the last response.
 */
async function retryRateLimited(
  send: () => Promise<unknown>,
  config: DatafnRateLimitRetryConfig | undefined,
  defaultMaxRetries: number,
  wait: (refusal: Refusal) => Promise<boolean>,
): Promise<any> {
  const configuredRetries = config?.maxRetries;
  const maxRetries =
    typeof configuredRetries === "number" && Number.isFinite(configuredRetries)
      ? Math.max(0, Math.floor(configuredRetries))
      : defaultMaxRetries;
  // A missing, negative or non-finite setting takes its default, so the
  // computed delay is always finite (an infinite one would never fire).
  const setting = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  const backoff = {
    baseDelayMs: setting(config?.baseDelayMs, 1000),
    multiplier: setting(config?.multiplier, 2),
    maxDelayMs: setting(config?.maxDelayMs, 60000),
    jitterMs: setting(config?.jitterMs, 500),
  };
  for (let attempt = 0; ; attempt++) {
    const response: any = await send();
    // Either error may carry only one of the two fields.
    const nested = response?.result?.error;
    const code = response?.error?.code ?? nested?.code;
    if (!isRateLimitCode(code) || attempt >= maxRetries) return response;
    const retryAfterMs = Number(
      response?.error?.details?.retryAfterMs ?? nested?.details?.retryAfterMs,
    );
    const asked = Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : undefined;
    if (!(await wait({ retryAfterMs: asked, attempt, backoff }))) return response;
  }
}

/**
 * Retry a refused clone. The server's Retry-After is honoured in full;
 * maxDelayMs caps only the computed backoff.
 */
export function retryRateLimitedClone(
  send: () => Promise<unknown>,
  config: DatafnRateLimitRetryConfig | undefined,
): Promise<any> {
  return retryRateLimited(send, config, 6, async ({ retryAfterMs, attempt, backoff }) => {
    await sleepLong(retryAfterMs ?? computeBackoffDelay(attempt, backoff));
    return true;
  });
}

/** Resolves after `ms`, or as soon as one of the signals aborts. */
function sleepUnlessAborted(ms: number, signals: readonly AbortSignal[]): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signals.forEach((signal) => signal.removeEventListener("abort", finish));
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signals.forEach((signal) => signal.addEventListener("abort", finish));
  });
}

/** Not `instanceof`: a signal made in another realm (an iframe) counts too. */
function isAbortSignal(value: unknown): value is AbortSignal {
  const signal = value as Partial<AbortSignal> | null | undefined;
  return typeof signal?.aborted === "boolean" && typeof signal.addEventListener === "function";
}

/**
 * Copies a read, so what is sent again and used on its result is what was
 * refused even if the caller changes its filters or lists meanwhile. An abort
 * signal, which must stay live, and other class instances are kept as they are.
 */
export function snapshotReadPayload<T>(value: T): T {
  if (typeof value !== "object" || value === null || isAbortSignal(value)) return value;
  if (Array.isArray(value)) return value.map(snapshotReadPayload) as T;
  // Not `instanceof`: a date made in another realm (an iframe) counts too.
  if (Object.prototype.toString.call(value) === "[object Date]") {
    return new Date((value as unknown as Date).getTime()) as T;
  }
  const prototype = Object.getPrototypeOf(value);
  // The last prototype in the chain, so a plain object of another realm counts.
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, snapshotReadPayload(entry)]),
  ) as T;
}

/**
 * Sends a remote read; an abort of any signal cancels a wait between tries.
 * A list among them, one entry per query of a batch, counts as aborted once
 * every entry is. `onWait` is called whenever a wait starts.
 */
export type RemoteReadSender = (
  send: () => Promise<unknown>,
  signals: ReadonlyArray<unknown>,
  onWait?: () => void,
) => Promise<any>;

/**
 * Creates the retrying sender for one read endpoint of a client.
 *
 * Its waiting reads share one wake-up time, the latest any of them was given,
 * and each adds its own jitter so they do not all return at once. A read never
 * waits past its own limit for the others, and one that is cancelled no longer
 * counts, so the others may return sooner. A read whose
 * wait would take it past MAX_READ_WAIT_MS in total reports the refusal, and
 * one whose wait is cancelled rejects with DFQL_ABORTED.
 *
 * A custom remote adapter may reject with the refusal instead of returning it;
 * that waits too, and the last rejection is thrown as it came.
 */
export function createReadRetry(config: DatafnRateLimitRetryConfig | undefined): RemoteReadSender {
  const waiting = new Set<{ wake: number }>();
  let recheck = new AbortController();
  return async (send, candidates, onWait) => {
    const groups = candidates
      .map((candidate) => (Array.isArray(candidate) ? candidate : [candidate]))
      .filter((group): group is AbortSignal[] => group.length > 0 && group.every(isAbortSignal));
    const signals = groups.flat();
    const isAborted = () => groups.some((group) => group.every((signal) => signal.aborted));
    let waitedMs = 0;
    let rejected: { error: unknown } | undefined;
    const response = await retryRateLimited(
      async () => {
        rejected = undefined;
        try {
          return await send();
        } catch (error) {
          if (!isRateLimitCode((error as { code?: unknown } | null | undefined)?.code)) throw error;
          rejected = { error };
          return rejected;
        }
      },
      config,
      DEFAULT_READ_RETRIES,
      async ({ retryAfterMs, attempt, backoff }) => {
        const startedAt = performance.now();
        const latest = startedAt + MAX_READ_WAIT_MS - waitedMs;
        const ownWake =
          startedAt + (retryAfterMs ?? computeBackoffDelay(attempt, { ...backoff, jitterMs: 0 }));
        if (ownWake > latest) return false;
        if (!isAborted()) onWait?.();
        // Keeps a computed backoff within maxDelayMs, jitter included.
        const limit =
          retryAfterMs === undefined ? Math.min(latest, startedAt + backoff.maxDelayMs) : latest;
        const own = { wake: ownWake };
        waiting.add(own);
        const jitter = Math.random() * backoff.jitterMs;
        while (!isAborted()) {
          // Read again after each sleep: another read may have moved it.
          const lastWake = Math.max(...[...waiting].map((read) => read.wake));
          const sharedWake = Math.max(ownWake, Math.min(lastWake, limit - backoff.jitterMs));
          const remaining = Math.min(sharedWake + jitter, limit) - performance.now();
          if (remaining <= 0) break;
          await sleepUnlessAborted(Math.ceil(remaining), [...signals, recheck.signal]);
        }
        waiting.delete(own);
        waitedMs += performance.now() - startedAt;
        if (isAborted()) {
          recheck.abort();
          recheck = new AbortController();
          createClientError("DFQL_ABORTED", "Read aborted", { path: "signal" });
        }
        return true;
      },
    );
    if (rejected) throw (rejected as { error: unknown }).error;
    return response;
  };
}
