import type { AuthFnApiKeyRecord } from '../types.js';
import { hashSecret } from './sessions.js';

/**
 * What a root key covers, fixed when it is issued: one tenant (an owner's
 * `externalIdentity`; a null `userId` is the unowned keys' owner) or the whole
 * installation (the AuthFn namespace).
 */
export type RootApiKeyScope =
  | { type: 'tenant'; userId: string | null; externalIdentity: string }
  | { type: 'installation' };

export type ApiKeyRole = 'customer' | 'root';

const ROOT_HASH = /^root-(tenant|installation):/;

/**
 * The stored hash of a root key's secret. The prefix is the key's role: every
 * customer path looks a key up by the plain SHA-256 hex of the secret, which
 * never has one, so it cannot find a root key, and a root lookup cannot find a
 * customer key. Nothing changes a stored hash, so a key keeps its role. The
 * prefix names the kind of scope too, so a tenant key stored without its
 * tenant covers nothing instead of everything.
 */
export function hashRootApiKeySecret(secret: string, type: RootApiKeyScope['type']): string {
  return `root-${type}:${hashSecret(secret)}`;
}

/** The kind of scope of a stored root key; null for a customer key. */
export function readRootApiKeyType(record: Pick<AuthFnApiKeyRecord, 'secretHash'>): RootApiKeyScope['type'] | null {
  return (ROOT_HASH.exec(record.secretHash)?.[1] ?? null) as RootApiKeyScope['type'] | null;
}

export function readApiKeyRole(record: Pick<AuthFnApiKeyRecord, 'secretHash'>): ApiKeyRole {
  return readRootApiKeyType(record) === null ? 'customer' : 'root';
}

/** The scope of a stored root key; null for a customer key, and for a root key whose row does not fit its kind. */
export function readRootApiKeyScope(
  record: Pick<AuthFnApiKeyRecord, 'secretHash' | 'userId' | 'externalIdentity'>
): RootApiKeyScope | null {
  const type = readRootApiKeyType(record);
  const userId = record.userId ?? null;
  const externalIdentity = record.externalIdentity ?? null;
  if (type === 'tenant' && externalIdentity !== null) return { type, userId, externalIdentity };
  return type === 'installation' && userId === null && externalIdentity === null ? { type } : null;
}
