import { defaultCookieAccessor, readCsrfToken } from './cookies.js';
import { createAuthFnHttpClient } from './http-client.js';
import { resolveToken } from './transport-auth-internal.js';
import type {
  AuthFnClientOptions,
  AuthFnErrorEnvelope,
  AuthFnSessionEnvelope,
  AuthFnSessionReuseOptions
} from './types.js';

type HttpClient = ReturnType<typeof createAuthFnHttpClient>;
type SessionAnswer = AuthFnSessionEnvelope | AuthFnErrorEnvelope;
type Credential = { token: string | undefined } | { error: unknown };

/** The one POST that changes no session. */
const REGION_LOOKUP_PATH = '/regions/lookup';
/** How coarse the two clocks are together, in milliseconds. */
const CLOCK_RESOLUTION_MS = 2;
/** How much slower one clock may run than the other without having been set back. */
const CLOCK_DRIFT = 0.0001;

/** How one client (one base URL, and one region of a regional client) asks for its session. */
export interface SessionSource {
  /**
   * Whether the session cookie may be read later than the request is handed to
   * `fetch`. Any `fetch` but the browser's own may wait first, and by then the
   * cookies can be another account's without any reading here showing it.
   */
  mayReadCookiesLate: boolean;
  /** The current bearer token, or the error its provider failed with; never rejects. */
  readToken(): Promise<Credential>;
  /** The rest of what decides whose session a request sent now asks for. */
  readTarget(): Target;
  /**
   * Sends one check with exactly this credential. A check whose answer others
   * may get goes to the `url` it is kept for, however late `fetch` resolves it.
   * `onDispatch` runs right before the request leaves, which is after the
   * caller's turn has ended.
   */
  request(
    credential: Credential,
    signal?: AbortSignal,
    shared?: { url: string; onDispatch: () => void }
  ): Promise<SessionAnswer>;
  /** The answer a request gives for this aborted signal. Sends and reports nothing. */
  aborted(signal: AbortSignal): Promise<SessionAnswer>;
}

interface Target {
  /**
   * The full URL: a relative base URL means another server path after the page
   * moves. `undefined` when only `fetch` can tell what a relative one means.
   */
  url: string | undefined;
  /** The CSRF cookie value, when it can be read. */
  csrf: string | undefined;
}

/** Who a check was asked as. An answer is only for a caller who asks as the same. */
interface Identity extends Target {
  source: SessionSource;
  token: string | undefined;
}

/** `wall` can be set back; `steady` cannot, but it may stand still while the device sleeps. */
interface ClockReading {
  wall: number;
  steady: number;
}

interface Check extends Identity {
  startedAt: ClockReading;
  answer: Promise<SessionAnswer>;
}

/** An answered check whose token is being read again, before its answer is kept. */
interface ConfirmingCheck extends Identity {
  /** Settles when the answer is kept or dropped; never rejects. */
  settled: Promise<void>;
}

interface KeptAnswer extends Identity {
  startedAt: ClockReading;
  /** When the answer was last looked at, to see the clock move back since. */
  seenAt: ClockReading;
  answer: AuthFnSessionEnvelope;
}

export interface SessionReuse {
  getSession(source: SessionSource, input?: { signal?: AbortSignal; fresh?: boolean }): Promise<SessionAnswer>;
  /** Drops the kept answer and detaches the check in flight, which then keeps nothing. */
  invalidate(): void;
  /** The same HTTP client, invalidating around each request that can change the session. */
  guard(http: HttpClient): HttpClient;
}

/**
 * The state behind `sessionReuse`: at most one kept answer and one check in
 * flight, in memory. Returns `undefined` when the option is not set.
 */
