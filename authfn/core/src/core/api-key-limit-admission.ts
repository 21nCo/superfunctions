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

  // Windows start at a key's first request, not at fixed times: those count
  // refused requests too, which would hold back a raised limit, and start a new
  // count for every changed window.
  const createLimiter = () => createRateLimiter({
    windowMs: 60_000,
    maxRequests: 0,
    keyPrefix: 'authfn-api-key:',
    maxCost: 1_000_000,
    strict: true,
    atomicStore
  });
  let limiter = createLimiter();

  return async (check) => {
    const rateLimit = await getEffectiveApiKeyRateLimit(config, check);
    if (!rateLimit) throw new AuthFnConfigError('apiKeyRateLimit was removed', { option: 'apiKeyRateLimit' });
    // The limiter takes a missing cost as 1; a function that returns none is a mistake.
    const units = cost === undefined ? 1 : await cost(check) ?? Number.NaN;
    const current = limiter;
    // The limiter checks one key's requests in turn, so a store call that never
    // ends would hold up all later ones. A new limiter goes on from the stored counts.
    const timer = setTimeout(() => {
      if (limiter === current) limiter = createLimiter();
    }, AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    try {
      const { allowed } = await current.check({
        key: check.key.keyId, namespace: bucketNamespace(config, check.key), cost: units, ...rateLimit
      });
      return { code: allowed ? 'admitted' : 'rate_limited' };
    } finally {
      clearTimeout(timer);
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
