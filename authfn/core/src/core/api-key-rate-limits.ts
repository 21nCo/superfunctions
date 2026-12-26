import { AuthFnConfigError, AuthFnValidationError } from './errors.js';

/** At most `limit` requests in `windowSeconds`, as `RateLimiter.check` of `@superfunctions/middleware` takes them. */
export interface ApiKeyRateLimit {
  limit: number;
  windowSeconds: number;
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

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_COUNT;
}