export function createSessionReuse(options: AuthFnSessionReuseOptions | undefined): SessionReuse | undefined {
  if (options === undefined) {
    return undefined;
  }
  const maxAgeMs = options?.maxAgeMs;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new TypeError('sessionReuse.maxAgeMs must be a finite number of 0 or more');
  }

  let kept: KeptAnswer | undefined;
  let inFlight: Check | undefined;
  let confirming: ConfirmingCheck | undefined;
  let changesInFlight = 0;

  const invalidate = () => {
    kept = undefined;
    inFlight = undefined;
    confirming = undefined;
  };

  const recentAnswer = (asker: Identity): SessionAnswer | undefined => {
    if (!kept || !sameIdentity(kept, asker)) {
      return undefined;
    }
    const now = readClock();
    const age = elapsed(kept.startedAt, now);
    if (
      movedBack(kept.seenAt, now)
      || age >= maxAgeMs
      || hasExpired(kept.answer, kept.startedAt.wall + age)
    ) {
      return undefined;
    }
    kept.seenAt = now;
    return kept.answer;
  };

  const keep = (check: Check, answer: SessionAnswer) => {
    if (inFlight !== check) {
      return;
    }
    const now = readClock();
    const unchanged = sameTarget(check, check.source.readTarget());
    if (inFlight !== check) {
      // Reading the cookie runs app code, which can invalidate.
      return;
    }
    inFlight = undefined;
    if (
      maxAgeMs === 0
      || changesInFlight > 0
      || !answer.ok
      || !answer.data?.session
      || movedBack(check.startedAt, now)
      || !unchanged
    ) {
      return;
    }
    const { source, token, url, csrf, startedAt } = check;
    // Reading the token can take time. The callers waiting for this check do
    // not wait for it, and nobody else gets the answer until it is known.
    const confirmation: ConfirmingCheck = { source, token, url, csrf, settled: Promise.resolve() };
    // Set before the token function runs, because that can invalidate at once.
    confirming = confirmation;
    confirmation.settled = source.readToken().then((current) => {
      if (confirming !== confirmation) {
        return;
      }
      confirming = undefined;
      if (!('error' in current) && current.token === token) {
        kept = { source, token, url, csrf, startedAt, seenAt: now, answer };
      }
    });
  };

  const startCheck = (asker: Identity, url: string): Check => {
    invalidate();
    // The cookies that count are those at dispatch. If they or the URL changed
    // since the caller asked, the answer is only for those already waiting.
    const onDispatch = () => {
      if (inFlight === check && !sameTarget(check, check.source.readTarget())) {
        inFlight = undefined;
      }
    };
    const check: Check = {
      ...asker,
      startedAt: readClock(),
      // No caller's signal reaches the shared request. With a signal, even one
      // that never aborts, a body that fails to read settles as an error answer.
      answer: asker.source.request(asker, new AbortController().signal, { url, onDispatch }).then((answer) => {
        keep(check, answer);
        return answer;
      })
    };
    inFlight = check;
    return check;
  };

  /** The answer for one caller, which other callers may be given too. */
  const ask = async (
    source: SessionSource,
    { signal, fresh = false }: { signal?: AbortSignal; fresh?: boolean }
  ): Promise<SessionAnswer> => {
    if (fresh) {
      invalidate();
    }
    if (signal?.aborted) {
      return source.aborted(signal);
    }
    const credential = await untilAborted(source.readToken(), signal);
    if (credential === undefined || signal?.aborted) {
      return source.aborted(signal as AbortSignal);
    }
    if ('error' in credential) {
      return source.request(credential, signal);
    }

    let asker: Identity = { source, token: credential.token, ...source.readTarget() };
    if (!fresh && confirming && sameIdentity(confirming, asker)) {
      await untilAborted(confirming.settled, signal);
      if (signal?.aborted) {
        return source.aborted(signal);
      }
      asker = { ...asker, ...source.readTarget() };
    }
    if (asker.url === undefined || (asker.csrf !== undefined && source.mayReadCookiesLate)) {
      // Nothing ties the answer to this URL or cookie, so it is for this caller only.
      return source.request(credential, signal);
    }
    const recent = fresh ? undefined : recentAnswer(asker);
    if (recent) {
      return recent;
    }
    const check = !fresh && inFlight && sameIdentity(inFlight, asker) ? inFlight : startCheck(asker, asker.url);
    const answer = await untilAborted(check.answer, signal);
    if (answer === undefined || signal?.aborted) {
      return source.aborted(signal as AbortSignal);
    }
    return answer;
  };

  return {
    invalidate,
    getSession: async (source, input) => copyAnswer(await ask(source, input ?? {})),
    guard: (http) => ({
      requestJson: async <T>(request: Parameters<HttpClient['requestJson']>[0]) => {
        if (request.method === 'GET' || request.path === REGION_LOOKUP_PATH) {
          return http.requestJson<T>(request);
        }
        changesInFlight += 1;
        invalidate();
        try {
          return await http.requestJson<T>(request);
        } finally {
          changesInFlight -= 1;
          invalidate();
        }
      }
    })
  };
}

