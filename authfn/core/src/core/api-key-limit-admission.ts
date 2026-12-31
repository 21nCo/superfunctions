import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { AtomicKVStoreAdapter } from '@superfunctions/db';
import { createRateLimiter } from '@superfunctions/middleware/rate-limit';
import type { AuthFnRuntimeConfig } from '../types.js';
import { WITHIN_LIMIT } from './api-key-decision-events.js';
import { AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS, getEffectiveApiKeyRateLimit, type ApiKeyAdmission } from './api-keys.js';
import { assertValidApiKeyRateLimitConfig, type ApiKeyRateLimit, type ApiKeyRateLimitStatus } from './api-key-rate-limits.js';
import { AuthFnConfigError } from './errors.js';

type ApiKeyAdmissionCheck = Parameters<ApiKeyAdmission>[0];
type CountedKey = Pick<ApiKeyAdmissionCheck['key'], 'keyId' | 'userId' | 'externalIdentity'>;

export interface ApiKeyRateLimitAdmissionOptions {
  /**
   * Holds the counts. Servers that check the same keys need one shared store,
   * such as `createSqlAtomicKVStore` of `@superfunctions/db/adapters/sql-kv`.
   */
  atomicStore: AtomicKVStoreAdapter & Required<Pick<AtomicKVStoreAdapter, 'compareAndSet'>>;
  /**
   * What a request takes from the key's limit: a whole number from 1 to
   * 1,000,000, and 1 without this function. Above 1 the store also needs
   * `incrIfAtMost`. Any other answer fails the check.
   */
  cost?: (check: ApiKeyAdmissionCheck) => number | Promise<number>;
}

/**
 * An `apiKeyAdmission` step that holds every key to its limit in force
 * (`getEffectiveApiKeyRateLimit`), read again for each request. Each key has
 * its own count. A failure to read the limit or to count throws, so the check
 * fails and is never allowed. Its `readStatus` reads the same count without
 * changing it, for `getApiKeyRateLimitStatus`. `config` needs the server's `database`,
 * `namespace` and `apiKeyRateLimit`.
 */
