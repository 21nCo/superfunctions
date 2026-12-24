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

/** How one client (one base URL, and one region of a regional client) asks for its session. */
export interface SessionSource {
  /** The current bearer token, or the error its provider failed with; never rejects. */
  readToken(): Promise<Credential>;
  /** The CSRF cookie value, when it can be read. */
  readCsrf(): string | undefined;
  /** Sends one check with exactly this credential. */
  request(credential: Credential, signal?: AbortSignal): Promise<SessionAnswer>;
  /** The answer a request gives for this aborted signal. Sends and reports nothing. */
  aborted(signal: AbortSignal): Promise<SessionAnswer>;
}

/** Who a check was asked as. An answer is only for a caller who asks as the same. */
interface Identity {
  source: SessionSource;
  token: string | undefined;
  csrf: string | undefined;
}

interface Check extends Identity {
  startedAt: number;
  answer: Promise<SessionAnswer>;
}

interface KeptAnswer extends Identity {
  startedAt: number;
  /** The latest time the answer was looked at; an earlier time means the clock moved back. */
  seenAt: number;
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
  let changesInFlight = 0;

  const invalidate = () => {
    kept = undefined;
    inFlight = undefined;
  };

  const recentAnswer = (asker: Identity): SessionAnswer | undefined => {
    const now = Date.now();
    if (
      !kept
      || !sameIdentity(kept, asker)
      || now < kept.seenAt
      || now - kept.startedAt >= maxAgeMs
      || hasExpired(kept.answer, now)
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
    inFlight = undefined;
    const now = Date.now();
    if (
      maxAgeMs === 0
      || changesInFlight > 0
      || !answer.ok
      || !answer.data?.session
      || now < check.startedAt
      || check.source.readCsrf() !== check.csrf
    ) {
      return;
    }
    const { source, token, csrf, startedAt } = check;
    const candidate: KeptAnswer = { source, token, csrf, startedAt, seenAt: now, answer };
    kept = candidate;
    // Reading the token can take time. Nobody waits for it: until it is known,
    // the answer is still used only for a caller whose own token matches.
    void source.readToken().then((current) => {
      if (kept === candidate && ('error' in current || current.token !== token)) {
        kept = undefined;
      }
    });
  };

  const startCheck = (asker: Identity): Check => {
    kept = undefined;
    const check: Check = {
      ...asker,
      startedAt: Date.now(),
      // No caller's signal reaches the shared request. With a signal, even one
      // that never aborts, a body that fails to read settles as an error answer.
      answer: asker.source.request(asker, new AbortController().signal).then((answer) => {
        keep(check, answer);
        return answer;
      })
    };
    inFlight = check;
    return check;
  };

  return {
    invalidate,
    getSession: async (source, input) => {
      const signal = input?.signal;
      const fresh = input?.fresh === true;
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

      const asker: Identity = { source, token: credential.token, csrf: source.readCsrf() };
      const recent = fresh ? undefined : recentAnswer(asker);
      if (recent) {
        return copyAnswer(recent);
      }
      const check = !fresh && inFlight && sameIdentity(inFlight, asker) ? inFlight : startCheck(asker);
      const answer = await untilAborted(check.answer, signal);
      if (answer === undefined || signal?.aborted) {
        return source.aborted(signal as AbortSignal);
      }
      return copyAnswer(answer);
    },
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
  const base: AuthFnClientOptions = { ...options, fetch: options.fetch ?? fetch };
  const cookieAccessor = options.cookieAccessor ?? defaultCookieAccessor;
  const send = (overrides: AuthFnClientOptions, signal?: AbortSignal) =>
    createAuthFnHttpClient({ ...base, ...overrides }).requestJson<AuthFnSessionEnvelope>({
      method: 'GET',
      path: '/session',
      ...(signal ? { signal } : {})
    });

  return {
    readToken: () =>
      resolveToken(options.bearerToken).then(
        (token) => ({ token }),
        (error: unknown) => ({ error })
      ),
    readCsrf: () => {
      try {
        return readCsrfToken(cookieAccessor, options.cookiePrefix);
      } catch {
        // A session check never needed the cookie, so it must not fail on it.
        return undefined;
      }
    },
    request: (credential, signal) =>
      send({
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
  return left.source === right.source && left.token === right.token && left.csrf === right.csrf;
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
    // cloned: the `cause` in its otherwise flat details.
    return { ...answer, error: { ...answer.error, details: { ...answer.error.details } } };
  }
}

/** `pending`, or `undefined` as soon as `signal` aborts. */
function untilAborted<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (!signal) {
    return pending;
  }
  return new Promise((resolve, reject) => {
    const abort = () => resolve(undefined);
    signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
