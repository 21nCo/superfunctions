import type { ConditionalKVStoreAdapter } from '@superfunctions/db';
import {
  AuthFnConfigError,
  AuthFnConflictError,
  AuthFnPlacementDirectoryUnavailableError,
  AuthFnValidationError
} from './errors.js';
import type { AuthFnGatewayIdentity, AuthFnRouteClassification } from './gateway-routing.js';
import { hashSecret } from './sessions.js';

/** Distinct from the identity placement keyspace (`authfn:placement:`). */
const CREDENTIAL_PLACEMENT_KEY_PREFIX = 'authfn:credential-placement:';
const CREDENTIAL_HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_IDENTITY_KEY_LENGTH = 512;
const MAX_BEARER_CREDENTIAL_LENGTH = 4096;
// RFC 6750 section 2.1: `Bearer` 1*SP b64token, with a case-insensitive scheme.
const BEARER_AUTHORIZATION_PATTERN = /^bearer +([A-Za-z0-9\-._~+/]+=*)$/i;
const RETIRE_ATTEMPTS = 3;

/**
 * Routing hint that maps a stored credential hash to the stable identity key
 * whose placement serves it. It never certifies the credential: the regional
 * cell still verifies it on every request.
 */
export interface AuthFnCredentialPlacementEntry {
  /** `hashAuthFnCredential` output (lowercase hex SHA-256); never the credential itself. */
  credentialHash: string;
  identityKey: string;
  /** ISO-8601 instant after which the entry no longer routes. */
  expiresAt: string;
  /** Set once the credential is retired; a retired entry never routes again. */
  retiredAt?: string;
}

export interface AuthFnCredentialPlacementWrite {
  credentialHash: string;
  identityKey: string;
  expiresAt: Date | string;
}

export interface AuthFnCredentialPlacementWriteResult {
  /** `unchanged` when an identical entry was already indexed (an idempotent retry). */
  status: 'inserted' | 'unchanged';
  entry: AuthFnCredentialPlacementEntry;
}

export interface AuthFnCredentialPlacementRetireResult {
  /** `absent` when nothing is indexed, `unchanged` when the entry was already retired. */
  status: 'retired' | 'unchanged' | 'absent';
}

export interface AuthFnCredentialPlacementIndex {
  /** Returns the routable entry, or null when it is absent, expired, retired or unreadable. */
  resolve(credentialHash: string): Promise<AuthFnCredentialPlacementEntry | null>;
  /**
   * Indexes a credential once. Repeating an identical write is idempotent, even
   * after the entry has expired (it stays unroutable); a first write with an
   * elapsed expiry is refused. Any other write for an indexed hash, including
   * one after retirement, throws `AuthFnConflictError` and leaves the stored
   * identity unchanged.
   */
  put(input: AuthFnCredentialPlacementWrite): Promise<AuthFnCredentialPlacementWriteResult>;
  /**
   * Permanently stops a credential from routing. Idempotent; refuses (with
   * `AuthFnConflictError`) to retire an entry that belongs to another identity.
   */
  retire(input: { credentialHash: string; identityKey: string }): Promise<AuthFnCredentialPlacementRetireResult>;
}

export interface AuthFnCredentialPlacementIndexOptions {
  now?: () => Date;
}

/** The stored credential hash the index keys on (the same hash AuthFn stores for sessions and API keys). */
export function hashAuthFnCredential(credential: string): string {
  return hashSecret(credential);
}

/** Fixture and single-process index with the same semantics as the store-backed index. */
export function createInMemoryAuthFnCredentialPlacementIndex(
  options: AuthFnCredentialPlacementIndexOptions & { entries?: AuthFnCredentialPlacementWrite[] } = {}
): AuthFnCredentialPlacementIndex {
  const now = options.now ?? (() => new Date());
  const entries = new Map<string, AuthFnCredentialPlacementEntry>();
  for (const input of options.entries ?? []) {
    const entry = requireUnexpired(normalizeWrite(input), now);
    if (entries.has(entry.credentialHash)) throw conflict();
    entries.set(entry.credentialHash, entry);
  }
  return {
    async resolve(credentialHash) {
      const entry = entries.get(credentialHash);
      return entry && isRoutable(entry, credentialHash, now) ? { ...entry } : null;
    },
    async put(input) {
      const entry = normalizeWrite(input);
      const existing = entries.get(entry.credentialHash);
      if (existing) return { status: compareWrite(existing, entry), entry: { ...existing } };
      entries.set(entry.credentialHash, requireUnexpired(entry, now));
      return { status: 'inserted', entry: { ...entry } };
    },
    async retire(input) {
      const { credentialHash, identityKey } = normalizeRetire(input);
      const existing = entries.get(credentialHash);
      if (!existing) return { status: 'absent' };
      if (existing.identityKey !== identityKey) throw conflict();
      if (existing.retiredAt !== undefined) return { status: 'unchanged' };
      entries.set(credentialHash, { ...existing, retiredAt: now().toISOString() });
      return { status: 'retired' };
    }
  };
}

