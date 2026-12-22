import type { AtomicKVStoreAdapter, KVStoreAdapter } from '@superfunctions/db';
import { createMemoryAtomicKVStore } from '@superfunctions/db/adapters/memory';
import type { Middleware } from '@superfunctions/http';
import { createRateLimiter } from '@superfunctions/middleware/rate-limit';
import { AuthFnConfigError, AuthFnRateLimitedError } from './errors.js';
import { readCookieValues, resolveCookiePolicy } from './cookies.js';
import { resolveEnvironment } from './environment.js';
import type {
  AuthFnRateLimitCategory,
  AuthFnRateLimitConfig,
  AuthFnRateLimitMode,
  AuthFnRuntimeConfig
} from '../types.js';
import { CANONICAL_CHALLENGE_ID } from './challenge-id.js';

interface RateLimitCheck {
  /** Counter key: namespace, route scope, dimension and value. The limiter adds the window. */
  key: string;
  limit: number;
  dimension: string;
}

/** The one store operation the shared limiter's epoch-aligned `check` uses. */
type RateLimitCounters = Pick<AtomicKVStoreAdapter, 'incr'>;

type AuthFnRateLimitScope = keyof NonNullable<AuthFnRateLimitConfig['policies']>;

const defaultPolicies: Record<AuthFnRateLimitScope, AuthFnRateLimitCategory> = {
  password: { ipLimit: 30, identifierLimit: 10, windowSeconds: 60 },
  'otp-send': { ipLimit: 20, identifierLimit: 5, windowSeconds: 300 },
  'otp-verify': { ipLimit: 30, identifierLimit: 10, windowSeconds: 300 },
  'password-reset': { ipLimit: 20, identifierLimit: 5, windowSeconds: 300 },
  'social-start': { ipLimit: 60, windowSeconds: 60 },
  handoff: { ipLimit: 30, windowSeconds: 60 },
  'two-factor': { ipLimit: 30, identifierLimit: 5, windowSeconds: 300 },
  'region-lookup': { ipLimit: 120, identifierLimit: 60, windowSeconds: 60 },
  account: { ipLimit: 120, windowSeconds: 60 },
};

const RATE_LIMIT_WARNINGS_KEY = Symbol.for('authfn.rateLimitWarnings');
const moduleRateLimitWarnings = new Set<string>();

/**
 * The warnings already issued, shared through globalThis so separate copies
 * of AuthFn loaded in one JavaScript realm warn once between them. Each
 * realm (a worker thread, a Node vm context) has its own globals and warns on
 * its own. Created on first use, when a server is set up, so importing AuthFn
 * has no side effects; if globalThis cannot be extended, this copy keeps its
 * own set.
 */
function issuedRateLimitWarnings(): Set<string> {
  const shared = globalThis as Record<symbol, unknown>;
  try {
    const existing = shared[RATE_LIMIT_WARNINGS_KEY];
    if (existing instanceof Set) {
      return existing as Set<string>;
    }
    const created = new Set<string>();
    shared[RATE_LIMIT_WARNINGS_KEY] = created;
    return shared[RATE_LIMIT_WARNINGS_KEY] === created ? created : moduleRateLimitWarnings;
  } catch {
    return moduleRateLimitWarnings;
  }
}

/**
 * Warns, once per JavaScript realm, when the HTTP rate limiter is off (the default),
 * or on without `resolveClientIp`, in which case every client is counted as
 * the one IP 'unknown'. Returns the warnings issued now (for tests).
 */
export function warnAboutRateLimitConfig(
  config: Pick<AuthFnRuntimeConfig, 'rateLimit'>,
  warn: (message: string) => void = (message) => console.warn(message),
  issuedBefore: Set<string> = issuedRateLimitWarnings()
): string[] {
  const messages: string[] = [];
  if (!config.rateLimit?.enabled) {
    messages.push(
      '[authfn] WARNING: rate limiting is OFF. The AuthFn HTTP limiter is inactive for sign-in, OTP, '
        + 'password reset and 2FA. Enable it with createServer({ rateLimit: { enabled: true, resolveClientIp } }). A limiter '
        + 'in front of AuthFn also helps, but this warning stays until rateLimit is enabled. See the AuthFn docs, '
        + 'Core concepts > Rate limiting.'
    );
  } else if (!config.rateLimit.resolveClientIp) {
    messages.push(
      "[authfn] WARNING: rate limiting is on without resolveClientIp, so every client is counted as the one IP "
        + "'unknown' and the per-IP limits apply to all traffic together. Pass resolveClientIp, reading the client "
        + 'IP from your platform or a trusted proxy.'
    );
  }
  const issued = messages.filter((message) => !issuedBefore.has(message));
  for (const message of issued) {
    issuedBefore.add(message);
    warn(message);
  }
  return issued;
}

