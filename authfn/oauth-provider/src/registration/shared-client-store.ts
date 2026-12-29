import type { createStoreBackedAuthFnCredentialPlacementIndex } from 'authfn/core/credential-placement';
import type { OAuthRegisteredClient, OAuthRegisteredClientStore } from '../types.js';
import {
  isPlainObject,
  isPublicClientName,
  isRegistrableRedirectUri,
  isStringArray,
  MAX_REGISTERED_REDIRECT_URIS
} from './metadata.js';

const KEY_PREFIX = 'authfn:oauth-provider:registered-client:';

/** Checks stored metadata independently of the receiving region's redirect policy. */
export function isStoredRegisteredClient(value: unknown, clientId: string): value is OAuthRegisteredClient {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<OAuthRegisteredClient>;
  return record.clientId === clientId &&
    record.createdAt instanceof Date && Number.isFinite(record.createdAt.getTime()) &&
    (record.name === undefined || isPublicClientName(record.name)) &&
    isStringArray(record.redirectUris) && record.redirectUris.length > 0 &&
    record.redirectUris.length <= MAX_REGISTERED_REDIRECT_URIS &&
    record.redirectUris.every((uri) => isRegistrableRedirectUri(uri, {
      allowLocalhostLoopback: true,
      allowedNativeSchemes: [uri.slice(0, uri.indexOf(':'))]
    }));
}

function parseClient(value: string, clientId: string): OAuthRegisteredClient | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || typeof parsed.createdAt !== 'string') return null;
  const record = { ...parsed, createdAt: new Date(parsed.createdAt) };
  return isStoredRegisteredClient(record, clientId) && record.createdAt.toISOString() === parsed.createdAt ? record : null;
}

/** Stores registrations without expiry. Supply an app-scoped KV adapter with read-after-write consistency. */
export function createKVOAuthRegisteredClientStore(
  store: Parameters<typeof createStoreBackedAuthFnCredentialPlacementIndex>[0]
): OAuthRegisteredClientStore {
  return {
    async create({ clientId, name, redirectUris, createdAt }) {
      const { inserted } = await store.setIfAbsent({
        key: KEY_PREFIX + clientId,
        value: JSON.stringify({ clientId, name, redirectUris, createdAt: createdAt.toISOString() })
      });
      if (!inserted) throw new Error('OAuth client ID is already registered');
    },
    async find(clientId) {
      const value = await store.get(KEY_PREFIX + clientId);
      return value === null ? null : parseClient(value, clientId);
    }
  };
}
