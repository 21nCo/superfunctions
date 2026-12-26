/**
 * Rate Limiting Middleware
 * Implements RATE-001 through RATE-005: configurable per-endpoint rate limiting
 * with atomic-store, cache-store, and in-memory implementations.
 */

import type { AtomicKVStoreAdapter, AtomicStoreAdapter, KVStoreAdapter } from "@superfunctions/db";
import {
  createInMemoryKVStore,
  createRateLimiter,
  type RateLimiter as SharedRateLimiter,
} from "@superfunctions/middleware/rate-limit";

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
}

export interface RateLimiter {
  check(key: string, maxRequests: number, windowSeconds: number): Promise<RateLimitResult>;
}

const sharedDefaults = { windowMs: 60_000, maxRequests: 0, keyPrefix: "ratelimit:" };

function epochCounterKey(key: string, windowSeconds: number): string {
  return `${key}:${Math.floor(Date.now() / (windowSeconds * 1000))}`;
}

function createEpochLimiter(windowSeconds: number, increment: (key: string) => Promise<{ value: number }>) {
  // DataFn only calls check(), which needs just incr in epoch mode.
  const counter: Pick<AtomicKVStoreAdapter, "incr"> = {
    incr: ({ key }) => increment(key.slice(0, key.lastIndexOf(":epoch:"))),
  };
  // The input carries DataFn's original window index for both the local lock
  // and the stored counter. Strip the shared limiter's additional suffix.
  return createRateLimiter({
    ...sharedDefaults,
    windowMs: windowSeconds * 1000,
    fixedWindowAlignment: "epoch",
    atomicStore: counter as AtomicKVStoreAdapter,
  });
}

async function checkLimit(
  limiter: SharedRateLimiter,
  key: string,
  maxRequests: number,
  windowSeconds: number,
  minimum = 0,
): Promise<RateLimitResult> {
  const limit = Math.max(minimum, Math.min(Math.floor(maxRequests), Number.MAX_SAFE_INTEGER) || 0);
  const { allowed, remaining } = await limiter.check({
    key,
    limit,
    windowSeconds,
  });
  return { allowed, remaining: allowed ? remaining + (maxRequests - limit) : remaining };
}

export class AtomicRateLimiter implements RateLimiter {
  constructor(private atomicStore: AtomicStoreAdapter) {}

  check(key: string, maxRequests: number, windowSeconds: number): Promise<RateLimitResult> {
    const counterKey = epochCounterKey(key, windowSeconds);
    // The store serializes increments across instances. A request doesn't
    // need to wait for a different request's I/O before using it.
    const limiter = createEpochLimiter(windowSeconds, (key) =>
      this.atomicStore.incr({ key, by: 1, ttlSeconds: windowSeconds }),
    );
    return checkLimit(limiter, counterKey, maxRequests, windowSeconds);
  }
}

export class CacheRateLimiter implements RateLimiter {
  private limiters = new Map<number, SharedRateLimiter>();

  constructor(private cacheStore: KVStoreAdapter) {}

  check(key: string, maxRequests: number, windowSeconds: number): Promise<RateLimitResult> {
    let limiter = this.limiters.get(windowSeconds);
    if (!limiter) {
      // One shared limiter per window duration serializes the read/write
      // pair for that counter within this server. The numeric value is also
      // read by older DataFn instances.
      limiter = createEpochLimiter(windowSeconds, async (key) => {
        const value = Number(await this.cacheStore.get(key) ?? "0") + 1;
        await this.cacheStore.set({ key, value: String(value), ttlSeconds: windowSeconds });
        return { value };
      });
      this.limiters.set(windowSeconds, limiter);
    }
    return checkLimit(limiter, epochCounterKey(key, windowSeconds), maxRequests, windowSeconds);
  }
}

export class MemoryRateLimiter implements RateLimiter {
  private limiter: SharedRateLimiter;
  private sweepTimer: ReturnType<typeof setInterval>;

  constructor(sweepIntervalMs = 60_000) {
    const store = createInMemoryKVStore();
    const expiresAt = new Map<string, number>();
    this.limiter = createRateLimiter({
      ...sharedDefaults,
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

  check(key: string, maxRequests: number, windowSeconds: number): Promise<RateLimitResult> {
    // Local mode has always admitted the first hit of a new window.
    return checkLimit(this.limiter, key, maxRequests, windowSeconds, 1);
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
 */
export function createRateLimitMiddleware(config: RateLimitMiddlewareConfig) {
  return async (endpoint: string, ctx: any): Promise<Response | null> => {
    const key = await config.keyExtractor(ctx);
    const endpointConfig = config.endpoints?.[endpoint];
    const max = endpointConfig?.maxRequests ?? config.maxRequests;
    const windowSec = endpointConfig?.windowSeconds ?? config.windowSeconds;

    const result = await config.limiter.check(`${endpoint}:${key}`, max, windowSec);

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