export function createAuthFnRateLimitMiddleware(
  config: AuthFnRuntimeConfig,
  hasRouteBodyLimit?: (request: Request) => boolean
): Middleware | undefined {
  warnAboutRateLimitConfig(config);
  const rateLimit = config.rateLimit;
  if (!rateLimit?.enabled) {
    return undefined;
  }
  const mode = resolveMode(rateLimit.mode, config);
  if (mode === 'strict' && !config.stores?.atomicKv) {
    throw new Error('AUTHFN_ATOMIC_STORE_REQUIRED: rateLimit strict mode requires stores.atomicKv');
  }
  assertValidWindows(config);
  const countersForWindow = createCounters(mode, config);

  return async (request, _context, next) => {
    const path = new URL(request.url).pathname;
    const scope = scopeForPath(path);
    const policy = policyForScope(config, scope);
    let identifier: string | null = null;
    if (!hasRouteBodyLimit?.(request)) {
      identifier = scope === 'two-factor'
        ? await readTwoFactorIdentifier(request.clone(), config, normalizePath(path))
        : await readIdentifier(request.clone());
    }
    const ip = (await rateLimit.resolveClientIp?.(request))?.trim() || 'unknown';
    const identifierHash = identifier && policy.identifierLimit ? await hashIdentifier(identifier) : null;
    const windowMs = policy.windowSeconds * 1000;
    // One limiter per request: it queues checks of one key behind each other,
    // and a request must not wait on another request's store call (on Workers
    // a cancelled request would never release the queue). The counters, not
    // the limiter, hold the state that requests share.
    const limiter = createRateLimiter({
      windowMs,
      maxRequests: 0,
      keyPrefix: '',
      fixedWindowAlignment: 'epoch',
      atomicStore: countersForWindow(windowMs) as AtomicKVStoreAdapter
    });

    // `check` in order rather than `checkMany`, which charges nothing when any
    // key is already exhausted: refused requests must keep counting, and one
    // refused by identifier must still use up its IP's budget. Each check
    // reads the clock when it counts, after every asynchronous step above.
    for (const check of buildChecks(config, scope, policy, ip, identifierHash)) {
      const result = await limiter.check({ key: check.key, limit: limiterLimit(check.limit) });
      if (!result.allowed) {
        throw new AuthFnRateLimitedError(undefined, {
          path,
          scope,
          dimension: check.dimension,
          // Windows are fixed, so a refused request reports the end of the
          // window that refused it rather than a time measured from itself.
          resetAt: result.resetAt
        });
      }
    }

    return next();
  };
}

/** Selects the counters a mode uses; the shared limiter does the window counting. */
function createCounters(
  mode: AuthFnRateLimitMode,
  config: AuthFnRuntimeConfig
): (windowMs: number) => RateLimitCounters {
  if (mode === 'strict') {
    const store = config.stores!.atomicKv!;
    return () => store;
  }
  if (mode === 'best-effort' && config.stores?.kv) {
    const counters = createBestEffortCounters(config.stores.kv);
    return () => counters;
  }
  return createLocalCounters();
}

/**
 * The shared limiter takes finite limits of at least 0. Policies may also use
 * a fraction (2.5 admits 2), `Infinity` (no limit) or a negative (none admitted).
 */
function limiterLimit(limit: number): number {
  if (limit < 0) return 0;
  return limit < Number.MAX_SAFE_INTEGER ? Math.floor(limit) : Number.MAX_SAFE_INTEGER;
}

