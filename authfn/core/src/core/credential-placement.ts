import type { ConditionalKVStoreAdapter } from '@superfunctions/db';
import { assertAuthRequestBodyLimit } from '../http/body-limit.js';
import {
  AuthFnConfigError,
  AuthFnConflictError,
  AuthFnError,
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
  /** Writes a retired entry atomically, even after expiry. Only `locate` can read it. */
  locateOnly?: boolean;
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
   * Returns the entry of a hash, also when it is expired or retired. Only for
   * requests that end a credential's life; required by
   * `createAuthFnOAuthRequestIdentityResolver`.
   */
  locate?(credentialHash: string): Promise<AuthFnCredentialPlacementEntry | null>;
  /**
   * Indexes a credential once. Repeating an identical write is idempotent, even
   * after the entry has expired (it stays unroutable); a first write with an
   * elapsed expiry is refused on ordinary writes. Any other write for an indexed hash, including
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

/** Derives an OAuth code's placement key from its stored hash. */
export function hashAuthFnOAuthCodePlacement(codeHash: string): string {
  // The separator is outside the bearer credential alphabet.
  return hashAuthFnCredential(`oauth-code:${codeHash}`);
}

/** Fixture and single-process index with the same semantics as the store-backed index. */
export function createInMemoryAuthFnCredentialPlacementIndex(
  options: AuthFnCredentialPlacementIndexOptions & { entries?: AuthFnCredentialPlacementWrite[] } = {}
): AuthFnCredentialPlacementIndex {
  const now = options.now ?? (() => new Date());
  const entries = new Map<string, AuthFnCredentialPlacementEntry>();
  for (const input of options.entries ?? []) {
    const entry = requireUnexpired(normalizeWrite(input, now), now);
    if (entries.has(entry.credentialHash)) throw conflict();
    entries.set(entry.credentialHash, entry);
  }
  return {
    async resolve(credentialHash) {
      const entry = entries.get(credentialHash);
      return entry && isRoutable(entry, credentialHash, now) ? { ...entry } : null;
    },
    async locate(credentialHash) {
      const entry = entries.get(credentialHash);
      return entry ? { ...entry } : null;
    },
    async put(input) {
      const entry = normalizeWrite(input, now);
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
    async locate(credentialHash) {
      if (!CREDENTIAL_HASH_PATTERN.test(credentialHash)) return null;
      const raw = await store.get(credentialKey(credentialHash));
      if (raw === null) return null;
      const entry = parseEntry(raw);
      // A damaged record is no proof that the credential is unknown, so a revocation must not report success.
      if (entry?.credentialHash !== credentialHash) {
        throw new AuthFnPlacementDirectoryUnavailableError('Credential placement record is unreadable');
      }
      return entry;
    },
    async put(input) {
      const entry = normalizeWrite(input, now);
      const key = credentialKey(entry.credentialHash);
      let raw: string | null | undefined;
      if (!entry.retiredAt && isExpired(entry, now)) {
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
    return credential ? lookUpIdentity(hashAuthFnCredential(credential), (hash) => index.resolve(hash)) : null;
  };
}

async function lookUpIdentity(
  credentialHash: string,
  read: (credentialHash: string) => Promise<AuthFnCredentialPlacementEntry | null>
): Promise<AuthFnGatewayIdentity | null> {
  let entry: AuthFnCredentialPlacementEntry | null;
  try {
    entry = await read(credentialHash);
  } catch {
    throw new AuthFnPlacementDirectoryUnavailableError('Credential placement index is unavailable');
  }
  if (entry === null) return null;
  if (entry?.credentialHash !== credentialHash || !isValidIdentityKey(entry.identityKey)) {
    throw new AuthFnPlacementDirectoryUnavailableError('Credential placement record is unreadable');
  }
  return { identityKey: entry.identityKey, allowInitialPlacement: false };
}

export interface AuthFnOAuthRequestIdentityResolverOptions {
  /** Must implement `locate`, as both indexes of this package do. */
  index: AuthFnCredentialPlacementIndex;
  /** The gateway's `basePath`. Defaults to `/auth`. */
  basePath?: string;
}

/**
 * Resolves a gateway routing identity from the code or token in the form body
 * of `POST /oauth/token` and `POST /oauth/revoke`, also a used or expired one,
 * so its home region can end the grant. It returns null for any other request
 * and for an unknown credential, and throws for a body without a readable one.
 * As with a bearer token, only the regional cell verifies the credential.
 */
export function createAuthFnOAuthRequestIdentityResolver(
  options: AuthFnOAuthRequestIdentityResolverOptions
): (request: Request, classification?: AuthFnRouteClassification) => Promise<AuthFnGatewayIdentity | null> {
  const { index, basePath } = options;
  if (typeof index.locate !== 'function') {
    // Falling back to `resolve` would silently stop a replayed credential from ending its grant.
    throw new AuthFnConfigError('AuthFn OAuth request routing requires a credential placement index with locate');
  }
  return async (request) => {
    const endpoint = matchOAuthCredentialEndpoint(request, basePath);
    if (!endpoint) return null;
    const { credential, parameter } = await readOAuthCredential(request, endpoint);
    const hash = hashAuthFnCredential(credential);
    return lookUpIdentity(parameter === 'code' ? hashAuthFnOAuthCodePlacement(hash) : hash, (key) => index.locate!(key));
  };
}

const OAUTH_CREDENTIAL_ENDPOINTS = ['/oauth/token', '/oauth/revoke'] as const;
export type OAuthCredentialEndpoint = typeof OAUTH_CREDENTIAL_ENDPOINTS[number];

/** The OAuth provider endpoint whose form body carries the routed credential, or null. */
export function matchOAuthCredentialEndpoint(request: Request, basePath = '/auth'): OAuthCredentialEndpoint | null {
  if (request.method !== 'POST') return null;
  const path = new URL(request.url).pathname.replace(/\/$/, '');
  const base = basePath.replace(/\/$/, '');
  return OAUTH_CREDENTIAL_ENDPOINTS.find((endpoint) => path === `${base}${endpoint}`) ?? null;
}

/** Reads the credential of a token or revocation request. An error never names a submitted value. */
export async function readOAuthCredential(
  request: Request,
  endpoint: OAuthCredentialEndpoint
): Promise<{ parameter: 'code' | 'refresh_token' | 'token'; credential: string }> {
  const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') {
    throw new AuthFnValidationError('Request body must be application/x-www-form-urlencoded');
  }
  let body: string;
  try {
    await assertAuthRequestBodyLimit(request);
    body = await request.text();
  } catch (error) {
    throw error instanceof AuthFnError ? error : new AuthFnValidationError('Request body could not be read');
  }
  const params = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(body)) {
    if (params.has(name)) throw new AuthFnValidationError('A request parameter must not be repeated');
    params.set(name, value);
  }
  const parameter = endpoint === '/oauth/revoke' ? 'token' : grantParameter(params.get('grant_type'));
  const credential = params.get(parameter);
  if (!credential) throw new AuthFnValidationError(`Parameter ${parameter} is required`);
  return { parameter, credential };
}

function grantParameter(grantType: string | undefined): 'code' | 'refresh_token' {
  if (grantType === 'authorization_code') return 'code';
  if (grantType === 'refresh_token') return 'refresh_token';
  if (!grantType) throw new AuthFnValidationError('Parameter grant_type is required');
  throw new AuthFnValidationError('This grant type is not supported', { reason: 'unsupported_grant_type' });
}

function readBearerCredential(header: string | null): string | null {
  if (!header || header.length > MAX_BEARER_CREDENTIAL_LENGTH + 16) return null;
  const match = BEARER_AUTHORIZATION_PATTERN.exec(header);
  const credential = match?.[1];
  return credential && credential.length <= MAX_BEARER_CREDENTIAL_LENGTH ? credential : null;
}

/** Validates a write's shape; first-time writes also go through `requireUnexpired`. */
function normalizeWrite(input: AuthFnCredentialPlacementWrite, now: () => Date): AuthFnCredentialPlacementEntry {
  const { credentialHash, identityKey } = normalizeRetire(input);
  const expiresAt = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
  const expiresAtMs = expiresAt.getTime();
  if (!Number.isFinite(expiresAtMs)) {
    throw new AuthFnValidationError('Credential placement expiry is invalid');
  }
  const entry = { credentialHash, identityKey, expiresAt: expiresAt.toISOString() };
  return input.locateOnly ? { ...entry, retiredAt: now().toISOString() } : entry;
}

function isExpired(entry: AuthFnCredentialPlacementEntry, now: () => Date): boolean {
  return Date.parse(entry.expiresAt) <= now().getTime();
}

function requireUnexpired(
  entry: AuthFnCredentialPlacementEntry,
  now: () => Date
): AuthFnCredentialPlacementEntry {
  if (!entry.retiredAt && isExpired(entry, now)) {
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
    (existing.retiredAt === undefined) !== (entry.retiredAt === undefined)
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
