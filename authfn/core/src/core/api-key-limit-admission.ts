import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { AtomicKVStoreAdapter } from '@superfunctions/db';
import { createRateLimiter } from '@superfunctions/middleware/rate-limit';
import type { AuthFnRuntimeConfig } from '../types.js';
import { AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS, getEffectiveApiKeyRateLimit, type ApiKeyAdmission } from './api-keys.js';
import { assertValidApiKeyRateLimitConfig } from './api-key-rate-limits.js';
import { AuthFnConfigError } from './errors.js';

type ApiKeyAdmissionCheck = Parameters<ApiKeyAdmission>[0];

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
 * fails and is never allowed. `config` needs the server's `database`,
 * `namespace` and `apiKeyRateLimit`.
 */
export function createApiKeyRateLimitAdmission(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'observability' | 'apiKeyRateLimit'>,
  { atomicStore, cost }: ApiKeyRateLimitAdmissionOptions
): ApiKeyAdmission {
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
  const createLimiter = () => ({
    limiter: createRateLimiter({
      windowMs: 60_000,
      maxRequests: 0,
      keyPrefix: 'authfn-api-key:',
      maxCost: 1_000_000,
      strict: true,
      atomicStore: store
    }),
    /** When each unfinished check began, about the oldest first. */
    pending: new Set<{ since: number }>()
  });
  let current = createLimiter();

  return async (check) => {
    const since = Date.now();
    const rateLimit = await getEffectiveApiKeyRateLimit(config, check);
    if (!rateLimit) throw new AuthFnConfigError('apiKeyRateLimit was removed', { option: 'apiKeyRateLimit' });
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
      const { allowed } = await startOfCheck.run(since, () => limiter.check({
        key: check.key.keyId, namespace: bucketNamespace(config, check.key), cost: units, ...rateLimit
      }));
      return { code: allowed ? 'admitted' : 'rate_limited' };
    } finally {
      pending.delete(started);
    }
  };
}

/** Hashed as one list: an owner or identity can be any text, and no two lists give the same input. */
function bucketNamespace(
  config: Pick<AuthFnRuntimeConfig, 'namespace'>,
  { userId, externalIdentity }: ApiKeyAdmissionCheck['key']
): string {
  return createHash('sha256').update(JSON.stringify([config.namespace ?? 'authfn', userId, externalIdentity])).digest('hex');
}