function resolveMode(
  mode: AuthFnRateLimitMode | undefined,
  config: AuthFnRuntimeConfig
): AuthFnRateLimitMode {
  return mode ?? (config.stores?.atomicKv ? 'strict' : config.stores?.kv ? 'best-effort' : 'local');
}

function policyForScope(
  config: AuthFnRuntimeConfig,
  scope: AuthFnRateLimitScope
): AuthFnRateLimitCategory {
  const policies = {
    ...defaultPolicies,
    ...config.rateLimit?.policies
  };
  return policies[scope] ?? defaultPolicies.account;
}

/**
 * Shortest window: one second. Windows are whole seconds so that the window's
 * end is an exact millisecond (a refusal's `resetAt` is then the first instant
 * of the next window) and every store TTL is at least one second (stores such
 * as Redis and DynamoDB floor TTLs to whole seconds, and a TTL of 0 deletes
 * or rejects the counter).
 */
const MIN_WINDOW_SECONDS = 1;
/**
 * Longest window: just under half the range of a JavaScript `Date`
 * (8.64e15 ms), so the end of the current window, and the expiry of its
 * counter (kept for up to one more window), are always valid dates.
 */
const MAX_WINDOW_SECONDS = 4_319_999_999_999;

/**
 * Rejects, when the middleware is created, any route policy whose window
 * every mode cannot enforce as fixed windows. Otherwise a refusal could have
 * no valid reset time (a 500 instead of a 429), local counters could never
 * expire, or a store could drop or refuse the counter.
 */
function assertValidWindows(config: AuthFnRuntimeConfig): void {
  for (const scope of Object.keys(defaultPolicies) as AuthFnRateLimitScope[]) {
    const windowSeconds: unknown = policyForScope(config, scope).windowSeconds;
    if (
      typeof windowSeconds !== 'number'
      || !Number.isInteger(windowSeconds)
      || windowSeconds < MIN_WINDOW_SECONDS
      || windowSeconds > MAX_WINDOW_SECONDS
    ) {
      throw new AuthFnConfigError(
        `rateLimit.policies.${scope}.windowSeconds must be a whole number of seconds `
          + `from ${MIN_WINDOW_SECONDS} to ${MAX_WINDOW_SECONDS}`,
        { scope, windowSeconds: String(windowSeconds) }
      );
    }
  }
}

function normalizePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

function scopeForPath(rawPath: string): AuthFnRateLimitScope {
  const path = normalizePath(rawPath);
  if (path.endsWith('/sign-in/password') || path.endsWith('/sign-up/password')) return 'password';
  if (path.endsWith('/otp/send')) return 'otp-send';
  if (path.endsWith('/otp/verify')) return 'otp-verify';
  if (
    path.endsWith('/password/reset/start')
    || path.endsWith('/password/reset/complete')
  ) return 'password-reset';
  if (path.endsWith('/social/start')) return 'social-start';
  if (
    path.endsWith('/2fa/challenge')
    || path.endsWith('/2fa/confirm')
    || path.endsWith('/2fa/disable')
  ) return 'two-factor';
  if (path.includes('/handoff/')) return 'handoff';
  if (path.endsWith('/regions/lookup')) return 'region-lookup';
  return 'account';
}

/**
 * Builds one check per counted dimension. Every counter key carries the route
 * scope, so each route category is counted separately. The shared limiter
 * appends the window length and the index of the epoch-aligned window, so a
 * later write (or its TTL) can never extend a window: the next window always
 * starts from a new key. All modes use this key shape.
 */
function buildChecks(
  config: AuthFnRuntimeConfig,
  scope: AuthFnRateLimitScope,
  policy: AuthFnRateLimitCategory,
  ip: string,
  identifierHash: string | null
): RateLimitCheck[] {
  const counterKey = (dimension: string, value: string): string =>
    `authfn:${config.namespace ?? 'authfn'}:ratelimit:${scope}:${dimension}:${value}`;

  const checks: RateLimitCheck[] = [
    { key: counterKey('ip', hashKeyPart(ip)), limit: policy.ipLimit, dimension: 'ip' }
  ];

  if (identifierHash && policy.identifierLimit) {
    checks.push({
      key: counterKey('identifier', identifierHash),
      limit: policy.identifierLimit,
      dimension: 'identifier'
    });
  }

  return checks;
}

