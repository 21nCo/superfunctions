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
/** How many checks of others one call may wait for before it sends its own request. */
const MAX_JOINS = 2;

/** How one client (one base URL, and one region of a regional client) asks for its session. */
export interface SessionSource {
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
   * moves. `undefined` when there is no page to resolve a relative one against.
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
  /** The count of invalidations as the check started. Another count means that one came since. */
  invalidations: number;
  /** Whether the CSRF cookie was another one as the request left. */
  leftWithOtherCookie: boolean;
  /** Waiting callers' signals, or true once a caller's abort has been handled. */
  callerAbort: AbortSignal[] | true;
  result: Promise<CheckResult>;
}

interface CheckResult {
  answer: SessionAnswer;
  /** Whether the answer may be for another account than the callers who joined asked as. */
  onlyForStarter: boolean;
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
 * The state behind `sessionReuse`: one kept answer and one current check at
 * most. Returns `undefined` when the option is not set.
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
  let invalidations = 0;

  const forget = () => {
    kept = undefined;
    inFlight = undefined;
    confirming = undefined;
  };

  const invalidate = () => {
    invalidations += 1;
    forget();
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

  /** Takes in the answer of a check: who may get it, and whether it is kept. */
  const settleCheck = (check: Check, answer: SessionAnswer): CheckResult => {
    if (check.invalidations !== invalidations) {
      // Whoever was waiting as the invalidation came still gets the answer.
      return { answer, onlyForStarter: false };
    }
    const now = readClock();
    const target = check.source.readTarget();
    keep(check, answer, now, target);
    // Compared also when a caller with another cookie has replaced this check.
    return { answer, onlyForStarter: isSignedIn(answer) && (check.leftWithOtherCookie || target.csrf !== check.csrf) };
  };

  const keep = (check: Check, answer: SessionAnswer, now: ClockReading, target: Target) => {
    if (inFlight !== check) {
      // Another check replaced it, or reading the cookie ran app code that invalidated.
      return;
    }
    inFlight = undefined;
    if (
      maxAgeMs === 0
      || changesInFlight > 0
      || !isSignedIn(answer)
      || movedBack(check.startedAt, now)
      || !sameTarget(check, target)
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
    forget();
    // If the cookie or the URL changed since the caller asked, nobody joins from
    // here on and nothing is kept. With another cookie, a signed-in answer is also
    // not for those who joined before. Both are compared again as it arrives. A
    // wrapped `fetch` or a service worker can still send the request later, and
    // nothing here sees a cookie that changes and changes back in between. That
    // needs the exact old value again, which is random for each session, or no
    // cookie both before and after. It is accepted and documented.
    const onDispatch = () => {
      if (check.invalidations !== invalidations) {
        return;
      }
      const target = check.source.readTarget();
      check.leftWithOtherCookie = target.csrf !== check.csrf;
      if (inFlight === check && !sameTarget(check, target)) {
        inFlight = undefined;
      }
    };
    const check: Check = {
      ...asker,
      startedAt: readClock(),
      invalidations,
      leftWithOtherCookie: false,
      callerAbort: [],
      // No caller's signal reaches the shared request. With a signal, even one
      // that never aborts, a body that fails to read settles as an error answer.
      result: asker.source.request(asker, new AbortController().signal, { url, onDispatch })
        .then((answer) => settleCheck(check, answer))
    };
    inFlight = check;
    return check;
  };

  /** The answer for one caller, which other callers may be given too. */
  const ask = async (
    source: SessionSource,
    { signal, fresh = false }: { signal?: AbortSignal; fresh?: boolean },
    joins = 0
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
    if (asker.url === undefined) {
      // Nothing here can tell where this goes, so the answer is for this caller only.
      return source.request(credential, signal);
    }
    const recent = fresh ? undefined : recentAnswer(asker);
    if (recent) {
      return recent;
    }
    // A retry in an earlier abort listener can run before our listener.
    const joined = !fresh && joins < MAX_JOINS && inFlight && sameIdentity(inFlight, asker)
      && inFlight.callerAbort !== true && !inFlight.callerAbort.some((waiting) => waiting.aborted)
      ? inFlight
      : undefined;
    if (joined && signal?.aborted) {
      // Reading the cookie can run app code that aborts. This caller never waited for the check.
      return source.aborted(signal);
    }
    const check = joined ?? startCheck(asker, asker.url);
    if (signal && check.callerAbort !== true) {
      check.callerAbort.push(signal);
    }
    const result = await untilAborted(check.result, signal, () => {
      check.callerAbort = true;
    });
    if (result === undefined || signal?.aborted) {
      return source.aborted(signal as AbortSignal);
    }
    if (joined && result.onlyForStarter) {
      return ask(source, { signal }, joins + 1);
    }
    return result.answer;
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

/**
 * `undefined` for a relative base URL with the app's own `fetch`, which may send
 * it elsewhere than the page would. Those checks go out as without the option.
 */
export function createSessionSource(options: AuthFnClientOptions): SessionSource | undefined {
  const fetchImpl = options.fetch ?? fetch;
  const base: AuthFnClientOptions = { ...options, fetch: fetchImpl };
  const url = `${(options.baseUrl ?? '/auth').replace(/\/$/, '')}/session`;
  if (options.fetch && resolveUrl(url) === undefined) {
    return undefined;
  }
  const cookieAccessor = options.cookieAccessor ?? defaultCookieAccessor;
  const send = (overrides: AuthFnClientOptions, signal?: AbortSignal) =>
    createAuthFnHttpClient({ ...base, ...overrides }).requestJson<AuthFnSessionEnvelope>({
      method: 'GET',
      path: '/session',
      ...(signal ? { signal } : {})
    });

  return {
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

function sameIdentity(left: Identity, right: Identity): boolean {
  return left.source === right.source && left.token === right.token && sameTarget(left, right);
}

function sameTarget(left: Target, right: Target): boolean {
  return left.url === right.url && left.csrf === right.csrf;
}

/** `url` as fetch resolves it at this moment, or `undefined` when there is no page to resolve it against. */
export function resolveAsFetch(url: string): string | undefined {
  const scope = globalThis as { document?: { baseURI?: string }; location?: { href?: string } };
  return resolveUrl(url, scope.document?.baseURI ?? scope.location?.href);
}

function resolveUrl(url: string, base?: string): string | undefined {
  try {
    return new URL(url, base).href;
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

function isSignedIn(answer: SessionAnswer): answer is AuthFnSessionEnvelope {
  return answer.ok && Boolean(answer.data?.session);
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
function untilAborted<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void
): Promise<T | undefined> {
  if (!signal) {
    return pending;
  }
  return new Promise((resolve, reject) => {
    const abort = () => {
      onAbort?.();
      resolve(undefined);
    };
    if (signal.aborted) {
      // Starting `pending` can run app code that aborts, and then no event follows.
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
