import { createHmac, randomBytes } from 'node:crypto';
import type { RootApiKeyScope } from './root-keys.js';

/** Entries kept per database adapter; the least recently used one makes room for a new one. */
export const API_KEY_OWNER_CACHE_MAX_ENTRIES = 10_000;

/**
 * Remembers whose key a verified secret is, so that the next check can read
 * the key and its owner together. An entry is a hint and grants nothing: the
 * two rows are read on every check. It is found only with the scope it was
 * made for, so a caller cannot tell from the queries or their time that a key
 * outside its own scope was checked before.
 */
export class ApiKeyOwnerCache {
  /** An owner's ID, or null for an unowned key. No secret and no stored hash is in a key or a value. */
  readonly entries = new Map<string, string | null>();
  // Made on first use: Cloudflare Workers refuse random values while a module loads.
  readonly #hmacKey = randomBytes(32);

  entryKey(namespace: string, scope: RootApiKeyScope, secretHash: string): string {
    const parts = scope.type === 'tenant' ? [scope.type, scope.userId, scope.externalIdentity] : [scope.type];
    return createHmac('sha256', this.#hmacKey).update(JSON.stringify([namespace, parts, secretHash])).digest('base64');
  }

  /** Undefined when nothing is remembered. */
  get(key: string): string | null | undefined {
    const userId = this.entries.get(key);
    if (userId !== undefined) this.set(key, userId);
    return userId;
  }

  set(key: string, userId: string | null): void {
    // A map keeps insertion order, so its first key is the least recently used one.
    this.entries.delete(key);
    this.entries.set(key, userId);
    if (this.entries.size > API_KEY_OWNER_CACHE_MAX_ENTRIES) {
      this.entries.delete(this.entries.keys().next().value!);
    }
  }
}

const caches = new WeakMap<object, ApiKeyOwnerCache>();

/** The one cache of a database adapter; it is dropped together with the adapter. */
export function apiKeyOwnerCacheOf(database: object): ApiKeyOwnerCache {
  let cache = caches.get(database);
  if (!cache) caches.set(database, cache = new ApiKeyOwnerCache());
  return cache;
}