export function createSessionSource(options: AuthFnClientOptions): SessionSource {
  const fetchImpl = options.fetch ?? fetch;
  const base: AuthFnClientOptions = { ...options, fetch: fetchImpl };
  const url = `${(options.baseUrl ?? '/auth').replace(/\/$/, '')}/session`;
  const cookieAccessor = options.cookieAccessor ?? defaultCookieAccessor;
  const send = (overrides: AuthFnClientOptions, signal?: AbortSignal) =>
    createAuthFnHttpClient({ ...base, ...overrides }).requestJson<AuthFnSessionEnvelope>({
      method: 'GET',
      path: '/session',
      ...(signal ? { signal } : {})
    });

  return {
    // Without cookies, the bearer token alone decides whose session it is.
    mayReadCookiesLate: options.credentials !== 'omit' && !isBrowserFetch(fetchImpl),
    readToken: () =>
      // Called on the options object, as the HTTP client calls it.
      resolveToken(typeof options.bearerToken === 'function' ? options.bearerToken.bind(options) : options.bearerToken).then(
        (token) => ({ token }),
        (error: unknown) => ({ error })
      ),
    readTarget: () => {
      let csrf: string | undefined;
      try {
        csrf = readCsrfToken(cookieAccessor, options.cookiePrefix);
      } catch {
        // A session check never needed the cookie, so it must not fail on it.
      }
      return { url: resolveAsFetch(url), csrf };
    },
    request: (credential, signal, shared) =>
      send({
        fetch: (input, init) => {
          shared?.onDispatch();
          return fetchImpl(shared?.url ?? input, init);
        },
        bearerToken: async () => {
          if ('error' in credential) {
            throw credential.error;
          }
          return credential.token;
        },
        onRequestMetric: (metric) => options.onRequestMetric?.(metric)
      }, signal),
    aborted: (signal) => send({ bearerToken: undefined, onRequestMetric: undefined }, signal)
  };
}

/**
 * Whether this is the browser's own `fetch`, which takes the cookies as it is
 * called. A wrapper is not, also as the global `fetch`: its source is not
 * native, or, for a bound function or a proxy, does not have this name. The
 * name is checked too, because monitoring tools make a wrapper's source read
 * like that of the function it wraps.
 */
function isBrowserFetch(fetchImpl: typeof fetch): boolean {
  return fetchImpl.name === 'fetch'
    && /^\s*function fetch\(\)\s*\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(fetchImpl));
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return left.source === right.source && left.token === right.token && sameTarget(left, right);
}

function sameTarget(left: Target, right: Target): boolean {
  return left.url === right.url && left.csrf === right.csrf;
}

/** `url` as fetch resolves it at this moment, or `undefined` when there is no page to resolve it against. */
function resolveAsFetch(url: string): string | undefined {
  const scope = globalThis as { document?: { baseURI?: string }; location?: { href?: string } };
  try {
    return new URL(url, scope.document?.baseURI ?? scope.location?.href).href;
  } catch {
    return undefined;
  }
}

function readClock(): ClockReading {
  return {
    wall: Date.now(),
    steady: typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0
  };
}

/** The time between two readings: the longer of what the two clocks say. */
function elapsed(from: ClockReading, to: ClockReading): number {
  return Math.max(to.wall - from.wall, to.steady - from.steady);
}

/** Whether the wall clock was set back between two readings. */
function movedBack(from: ClockReading, to: ClockReading): boolean {
  const wall = to.wall - from.wall;
  const steady = to.steady - from.steady;
  return wall < 0 || wall < steady * (1 - CLOCK_DRIFT) - CLOCK_RESOLUTION_MS;
}

/** Whether the session's own end has passed. An end that is not a date counts as passed. */
function hasExpired(answer: AuthFnSessionEnvelope, now: number): boolean {
  const expiresAt = answer.data.session?.expiresAt;
  return expiresAt != null && !(now < new Date(expiresAt).getTime());
}

/** A copy for one caller, so that changing it changes nobody else's. */
function copyAnswer(answer: SessionAnswer): SessionAnswer {
  try {
    return structuredClone(answer);
  } catch (error) {
    if (answer.ok) {
      throw error;
    }
    // Only the client's own transport error can hold something that cannot be
    // cloned: the `cause` (what the app's fetch, token function or abort
    // failed with) in its otherwise flat details. The caller gets what
    // JSON can carry of it, so that nothing stays shared.
    return { ...answer, error: { ...answer.error, details: copyAsJson(answer.error.details) } };
  }
}

function copyAsJson(details: Record<string, unknown> | undefined): Record<string, unknown> {
  try {
    return JSON.parse(JSON.stringify(details)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** `pending`, or `undefined` as soon as `signal` aborts. */
function untilAborted<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (!signal) {
    return pending;
  }
  return new Promise((resolve, reject) => {
    const abort = () => resolve(undefined);
    if (signal.aborted) {
      // Starting `pending` can run app code that aborts, and then no event follows.
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