/**
 * Composes the credential index over any conditional KV adapter, in its own
 * keyspace. Reads enforce each entry's expiry themselves, so routing never
 * depends on adapter cleanup. Records are written without an adapter TTL:
 * the record is also the ownership and retirement fence for its hash, and
 * an adapter that evicted it at expiry would let a conflicting identity claim
 * the hash or re-index a retired credential. Purging expired records is a
 * deliberate retention decision for the issuance slice, not adapter cleanup.
 *
 * The adapter's reads must be strongly consistent (read-after-write): an
 * eventually consistent read can miss a just-written retirement or
 * ownership record, routing a retired credential or reporting a conflicting
 * write as new. With the DynamoDB lookup-store adapter, set
 * `consistentRead: true`. The regional cell still verifies every credential,
 * so a stale entry is refused there.
 */
export function createStoreBackedAuthFnCredentialPlacementIndex(
  store: ConditionalKVStoreAdapter,
  options: AuthFnCredentialPlacementIndexOptions = {}
): AuthFnCredentialPlacementIndex {
  if (!store.compareAndSet) {
    throw new AuthFnConfigError('AuthFn credential placement requires compareAndSet support');
  }
  const compareAndSet = store.compareAndSet.bind(store);
  const now = options.now ?? (() => new Date());
  return {
    async resolve(credentialHash) {
      if (!CREDENTIAL_HASH_PATTERN.test(credentialHash)) return null;
      const entry = parseEntry(await store.get(credentialKey(credentialHash)));
      return entry && isRoutable(entry, credentialHash, now) ? entry : null;
    },
    async put(input) {
      const entry = normalizeWrite(input);
      const key = credentialKey(entry.credentialHash);
      let raw: string | null | undefined;
      if (isExpired(entry, now)) {
        // An elapsed expiry may only confirm an accepted write; it never inserts.
        raw = await store.get(key);
        if (raw === null) requireUnexpired(entry, now);
      } else {
        const result = await store.setIfAbsent({ key, value: JSON.stringify(entry) });
        if (result.inserted) return { status: 'inserted', entry };
        raw = result.existing ?? await store.get(key);
      }
      const existing = parseEntry(raw);
      // An unreadable or vanished record is not proof of a compatible claim.
      if (!existing || existing.credentialHash !== entry.credentialHash) throw conflict();
      return { status: compareWrite(existing, entry), entry: existing };
    },
    async retire(input) {
      const { credentialHash, identityKey } = normalizeRetire(input);
      const key = credentialKey(credentialHash);
      for (let attempt = 0; attempt < RETIRE_ATTEMPTS; attempt += 1) {
        const raw = await store.get(key);
        if (raw === null) return { status: 'absent' };
        const existing = parseEntry(raw);
        if (!existing || existing.credentialHash !== credentialHash || existing.identityKey !== identityKey) {
          throw conflict();
        }
        if (existing.retiredAt !== undefined) return { status: 'unchanged' };
        const retired = { ...existing, retiredAt: now().toISOString() };
        const result = await compareAndSet({ key, expected: raw, value: JSON.stringify(retired) });
        if (result.updated) return { status: 'retired' };
      }
      throw new AuthFnConflictError('Credential placement changed while it was being retired');
    }
  };
}

export interface AuthFnBearerIdentityResolverOptions {
  index: AuthFnCredentialPlacementIndex;
}

/**
 * Resolves a gateway routing identity from an `Authorization: Bearer` header
 * through the credential placement index. It returns null for a missing,
 * malformed, unknown, expired or retired credential so the gateway answers
 * every one of them with the same host challenge. The identity never permits
 * initial placement and does not mean the credential is valid; the regional
 * cell verifies it.
 */