export function createApiKeyRateLimitAdmission(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'observability' | 'apiKeyRateLimit'>,
  { atomicStore, cost }: ApiKeyRateLimitAdmissionOptions
): ApiKeyAdmission & Required<Pick<ApiKeyAdmission, 'readStatus'>> {
  if (!config.apiKeyRateLimit) {
    throw new AuthFnConfigError('Admission by API key rate limit needs apiKeyRateLimit', { option: 'apiKeyRateLimit' });
  }
  assertValidApiKeyRateLimitConfig(config.apiKeyRateLimit);
  // The limiter would count in this process alone without a store.
  if (typeof atomicStore?.get !== 'function' || typeof atomicStore.compareAndSet !== 'function') {
    throw new AuthFnConfigError('Admission by API key rate limit needs an atomicStore with compareAndSet', { option: 'atomicStore' });
  }
  if (cost !== undefined && typeof cost !== 'function') {
    throw new AuthFnConfigError('The cost of an API key request must be a function', { option: 'cost' });
  }

  // The limiter lets a count expire with the window it was written under, and a
  // window made longer later would then start from nothing. The count holds its
  // own start, so it is kept without an expiry: one small entry per key.
  const { incrIfAtMost } = atomicStore as { incrIfAtMost?: unknown };
  /** When the running check began. One that has already failed for its time must not count, under a limit that may have changed. */
  const startOfCheck = new AsyncLocalStorage<number>();
  const isOver = (since: number) => Date.now() - since >= AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS;
  const store = {
    get: (key: string) => atomicStore.get(key),
    compareAndSet: async ({ key, expected, value }: Parameters<typeof atomicStore.compareAndSet>[0]) => {
      if (isOver(startOfCheck.getStore()!)) throw new Error('The check took too long');
      return atomicStore.compareAndSet({ key, expected, value });
    },
    // Never called with these windows; without it the limiter refuses a cost above 1.
    incrIfAtMost
  } as unknown as AtomicKVStoreAdapter;
  // Windows start at a key's first request, not at fixed times: those count
  // refused requests too, which would hold back a raised limit, and start a new
  // count for every changed window.
  const limiterOver = (counts: AtomicKVStoreAdapter) => createRateLimiter({
    windowMs: 60_000,
    maxRequests: 0,
    keyPrefix: 'authfn-api-key:',
    maxCost: 1_000_000,
    strict: true,
    atomicStore: counts
  });
  const createLimiter = () => ({
    limiter: limiterOver(store),
    /** When each unfinished check began, about the oldest first. */
    pending: new Set<{ since: number }>()
  });
  let current = createLimiter();

  /** A key's count and the limit in force, for the check and the status alike. */
  const bucketOf = async (key: CountedKey) => {
    const rateLimit = await getEffectiveApiKeyRateLimit(config, { key });
    if (!rateLimit) throw new AuthFnConfigError('apiKeyRateLimit was removed', { option: 'apiKeyRateLimit' });
    return { key: key.keyId, namespace: bucketNamespace(config, key), ...rateLimit };
  };

  const admit = async (check: ApiKeyAdmissionCheck) => {
    const since = Date.now();
    const bucket = await bucketOf(check.key);
    // The limiter takes a missing cost as 1; a function that returns none is a mistake.
    const units = cost === undefined ? 1 : await cost(check) ?? Number.NaN;
    // The limiter checks one key's requests in turn, so a store call that never
    // ends would hold up all later ones. A new limiter goes on from the stored
    // counts. No timer: on Workers it would end with the request that set it.
    const [oldest] = current.pending;
    if (oldest && isOver(oldest.since)) current = createLimiter();
    const { limiter, pending } = current;
    const started = { since };
    pending.add(started);
    try {
      const { allowed, ...left } = await startOfCheck.run(since, () => limiter.check({ ...bucket, cost: units }));
      if (allowed) return Object.assign({ code: 'admitted' as const }, { [WITHIN_LIMIT]: true });
      const rateLimit = describeStatus(bucket, left);
      // No wait makes room for a request that costs more than the whole limit.
      if (units > bucket.limit) return { code: 'rate_limited' as const, rateLimit };
      const seconds = Math.ceil((Date.parse(left.resetAt) - Date.now()) / 1_000);
      return { code: 'rate_limited' as const, retryAfterSeconds: Math.min(Math.max(seconds, 1), bucket.windowSeconds), rateLimit };
    } finally {
      pending.delete(started);
    }
  };

  // Every write ends here, so reading a status cannot change a count.
  const readOnlyStore: AtomicKVStoreAdapter = {
    get: async (key) => {
      const value: unknown = await atomicStore.get(key);
      // The limiter would take any other empty answer for an unused key.
      if (value === null || typeof value === 'string') return value;
      throw new TypeError('The store gave no count');
    },
    set: async () => undefined,
    delete: async () => undefined,
    setIfAbsent: async () => ({ inserted: true }),
    compareAndSet: async () => ({ updated: true }),
    incr: async () => ({ value: 1 })
  };
  return Object.assign(admit, {
    readStatus: async (key: CountedKey) => {
      const bucket = await bucketOf(key);
      // Asks what a request of cost 1 would get, then gives back the 1 that was
      // not stored. A limiter of its own, so that no check waits for a read.
      const { allowed, remaining, resetAt } = await limiterOver(readOnlyStore).check(bucket);
      return describeStatus(bucket, { remaining: allowed ? remaining + 1 : remaining, resetAt });
    }
  });
}

/** A full budget means that no window runs: one starts with the first request it counts. */
function describeStatus(
  { limit, windowSeconds }: ApiKeyRateLimit,
  { remaining, resetAt }: { remaining: number; resetAt: string }
): ApiKeyRateLimitStatus {
  return { limit, windowSeconds, remaining, resetAt: remaining === limit ? null : resetAt };
}

/** Hashed as one list: an owner or identity can be any text, and no two lists give the same input. */
function bucketNamespace(
  config: Pick<AuthFnRuntimeConfig, 'namespace'>,
  { userId, externalIdentity }: CountedKey
): string {
  return createHash('sha256').update(JSON.stringify([config.namespace ?? 'authfn', userId, externalIdentity])).digest('hex');
}