/**
 * Best-effort mode: the store has no atomic increment, so concurrent requests
 * can read the same count and admit more than the limit.
 */
function createBestEffortCounters(store: KVStoreAdapter): RateLimitCounters {
  return {
    async incr({ key, by = 1, ttlSeconds }) {
      const value = Number(await store.get(key) ?? '0') + by;
      await store.set({ key, value: String(value), ttlSeconds });
      return { value };
    }
  };
}

const MAX_LOCAL_RATE_LIMIT_WINDOWS = 10_000;
const LOCAL_SWEEP_INTERVAL = 128;
/** Keeps an ended window until every check that read the clock inside it has counted. */
const LOCAL_WINDOW_GRACE_MS = 1_000;

/**
 * Local mode: the shared in-memory store, bounded to
 * `MAX_LOCAL_RATE_LIMIT_WINDOWS` counters. Ended windows are dropped here
 * because the store's TTL keeps them for up to another window, which would
 * hold capacity that new clients need.
 */
function createLocalCounters(): (windowMs: number) => RateLimitCounters {
  const store = createMemoryAtomicKVStore();
  const expiresAtByKey = new Map<string, number>();
  let incrementCount = 0;

  const sweep = (now: number): void => {
    for (const [key, expiresAt] of expiresAtByKey) {
      if (expiresAt <= now) {
        expiresAtByKey.delete(key);
        void store.delete(key);
      }
    }
  };

  return (windowMs) => ({
    async incr(input) {
      const now = Date.now();
      incrementCount += 1;
      if (incrementCount % LOCAL_SWEEP_INTERVAL === 0) {
        sweep(now);
      }
      if (!expiresAtByKey.has(input.key)) {
        if (expiresAtByKey.size >= MAX_LOCAL_RATE_LIMIT_WINDOWS) {
          sweep(now);
        }
        if (expiresAtByKey.size >= MAX_LOCAL_RATE_LIMIT_WINDOWS) {
          // Preserve every active counter. Admitting an untracked key here would
          // let key churn reset a victim's limit, so local mode fails closed
          // until an existing window expires.
          return { value: Number.MAX_SAFE_INTEGER };
        }
        const windowEndsAt = (Math.floor(now / windowMs) + 1) * windowMs;
        expiresAtByKey.set(input.key, windowEndsAt + LOCAL_WINDOW_GRACE_MS);
      }
      return store.incr(input);
    }
  });
}

function hashKeyPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 128);
}

async function hashIdentifier(identifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identifier));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function readIdentifier(request: Request): Promise<string | null> {
  if (request.method !== 'POST') {
    return null;
  }

  try {
    const body = await request.json() as { email?: unknown; identifier?: unknown };
    const value = typeof body.email === 'string'
      ? body.email
      : typeof body.identifier === 'string'
        ? body.identifier
        : undefined;
    return value?.trim().toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/**
 * Two-factor attempts are counted per sign-in challenge (`challengeId`,
 * trimmed and lower-cased so differently spelled ids of one challenge share a
 * counter) or, for `/2fa/confirm` and `/2fa/disable`, per session cookie,
 * which is the only credential those routes accept. Other body fields and
 * headers are ignored so a caller cannot change the counter by adding them.
 */
async function readTwoFactorIdentifier(
  request: Request,
  config: AuthFnRuntimeConfig,
  path: string
): Promise<string | null> {
  if (path.endsWith('/2fa/challenge')) {
    if (request.method !== 'POST') return null;
    try {
      const body = await request.json() as { challengeId?: unknown };
      if (typeof body.challengeId !== 'string') return null;
      const challengeId = body.challengeId.trim().toLowerCase();
      if (!challengeId) return null;
      // Ids are ASCII; anything else shares one counter so collation tricks gain nothing.
      return CANONICAL_CHALLENGE_ID.test(challengeId)
        ? `two-factor-challenge:${challengeId}`
        : 'two-factor-challenge:non-canonical';
    } catch {
      return null;
    }
  }
  const runtime = await resolveEnvironment(config, request);
  const { sessionToken } = readCookieValues(request, resolveCookiePolicy(config, request, runtime));
  return sessionToken ? `two-factor-session:${sessionToken}` : null;
}