export function createAuthFnBearerIdentityResolver(
  options: AuthFnBearerIdentityResolverOptions
): (request: Request, classification?: AuthFnRouteClassification) => Promise<AuthFnGatewayIdentity | null> {
  const { index } = options;
  return async (request) => {
    const credential = readBearerCredential(request.headers.get('authorization'));
    if (!credential) return null;
    const credentialHash = hashAuthFnCredential(credential);
    let entry: AuthFnCredentialPlacementEntry | null;
    try {
      entry = await index.resolve(credentialHash);
    } catch {
      throw new AuthFnPlacementDirectoryUnavailableError('Credential placement index is unavailable');
    }
    if (!entry || entry.credentialHash !== credentialHash || !isValidIdentityKey(entry.identityKey)) return null;
    return { identityKey: entry.identityKey, allowInitialPlacement: false };
  };
}

function readBearerCredential(header: string | null): string | null {
  if (!header || header.length > MAX_BEARER_CREDENTIAL_LENGTH + 16) return null;
  const match = BEARER_AUTHORIZATION_PATTERN.exec(header);
  const credential = match?.[1];
  return credential && credential.length <= MAX_BEARER_CREDENTIAL_LENGTH ? credential : null;
}

/** Validates a write's shape; first-time writes also go through `requireUnexpired`. */
function normalizeWrite(input: AuthFnCredentialPlacementWrite): AuthFnCredentialPlacementEntry {
  const { credentialHash, identityKey } = normalizeRetire(input);
  const expiresAt = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
  const expiresAtMs = expiresAt.getTime();
  if (!Number.isFinite(expiresAtMs)) {
    throw new AuthFnValidationError('Credential placement expiry is invalid');
  }
  return { credentialHash, identityKey, expiresAt: expiresAt.toISOString() };
}

function isExpired(entry: AuthFnCredentialPlacementEntry, now: () => Date): boolean {
  return Date.parse(entry.expiresAt) <= now().getTime();
}

function requireUnexpired(
  entry: AuthFnCredentialPlacementEntry,
  now: () => Date
): AuthFnCredentialPlacementEntry {
  if (isExpired(entry, now)) {
    throw new AuthFnValidationError('Credential placement expiry must be in the future', { reason: 'expired' });
  }
  return entry;
}

function normalizeRetire(input: { credentialHash: string; identityKey: string }) {
  if (typeof input.credentialHash !== 'string' || !CREDENTIAL_HASH_PATTERN.test(input.credentialHash)) {
    throw new AuthFnValidationError('Credential placement requires a stored credential hash');
  }
  if (!isValidIdentityKey(input.identityKey)) {
    throw new AuthFnValidationError('Credential placement requires a trimmed identity key');
  }
  return { credentialHash: input.credentialHash, identityKey: input.identityKey };
}

/** The write rules, applied to stored records too so an invalid record never routes. */
function isValidIdentityKey(identityKey: unknown): identityKey is string {
  return typeof identityKey === 'string'
    && identityKey.length > 0
    && identityKey.length <= MAX_IDENTITY_KEY_LENGTH
    && identityKey === identityKey.trim();
}

function compareWrite(
  existing: AuthFnCredentialPlacementEntry,
  entry: AuthFnCredentialPlacementEntry
): 'unchanged' {
  if (
    existing.retiredAt !== undefined
    || existing.identityKey !== entry.identityKey
    || existing.expiresAt !== entry.expiresAt
  ) {
    throw conflict();
  }
  return 'unchanged';
}

function isRoutable(
  entry: AuthFnCredentialPlacementEntry,
  credentialHash: string,
  now: () => Date
): boolean {
  return entry.credentialHash === credentialHash
    && entry.retiredAt === undefined
    && Date.parse(entry.expiresAt) > now().getTime();
}

function credentialKey(credentialHash: string): string {
  return `${CREDENTIAL_PLACEMENT_KEY_PREFIX}${credentialHash}`;
}

function parseEntry(value: string | null | undefined): AuthFnCredentialPlacementEntry | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<AuthFnCredentialPlacementEntry>;
    if (
      typeof parsed.credentialHash !== 'string'
      || !CREDENTIAL_HASH_PATTERN.test(parsed.credentialHash)
      || !isValidIdentityKey(parsed.identityKey)
      || typeof parsed.expiresAt !== 'string'
      || !Number.isFinite(Date.parse(parsed.expiresAt))
      || (parsed.retiredAt !== undefined && typeof parsed.retiredAt !== 'string')
    ) return null;
    return {
      credentialHash: parsed.credentialHash,
      identityKey: parsed.identityKey,
      expiresAt: parsed.expiresAt,
      ...(parsed.retiredAt !== undefined ? { retiredAt: parsed.retiredAt } : {})
    };
  } catch {
    return null;
  }
}

function conflict(): AuthFnConflictError {
  return new AuthFnConflictError('Credential placement is already indexed differently');
}
