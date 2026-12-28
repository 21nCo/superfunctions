import { AuthFnConfigError, AuthFnValidationError } from './errors.js';

/** At most `limit` requests in `windowSeconds`, as `RateLimiter.check` of `@superfunctions/middleware` takes them. */
export interface ApiKeyRateLimit {
  limit: number;
  windowSeconds: number;
}

/** Where a key stands with its limit in force. */
export interface ApiKeyRateLimitStatus extends ApiKeyRateLimit {
  /** What is left of `limit` in the running window. */
  remaining: number;
  /** When the running window ends, as `toISOString` writes it; null when none runs, so that the next request starts one. */
  resetAt: string | null;
}

/** What a `rate_limited` refusal can say about the key's limit. A value that could not be worked out is left out. */
export interface ApiKeyRateLimitRefusal {
  /** Whole seconds, at least 1, until the key can be used again. Left out when waiting does not help. */
  retryAfterSeconds?: number;
  rateLimit?: ApiKeyRateLimitStatus;
}

type MaybeRateLimit = ApiKeyRateLimit | null | undefined;

export interface ApiKeyRateLimitConfig {
  /** The bounds no key can pass: the highest limit and the shortest window. Anything lower or longer is stricter. */
  maxLimit: number;
  minWindowSeconds: number;
  /** For a key without its own setting or an owner default; the bounds themselves when omitted. */
  default?: ApiKeyRateLimit;
  /**
   * The default for one user's keys, such as by plan; null for none. Asked, and
   * awaited, whenever the limit of a key without its own setting is read. When
   * it throws or returns anything else, `default` applies; AuthFn does not
   * report that, so log failures in the function.
   */
  ownerDefault?: (owner: { userId: string }) => MaybeRateLimit | Promise<MaybeRateLimit>;
}

type Bounds = Pick<ApiKeyRateLimitConfig, 'maxLimit' | 'minWindowSeconds'>;

/** The largest value of a 32-bit database integer. */
const MAX_COUNT = 2_147_483_647;

/**
 * The limit in force: the key's own setting, else its owner's default, else
 * the host's, else the bounds. One level is taken whole, then lowered to the
 * bounds, so bounds tightened later apply to every stored setting.
 */
export function resolveApiKeyRateLimit(
  levels: { override?: MaybeRateLimit; ownerDefault?: MaybeRateLimit; hostDefault?: MaybeRateLimit },
  { maxLimit, minWindowSeconds }: Bounds
): ApiKeyRateLimit {
  const { limit, windowSeconds } = levels.override ?? levels.ownerDefault ?? levels.hostDefault
    ?? { limit: maxLimit, windowSeconds: minWindowSeconds };
  return { limit: Math.min(limit, maxLimit), windowSeconds: Math.max(windowSeconds, minWindowSeconds) };
}

/** Refuses anything but exactly a limit and a window inside `bounds`. */
export function assertValidApiKeyRateLimit(
  value: unknown,
  { maxLimit, minWindowSeconds }: Bounds = { maxLimit: MAX_COUNT, minWindowSeconds: 1 }
): ApiKeyRateLimit {
  const { limit, windowSeconds, ...others } = Object(value) as Record<string, unknown>;
  if (Object.keys(others).length === 0 && isCount(limit) && limit <= maxLimit
    && isCount(windowSeconds) && windowSeconds >= minWindowSeconds) {
    return { limit, windowSeconds };
  }
  throw new AuthFnValidationError('An API key rate limit needs a limit and windowSeconds inside the bounds', {
    field: 'rateLimit', maxLimit, minWindowSeconds, maxWindowSeconds: MAX_COUNT
  });
}

/** Run when a server is created and on every use, because the key functions also take a config of your own. */
export function assertValidApiKeyRateLimitConfig(config: ApiKeyRateLimitConfig): ApiKeyRateLimitConfig {
  try {
    assertValidApiKeyRateLimit({ limit: config.maxLimit, windowSeconds: config.minWindowSeconds });
    if (config.default !== undefined) assertValidApiKeyRateLimit(config.default, config);
    if (config.ownerDefault === undefined || typeof config.ownerDefault === 'function') return config;
  } catch {
    // Reported below.
  }
  throw new AuthFnConfigError('apiKeyRateLimit needs whole numbers of at least 1, a default inside the bounds and ownerDefault as a function', {
    option: 'apiKeyRateLimit'
  });
}

/** A key's stored setting. Null for none, and for a row with half of one or an impossible value. */
export function readStoredApiKeyRateLimit(
  { rateLimit: limit, rateLimitWindowSeconds: windowSeconds }: { rateLimit?: number | null; rateLimitWindowSeconds?: number | null }
): ApiKeyRateLimit | null {
  return isCount(limit) && isCount(windowSeconds) ? { limit, windowSeconds } : null;
}

/** Copies the well-formed fields of a refusal and nothing else, because an admission step can be the host's own. */
export function readApiKeyRateLimitRefusal(answer: ApiKeyRateLimitRefusal): ApiKeyRateLimitRefusal {
  try {
    const { retryAfterSeconds, rateLimit } = answer;
    const status = rateLimit && readApiKeyRateLimitStatus(rateLimit);
    // A usable window bounds the wait, also when another field of the status is malformed.
    const { windowSeconds } = Object(rateLimit) as Partial<ApiKeyRateLimitStatus>;
    const isRetry = isCount(retryAfterSeconds) && !(isCount(windowSeconds) && retryAfterSeconds > windowSeconds);
    return { ...(isRetry ? { retryAfterSeconds } : {}), ...(status ? { rateLimit: status } : {}) };
  } catch {
    // It stays a refusal, without the details.
    return {};
  }
}

/** Copies the four fields of a status; null when one is malformed. */
export function readApiKeyRateLimitStatus(status: ApiKeyRateLimitStatus): ApiKeyRateLimitStatus | null {
  const { limit, windowSeconds, remaining, resetAt } = Object(status) as ApiKeyRateLimitStatus;
  const isValid = isCount(limit) && isCount(windowSeconds)
    && Number.isInteger(remaining) && remaining >= 0 && remaining <= limit
    && (resetAt === null || isIsoTime(resetAt));
  return isValid ? { limit, windowSeconds, remaining, resetAt } : null;
}

/** As `toISOString` writes it, so that a day that does not exist is not taken for the next one. */
export function isIsoTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
}

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_COUNT;
}
