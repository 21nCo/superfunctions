/**
 * Rate Limiting Middleware
 * Implements RATE-001 through RATE-005: configurable per-endpoint rate limiting
 * with atomic-store, cache-store, and in-memory implementations.
 */

import type { AtomicKVStoreAdapter, AtomicStoreAdapter, KVStoreAdapter } from "@superfunctions/db";
import {
  createInMemoryKVStore,
  createRateLimiter,
  type RateLimitConfig as SharedRateLimitConfig,
  type RateLimitEventInput,
  type RateLimitNearEvent,
  type RateLimiter as SharedRateLimiter,
} from "@superfunctions/middleware/rate-limit";

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
}

export interface RateLimiter {
  check(key: string, maxRequests: number, windowSeconds: number, event?: RateLimitEventInput): Promise<RateLimitResult>;
}

export interface NearLimitOptions {
  nearLimit: SharedRateLimitConfig["nearLimit"];
  onNearLimit?: (event: RateLimitNearEvent) => void | Promise<void>;
}

function nearLimitConfig(options?: NearLimitOptions): Pick<SharedRateLimitConfig, "nearLimit" | "observability"> {
  if (!options?.nearLimit) return {};
  const { nearLimit, onNearLimit } = options;
  return {
    nearLimit,
    // The near-limit event is the only event the shared limiter sends.
    observability: onNearLimit && { events: (event) => onNearLimit(event as RateLimitNearEvent) },
  };
}

const sharedDefaults = { windowMs: 60_000, maxRequests: 0, keyPrefix: "ratelimit:" };

// Counters are plain numbers at ratelimit:{endpoint}:{clientKey}:{windowId}.
const storedCounter = {
  ...sharedDefaults,
  fixedWindowAlignment: "epoch",
  epochCounterFormat: "compact",
} as const;

async function checkLimit(
  limiter: SharedRateLimiter,
  key: string,
  maxRequests: number,
  windowSeconds: number,
  event?: RateLimitEventInput,
  minimum = 0,
): Promise<RateLimitResult> {
  const limit = Math.max(minimum, Math.min(Math.floor(maxRequests), Number.MAX_SAFE_INTEGER) || 0);
  const { allowed, remaining } = await limiter.check({
    key,
    limit,
    windowSeconds,
    ...event,
  });
  return { allowed, remaining: allowed ? remaining + (maxRequests - limit) : remaining };
}

export class AtomicRateLimiter implements RateLimiter {
  private limiter: SharedRateLimiter;

  constructor(atomicStore: AtomicStoreAdapter, options?: NearLimitOptions) {
    // check() at cost 1 needs only incr.
    this.limiter = createRateLimiter({
      ...storedCounter,
      ...nearLimitConfig(options),
      atomicStore: atomicStore as AtomicKVStoreAdapter,
    });
  }

  check(key: string, maxRequests: number, windowSeconds: number, event?: RateLimitEventInput): Promise<RateLimitResult> {
    return checkLimit(this.limiter, key, maxRequests, windowSeconds, event);
  }
}

export class CacheRateLimiter implements RateLimiter {
  private limiter: SharedRateLimiter;

  constructor(cacheStore: KVStoreAdapter, options?: NearLimitOptions) {
    this.limiter = createRateLimiter({
      ...storedCounter,
      ...nearLimitConfig(options),
      persistence: {
        // Some caches answer undefined for a missing key, or the parsed number.
        async get(key: string) {
          const value: unknown = await cacheStore.get(key);
          return value == null ? null : String(value);
        },
        set: (input: Parameters<KVStoreAdapter["set"]>[0]) => cacheStore.set(input),
        delete: (key: string) => cacheStore.delete(key),
      },
    });
  }

  check(key: string, maxRequests: number, windowSeconds: number, event?: RateLimitEventInput): Promise<RateLimitResult> {
    return checkLimit(this.limiter, key, maxRequests, windowSeconds, event);
  }
}

export class MemoryRateLimiter implements RateLimiter {
  private limiter: SharedRateLimiter;
  private sweepTimer: ReturnType<typeof setInterval>;

  constructor(sweepIntervalMs = 60_000, options?: NearLimitOptions) {
    const store = createInMemoryKVStore();
    const expiresAt = new Map<string, number>();
    this.limiter = createRateLimiter({
      ...sharedDefaults,
      ...nearLimitConfig(options),
      persistence: {
        get: store.get,
        delete: store.delete,
        async set(input) {
          await store.set(input);
          if (input.ttlSeconds !== undefined) {
            expiresAt.set(input.key, Date.now() + input.ttlSeconds * 1000);
          }
        },
      },
    });

    // The shared store expires entries on read. Sweep idle keys too so they
    // don't accumulate after their clients stop making requests.
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, deadline] of expiresAt) {
        if (now >= deadline) {
          void store.delete(key);
          expiresAt.delete(key);
        }
      }
    }, sweepIntervalMs);
    if (typeof this.sweepTimer === "object" && "unref" in this.sweepTimer) {
      this.sweepTimer.unref();
    }
  }

  check(key: string, maxRequests: number, windowSeconds: number, event?: RateLimitEventInput): Promise<RateLimitResult> {
    // A window without a duration is over at once, so every hit is its first.
    if (windowSeconds <= 0) return Promise.resolve({ allowed: true, remaining: maxRequests - 1 });
    // Local mode has always admitted the first hit of a new window.
    return checkLimit(this.limiter, key, maxRequests, windowSeconds, event, 1);
  }

  destroy(): void {
    clearInterval(this.sweepTimer);
  }
}

/**
 * Rate limit middleware configuration.
 */
export interface RateLimitMiddlewareConfig {
  limiter: RateLimiter;
  maxRequests: number;
  windowSeconds: number;
  endpoints?: Partial<Record<string, { maxRequests: number; windowSeconds: number }>>;
  keyExtractor: (ctx: any) => string | Promise<string>;
}

/**
 * Creates a rate limit middleware function (RATE-001).
 * Returns null if the request is allowed, or a 429 Response if rate-limited.
 * Applied BEFORE JSON body parsing and authorization per spec.
 * `event` goes with the near-limit event of this request.
 */
export function createRateLimitMiddleware(config: RateLimitMiddlewareConfig) {
  return async (endpoint: string, ctx: any, event?: RateLimitEventInput): Promise<Response | null> => {
    const key = await config.keyExtractor(ctx);
    const endpointConfig = config.endpoints?.[endpoint];
    const max = endpointConfig?.maxRequests ?? config.maxRequests;
    const windowSec = endpointConfig?.windowSeconds ?? config.windowSeconds;

    const result = await config.limiter.check(`${endpoint}:${key}`, max, windowSec, event);

    if (!result.allowed) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: "RATE_LIMITED",
            message: "Too many requests",
            // Also in the body: browsers hide Retry-After from cross-origin
            // callers unless the server exposes it.
            details: { path: "$", retryAfterMs: windowSec * 1000 },
          },
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            // SRV-009: Retry-After tells clients how long to wait before retrying
            "Retry-After": String(windowSec),
          },
        },
      );
    }

    return null; // Allowed
  };
}
