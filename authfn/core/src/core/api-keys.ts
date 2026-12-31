import { createHmac, randomBytes } from 'node:crypto';
import type { WhereClause } from '@superfunctions/db';
import type {
  AuthFnApiKeyRecord,
  AuthFnApiKeySession,
  AuthFnRuntimeConfig,
  AuthFnUserRecord
} from '../types.js';
import { openUsageHandle, QUOTA_HOLD, sealUsageHandle } from './api-key-usage-handle.js';
import { apiKeyOwnerCacheOf, type KnownApiKey } from './api-key-owner-cache.js';
import { describeApiKeyQuota, readApiKeyQuota, type ApiKeyQuotaStatus } from './api-key-quotas.js';
import {
  assertValidApiKeyRateLimit,
  assertValidApiKeyRateLimitConfig,
  isIsoTime,
  readApiKeyRateLimitRefusal,
  readApiKeyRateLimitStatus,
  readStoredApiKeyRateLimit,
  resolveApiKeyRateLimit,
  type ApiKeyRateLimit,
  type ApiKeyRateLimitRefusal,
  type ApiKeyRateLimitStatus
} from './api-key-rate-limits.js';
import { isNotFoundError, updateRowOutcome } from './conditional-update.js';
import {
  awaitAuthFnPlacementDeadline,
  indexAuthFnCredentialPlacements,
  retireAuthFnCredentialPlacements,
  selectAuthFnCredentialPlacement,
  storedApiKey,
  type AuthFnCredentialPlacementSource,
  type AuthFnResolvedCredentialPlacement,
  type AuthFnStoredCredentialStatus
} from './credential-placement-lifecycle.js';
import {
  AuthFnApiKeyRevokedError,
  AuthFnConfigError,
  AuthFnConflictError,
  AuthFnError,
  AuthFnNotFoundError,
  AuthFnValidationError
} from './errors.js';
import {
  AUTHFN_DATABASE_KEY_MAX_LENGTH,
  AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
  assertAuthFnDatabaseKeyLength
} from './limits.js';
import {
  hashRootApiKeySecret,
  readApiKeyRole,
  readRootApiKeyScope,
  readRootApiKeyType,
  type ApiKeyRole,
  type RootApiKeyScope
} from './root-keys.js';
import { emitAuthEvent, eventRequestId } from './observability.js';
import { assertRegisteredScopes, readStoredScopeGrant } from './scopes.js';
import { hashSecret } from './sessions.js';
import { findUserById, isAuthFnUserDisabled } from './users.js';

export { readApiKeyRole, type ApiKeyRole, type RootApiKeyScope } from './root-keys.js';
export type { ApiKeyQuotaStatus } from './api-key-quotas.js';
export {
  resolveApiKeyRateLimit,
  type ApiKeyRateLimit,
  type ApiKeyRateLimitConfig,
  type ApiKeyRateLimitRefusal,
  type ApiKeyRateLimitStatus
} from './api-key-rate-limits.js';

export interface CreateApiKeyInput {
  /** Explicit null creates an unowned key for a trusted service principal. */
  userId: string | null;
  name: string;
  /**
   * The customer, organization or tenant this key is for, as your application
   * names it (at most 255 characters). Scoped to `userId`; keys may share it.
   */
  externalIdentity?: string;
  /**
   * Each entry must be a scope from `config.scopes`, `<owner>:*` for a
   * registered owner, or `*`; anything else is rejected with
   * `AUTHFN_VALIDATION_ERROR`. Omitted scopes grant nothing.
   */
  scopes?: string[];
  metadata?: Record<string, unknown>;
  expiresAt?: Date;
}

export interface CreatedApiKey {
  keyId: string;
  secret: string;
  record: AuthFnApiKeyRecord;
}

export interface SanitizedApiKey {
  id: string;
  userId?: string | null;
  name?: string;
  externalIdentity: string | null;
  /** A `root` key never authenticates a customer request, and a `customer` key never acts as a root key. */
  role: ApiKeyRole;
  /** What a root key covers; null for a customer key. */
  rootScope: RootApiKeyScope | null;
  /** Leading characters of the secret; null for a key created before schema v5. */
  displayPrefix: string | null;
  enabled: boolean;
  scopes?: string[];
  metadata?: Record<string, unknown>;
  expiresAt?: Date | null;
  revokedAt?: Date | null;
  lastUsedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** What `listApiKeys` and `getApiKey` return for a key. */
export interface ApiKeyDetail extends SanitizedApiKey {
  /** The key's own state when it was read; the first that applies of revoked, expired and disabled. */
  status: ApiKeyStatus;
  /** The key this one was issued to replace by `rotateApiKey`; null for any other key. */
  replacesKeyId: string | null;
  /** The key issued to replace this one; this key works until it is revoked. */
  replacedByKeyId: string | null;
}

export type ApiKeyStatus = 'active' | 'disabled' | 'expired' | 'revoked';

/**
 * Whose keys a call may read or change: one owner's, or an operator's view.
 * AuthFn does not decide who is an operator: pass `operator: true` only after
 * your application has authorized the caller. An operator reaches every key of
 * the namespace, or with `userId` one owner's keys (null: unowned service keys,
 * without the root keys of the installation).
 */
export type ApiKeyReadScope =
  | { userId: string; operator?: false }
  | { operator: true; userId?: string | null };

/** The fields of a key that can change. An omitted field keeps its value. */
export interface UpdateApiKeyInput {
  name?: string;
  /** Replaces the stored scopes; validated as in `createApiKey`. A root key has none and refuses them. */
  scopes?: string[];
  /** Replaces the stored metadata as a whole. */
  metadata?: Record<string, unknown>;
  /** Null removes the expiry. */
  expiresAt?: Date | null;
}

export interface IssueRootApiKeyInput {
  name: string;
  /** The tenant or installation the key is bound to for good. */
  rootScope: RootApiKeyScope;
  metadata?: Record<string, unknown>;
  expiresAt?: Date;
}

/**
 * Who a root key's secret stands for. It is not a session: it has no actor and
 * no scopes, and it reaches only what `rootScope` names.
 */
export interface RootApiKeyPrincipal {
  type: 'root-key';
  keyId: string;
  rootScope: RootApiKeyScope;
  expiresAt?: Date;
}

/** Who a key verified by `verifyApiKey` is for. Its name, metadata, display prefix and dates of use are not part of it. */
export interface VerifiedApiKey {
  keyId: string;
  /** The key's owner; null for an unowned key. */
  userId: string | null;
  /** The owner's customer, organization or tenant; null for a key that names none. */
  externalIdentity: string | null;
  expiresAt: Date | null;
}

/** Usage that an `apiKeyAdmission` step holds for one admitted request. */
export interface ApiKeyReservation {
  /**
   * From AuthFn's quota step: a handle that only `commitApiKeyUsage` and `cancelApiKeyUsage` can read, for the key it
   * was made for. From a step of your own: the ID that it returned.
   */
  id: string;
  /** Settle the reservation before this time, as `toISOString` writes it. */
  expiresAt: string;
}

/**
 * What `verifyApiKey` found. The codes are stable. `invalid` is the whole
 * answer for a key outside the caller's scope, as for one that does not exist.
 */
export type ApiKeyVerification =
  | {
      code: 'allowed';
      key: VerifiedApiKey;
      /** What the key grants, for `requireScopes`: `<owner>:<action>`, `<owner>:*` or `*`. */
      scopes: string[];
      /** Only when `apiKeyAdmission` reserved usage for this request. */
      reservation?: ApiKeyReservation;
    }
  | { code: 'disabled' | 'expired' | 'revoked'; key: VerifiedApiKey }
  /** The key may act, but `apiKeyAdmission` refused this request. */
  | { code: 'usage_exceeded'; key: VerifiedApiKey }
  /** An earlier request with the same operation key still holds its units (`active`) or is counted (`committed`). */
  | { code: 'operation_repeated'; key: VerifiedApiKey; state: ApiKeyOperationState }
  | {
      code: 'rate_limited';
      key: VerifiedApiKey;
      /** As in `ApiKeyRateLimitRefusal`. */
      retryAfterSeconds?: number;
      rateLimit?: ApiKeyRateLimitStatus;
    }
  | { code: 'invalid' };

export type ApiKeyOperationState = 'active' | 'committed';

/** What a policy is asked about: a key that may act now. The request has not been counted yet, and holds nothing. */
export interface ApiKeyPolicyCheck {
  code: 'allowed';
  key: VerifiedApiKey;
  /** What the key grants, for `hasScopes`: `<owner>:<action>`, `<owner>:*` or `*`. */
  scopes: string[];
}

/**
 * Only `allowed: true` lets the request go on. A refusal whose `category` ends with `_unavailable` says that the policy
 * could not decide, and fails the check like an error. What `createKeyPolicyEvaluator` of `@secfn/server` answers fits.
 */
export type ApiKeyPolicyDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly category?: string };

/** Decides whether one request may use its key for what it asks, such as by the key's scopes and the client's address. */
export type ApiKeyPolicy = (check: ApiKeyPolicyCheck) => ApiKeyPolicyDecision | Promise<ApiKeyPolicyDecision>;

/** What `verifyApiKey` finds, besides an `ApiKeyVerification`, when the `policy` of the call refused the request. */
export interface ApiKeyPolicyDenial {
  code: 'policy_denied';
  key: VerifiedApiKey;
}

export interface VerifyApiKeyOptions {
  now?: () => Date;
  /** The request the event belongs to. */
  requestId?: string;
  operationKey?: string;
}

const API_KEY_ADMISSION_REFUSALS = ['rate_limited', 'usage_exceeded', 'operation_repeated'] as const;

export type ApiKeyAdmissionRefusal = typeof API_KEY_ADMISSION_REFUSALS[number];

/**
 * Decides whether one request may use a key that `verifyApiKey` found allowed,
 * as a rate limit or a quota does. It never gets the key's secret or hash.
 */
export interface ApiKeyAdmission {
  (check: {
    key: VerifiedApiKey;
    /** The root key that asks, and its scope. */
    root: Pick<RootApiKeyPrincipal, 'keyId' | 'rootScope'>;
    /**
     * Only for a request with an `operationKey`: a hash that is the same for the same key and operation key, and
     * different for any other. Nothing else can be read from it.
     */
    operation?: string;
  }): ApiKeyAdmissionResult | Promise<ApiKeyAdmissionResult>;
  /**
   * Reads where a key stands with its rate limit, without counting anything,
   * for `getApiKeyRateLimitStatus`. The step that `createApiKeyRateLimitAdmission`
   * makes has it; copy it to a step of your own that calls that one.
   */
  readStatus?: (key: Pick<VerifiedApiKey, 'keyId' | 'userId' | 'externalIdentity'>) => Promise<ApiKeyRateLimitStatus>;
  /**
   * Ends a reservation that the step made for the payer of `key`, for `commitApiKeyUsage` and `cancelApiKeyUsage`.
   * Asked only about a reservation of AuthFn's quota step, with BillFn's ID.
   * The step that `createApiKeyQuotaAdmission` makes has it; copy it to a step of your own that calls that one.
   * At `deadline`, a time of `performance.now()`, the caller is told that it failed: BillFn must not be asked from then on.
   */
  settle?: (
    action: 'commit' | 'cancel', key: VerifiedApiKey, reservationId: string, deadline: number
  ) => Promise<ApiKeyUsageCommitCode | ApiKeyUsageCancelCode>;
  /**
   * Reads the quota of `key` without reserving anything, for `getApiKeyQuota`: the resource and what BillFn's
   * `getUsageQuota` answered for it, which AuthFn checks afterwards; null for a key without a quota.
   * The step that `createApiKeyQuotaAdmission` makes has it; copy it to a step of your own that calls that one.
   */
  readQuota?: (key: VerifiedApiKey) => Promise<{ resource: string; quota: unknown } | null>;
}

/** `cancelled`: the hold was given back before. `not_found`: this key has no such reservation. */
export type ApiKeyUsageCommitCode = 'committed' | 'expired' | 'cancelled' | 'not_found';

/** `ended`: the reservation holds nothing any more. One that was committed before stays counted. */
export type ApiKeyUsageCancelCode = 'ended' | 'not_found';

/** The rate limit details count only for `rate_limited`. */
export interface ApiKeyAdmissionResult extends ApiKeyRateLimitRefusal {
  code: 'admitted' | ApiKeyAdmissionRefusal;
  /** Counts only for `admitted`. A plain object with both fields of its own and no `then`; anything else fails the check. */
  reservation?: ApiKeyReservation;
  /** Counts only for `operation_repeated`, which needs it: without a valid one the check fails. */
  state?: ApiKeyOperationState;
}

/** Longest a pending answer of `apiKeyAdmission` or one of its functions is awaited; past it the call fails, and a late answer is ignored. */
export const AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS = 3_000;

/** Who reads a key's quota, or reads or sets its rate limit: an owner, an operator, or what `authenticateRootApiKey` returned for the caller. */
export type ApiKeyRateLimitAccess = ApiKeyReadScope | Pick<RootApiKeyPrincipal, 'keyId' | 'rootScope'>;

export interface ApiKeyRateLimitDetail {
  /** The key's own setting as stored; null for none. */
  override: ApiKeyRateLimit | null;
  /** The limit in force, inside the bounds; null without `apiKeyRateLimit`. */
  effective: ApiKeyRateLimit | null;
}

export interface RotateApiKeyInput {
  /** The new key's expiry; the old key's when omitted, none when null. */
  expiresAt?: Date | null;
}

export interface ListApiKeysOptions {
  /** Returns only the keys issued for this identity. */
  externalIdentity?: string;
  /** Page size; `AUTHFN_API_KEY_PAGE_LIMIT` by default and at most. */
  limit?: number;
  /** The previous page's `nextCursor`. */
  cursor?: string;
  now?: () => Date;
}

export interface ApiKeyPage {
  keys: ApiKeyDetail[];
  /** Null on the last page. */
  nextCursor: string | null;
}

/** The most keys one page holds. A higher requested limit is lowered to it. */
export const AUTHFN_API_KEY_PAGE_LIMIT = 100;

export interface CreateApiKeyOptions {
  now?: () => Date;
  secretPrefix?: string;
  /**
   * An opted-in cell's credential placement (`resolveAuthFnCredentialPlacement`).
   * Defaults to the cell's configured one when `config` is the full AuthFn
   * runtime config; null turns it off. An owned key is indexed before it is
   * stored and returned; an index failure stores and returns nothing
   * (`AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE`).
   */
  credentialPlacement?: AuthFnResolvedCredentialPlacement | null;
}

export async function createApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'scopes'>,
  input: CreateApiKeyInput,
  options?: CreateApiKeyOptions
): Promise<CreatedApiKey> {
  return issueApiKey(config, createIdentifier('key'), null, input, options);
}

/**
 * Issues a root key bound to one tenant or to the installation. It can verify
 * customer keys there, settle the usage that was reserved for them, read their
 * quota, which is that of who pays, and read and set their rate limits, and
 * nothing else: it authenticates no customer request. An owner can issue one for their own tenants, an operator
 * for the owners in `issuer`, and only an operator of the whole namespace for
 * the installation; any other scope fails like a missing key. The binding
 * never changes, and `rotateApiKey` carries it over.
 */
export async function issueRootApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'scopes'>,
  issuer: ApiKeyReadScope,
  input: IssueRootApiKeyInput,
  options?: Pick<CreateApiKeyOptions, 'now' | 'secretPrefix'>
): Promise<CreatedApiKey> {
  assertValidReadScope(issuer);
  const { type, userId, externalIdentity } = readRootScopeInput(input.rootScope);
  if (!coversOwner(issuer, userId, type === 'installation')) {
    throw new AuthFnNotFoundError('Root key scope not found');
  }
  const { name, metadata, expiresAt } = input;
  if (metadata !== undefined) assertValidMetadata(metadata);
  return issueApiKey(config, createIdentifier('key'), type, { userId, externalIdentity, name, metadata, expiresAt }, options);
}

async function issueApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'scopes'>,
  keyId: string,
  /** The kind of root key to issue; null for a customer key. */
  rootType: RootApiKeyScope['type'] | null,
  input: CreateApiKeyInput,
  options?: CreateApiKeyOptions,
  rotation?: {
    /** The replaced key's own setting. */
    rateLimit: ApiKeyRateLimit | null;
    /** Runs right before the key is stored; throwing stores nothing. */
    assertStorable: () => void;
  }
): Promise<CreatedApiKey> {
  assertValidApiKeyName(input.name);
  assertValidApiKeyExpiry(input.expiresAt);
  assertValidExternalIdentity(input.externalIdentity);
  const scopes = input.scopes === undefined
    ? undefined
    : assertRegisteredScopes(config.scopes, input.scopes);
  let userId = input.userId;
  if (userId !== null) {
    const userIdLength = Array.from(userId).length;
    assertAuthFnDatabaseKeyLength(
      userId,
      'userId',
      AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
    );
    const legacyUser = userIdLength > AUTHFN_DATABASE_KEY_MAX_LENGTH
      ? await findUserById(config, userId)
      : null;
    userId = legacyUser
      ? assertAuthFnDatabaseKeyLength(
          userId,
          'userId',
          AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
        )
      : assertAuthFnDatabaseKeyLength(userId, 'userId');
  }
  const now = options?.now?.() ?? new Date();
  const { secret, displayPrefix } = createApiKeySecret(options?.secretPrefix, rootType !== null);
  const record: AuthFnApiKeyRecord = {
    id: keyId,
    userId,
    name: input.name,
    externalIdentity: input.externalIdentity ?? null,
    secretHash: rootType === null ? hashSecret(secret) : hashRootApiKeySecret(secret, rootType),
    displayPrefix,
    enabled: true,
    scopes,
    metadata: input.metadata,
    ...rateLimitColumns(rotation?.rateLimit ?? null),
    expiresAt: input.expiresAt ?? null,
    revokedAt: null,
    lastUsedAt: null,
    createdAt: now,
    updatedAt: now
  };

  const placement = selectAuthFnCredentialPlacement(config, options?.credentialPlacement);
  if (placement && record.expiresAt) assertFutureExpiry(record.expiresAt, now);
  const retire = placement ? await indexAuthFnCredentialPlacements(placement, [storedApiKey(record)]) : undefined;
  let inserted = false;
  try {
    rotation?.assertStorable();
    await keepRowOutOfErrors(() => config.database.create<AuthFnApiKeyRecord>({
      model: 'api_keys',
      data: record,
      namespace: namespace(config)
    }));
    inserted = true;
    if (placement && userId !== null) {
      // Only a confirmed missing owner invalidates an inserted key.
      const owner = await findUserById(config, userId).catch(() => undefined);
      if (owner === null) throw new AuthFnNotFoundError('API key owner not found');
    }
  } catch (error) {
    try {
      // Leave an orphan discoverable by backfill until retirement is confirmed.
      const retired = retire
        ? await awaitAuthFnPlacementDeadline(retire()).then(() => true, () => false)
        : true;
      if (inserted && retired) {
        await keepRowOutOfErrors(() => config.database.deleteMany({
          model: 'api_keys',
          where: [
            { field: 'id', operator: 'eq', value: record.id },
            { field: 'secretHash', operator: 'eq', value: record.secretHash }
          ],
          namespace: namespace(config)
        }), 'The API key could not be deleted');
      }
    } catch {
      // Preserve the issuance error if compensation fails too.
    }
    throw error;
  }

  return {
    keyId: record.id,
    secret,
    record
  };
}

/**
 * Issues a key that replaces one key in `scope`, with the same owner, name,
 * scopes, metadata, external identity and rate limit; a root key is replaced by a root key
 * of the same tenant or installation. The old key keeps working until it
 * is revoked with `revokeApiKeyById`. Only an active key can be rotated, and
 * only once: a revoked, expired, disabled or already replaced key fails with
 * `AUTHFN_CONFLICT`, one outside the scope exactly like a missing one.
 */
export async function rotateApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'scopes'>,
  scope: ApiKeyReadScope,
  keyId: string,
  input: RotateApiKeyInput = {},
  options?: CreateApiKeyOptions & {
    /** The longest lifetime of the new key, counted from now; an expiry it inherits counts too. */
    maxExpiresInSeconds?: number;
  }
): Promise<CreatedApiKey> {
  const now = options?.now?.() ?? new Date();
  const record = await findApiKeyInScope(config, scope, keyId);
  const expiresAt = readRotationExpiry(input, record, now);
  const { status, replacedByKeyId } = await describeApiKey(config, record, now);
  if (status !== 'active') {
    throw new AuthFnConflictError('Only an active API key can be rotated', { keyId, status });
  }
  assertApiKeyLifetime(expiresAt, options?.maxExpiresInSeconds, now);
  // The new ID follows from the old one, so the primary key lets one of two
  // concurrent rotations store its key; the other stores nothing.
  const newKeyId = assertAuthFnDatabaseKeyLength(nextApiKeyId(keyId), 'keyId');
  const alreadyReplaced = () =>
    new AuthFnConflictError('The API key already has a replacement', { keyId, replacedByKeyId: newKeyId });
  if (replacedByKeyId !== null) throw alreadyReplaced();
  const created = await issueApiKey(config, newKeyId, readRootApiKeyType(record), {
    userId: record.userId ?? null,
    name: record.name ?? 'api-key',
    externalIdentity: record.externalIdentity ?? undefined,
    scopes: record.scopes ?? undefined,
    metadata: record.metadata ?? undefined,
    expiresAt: expiresAt ?? undefined
  }, options, {
    rateLimit: readStoredApiKeyRateLimit(record),
    // A requested expiry may have passed since it was read; a dead key would use up the one rotation.
    assertStorable: () => {
      if (input.expiresAt) assertFutureExpiry(input.expiresAt, options?.now?.() ?? new Date());
    }
  }).catch(async (error: unknown) => {
    const stored = await findApiKeyById(config, newKeyId).catch(() => null);
    // Another owner's imported key may hold the ID; the caller must not learn of it.
    throw stored && (stored.userId ?? null) === (record.userId ?? null) ? alreadyReplaced() : error;
  });

  // A key that stopped being active since it was read above must not live on in a replacement.
  const current = await findApiKeyById(config, keyId);
  const currentStatus = current ? readApiKeyStatus(current, options?.now?.() ?? new Date()) : 'revoked';
  if (currentStatus !== 'active') {
    await revokeApiKeyById(config, newKeyId, options);
    throw new AuthFnConflictError('Only an active API key can be rotated', { keyId, status: currentStatus });
  }
  return created;
}

/**
 * One page of the keys in `scope`, as safe metadata, oldest first (creation
 * time in milliseconds, then ID). An operator's read of the whole namespace has
 * no index for this order, so its cost grows with the table.
 */
export async function listApiKeys(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  scope: ApiKeyReadScope,
  options: ListApiKeysOptions = {}
): Promise<ApiKeyPage> {
  const { externalIdentity } = options;
  assertValidReadScope(scope);
  assertValidExternalIdentity(externalIdentity);
  const limit = resolvePageLimit(options.limit);
  const after = options.cursor === undefined ? null : decodeApiKeyCursor(options.cursor);
  const where = [
    ...(scope.userId === undefined ? [] : [{ field: 'userId', operator: 'eq' as const, value: scope.userId }]),
    ...(externalIdentity === undefined
      ? []
      : [{ field: 'externalIdentity', operator: 'eq' as const, value: externalIdentity }]),
    ...(after ? [{ field: 'createdAt', operator: 'gte' as const, value: new Date(after.createdAt) }] : [])
  ];
  const inScope = (record: AuthFnApiKeyRecord) => isInReadScope(record, scope)
    && (externalIdentity === undefined || record.externalIdentity === externalIdentity);

  // A database may sort one millisecond differently from the page order: by
  // microseconds, or by ID without case. A page is therefore cut only from
  // whole milliseconds, sorted here. Reading more replaces the read instead of
  // adding an offset to it, so a key deleted meanwhile cannot hide another.
  // Three extra rows: the cursor's key, one that shows whether another page
  // follows, and one that closes its millisecond.
  for (let size = limit + 3; ; size *= 2) {
    const records = await config.database.findMany<AuthFnApiKeyRecord>({ // NOSONAR S9382: each read replaces the last
      model: 'api_keys',
      where,
      orderBy: [
        { field: 'createdAt', direction: 'asc' },
        { field: 'id', direction: 'asc' }
      ],
      limit: size,
      namespace: namespace(config)
    });
    const complete = records.length < size;
    const openTime = complete ? Infinity : apiKeyPosition(records[records.length - 1]).createdAt;
    const found = records
      .filter((record) => inScope(record) && apiKeyPosition(record).createdAt < openTime)
      .filter((record) => after === null || compareApiKeyPositions(apiKeyPosition(record), after) > 0)
      .sort((left, right) => compareApiKeyPositions(apiKeyPosition(left), apiKeyPosition(right)));
    if (complete || found.length > limit) {
      const page = found.slice(0, limit);
      const now = options.now?.() ?? new Date();
      return {
        keys: await describeApiKeys(config, page, now),
        nextCursor: found.length > limit ? encodeApiKeyCursor(apiKeyPosition(page[page.length - 1])) : null
      };
    }
  }
}

/**
 * One key in `scope`, as safe metadata. A key outside the scope fails exactly
 * like a missing one.
 */
export async function getApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  scope: ApiKeyReadScope,
  keyId: string,
  options?: { now?: () => Date }
): Promise<ApiKeyDetail> {
  return describeApiKey(config, await findApiKeyInScope(config, scope, keyId), options?.now?.() ?? new Date());
}

/**
 * Changes the given fields of one key in `scope`. Each field is stored on its
 * own, so concurrent updates of different fields all last, and the last write
 * of one field wins. A key outside the scope fails exactly like a missing one,
 * and a revoked key fails with `AUTHFN_CONFLICT`.
 */
export async function updateApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'scopes'>,
  scope: ApiKeyReadScope,
  keyId: string,
  input: UpdateApiKeyInput,
  options?: {
    now?: () => Date;
    /**
     * An opted-in cell's credential placement; defaults as for `createApiKey`.
     * An owned key's index entry keeps the expiry it was issued with, so with
     * a placement an expiry later than the current one is refused. Of two
     * concurrent updates the last one still wins; neither can pass the entry's.
     */
    credentialPlacement?: AuthFnResolvedCredentialPlacement | null;
  }
): Promise<ApiKeyDetail> {
  const record = await findApiKeyInScope(config, scope, keyId);
  const changes = readApiKeyChanges(config, input, readApiKeyRole(record));
  if (
    changes.expiresAt !== undefined
    && storedApiKey(record).userId !== null
    && selectAuthFnCredentialPlacement(config, options?.credentialPlacement)
    && expiryTime(changes.expiresAt) > expiryTime(record.expiresAt)
  ) {
    throw new AuthFnConflictError('A key with a credential placement cannot expire later than it does now', {
      keyId,
      field: 'expiresAt'
    });
  }
  return changeApiKey(config, record, changes, options?.now?.() ?? new Date());
}

/**
 * Disables or enables one key in `scope`. A disabled key fails its next
 * authentication and can be enabled again. Refusals are those of `updateApiKey`.
 */
export async function setApiKeyEnabled(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  scope: ApiKeyReadScope,
  keyId: string,
  enabled: boolean,
  options?: { now?: () => Date }
): Promise<ApiKeyDetail> {
  if (typeof enabled !== 'boolean') {
    throw new AuthFnValidationError('enabled must be a boolean', { field: 'enabled' });
  }
  const record = await findApiKeyInScope(config, scope, keyId);
  return changeApiKey(config, record, { enabled }, options?.now?.() ?? new Date());
}

/**
 * The rate limit of one customer key. A missing key, one that `access` does not
 * cover, and for the holder of a root key any root key, fail alike.
 */
export async function getApiKeyRateLimit(
  config: ApiKeyRateLimitReadConfig,
  access: ApiKeyRateLimitAccess,
  keyId: string
): Promise<ApiKeyRateLimitDetail> {
  return describeApiKeyRateLimit(config, await findRateLimitedApiKey(config, access, keyId));
}

/**
 * Where one customer key stands with its rate limit, from the counts that
 * `config.apiKeyAdmission` keeps. It counts nothing and starts no window. Null
 * without `apiKeyRateLimit`. Refusals are those of `getApiKeyRateLimit`; a count
 * that cannot be read fails, and is never reported as unused.
 */
export async function getApiKeyRateLimitStatus(
  config: ApiKeyRateLimitReadConfig & Pick<AuthFnRuntimeConfig, 'apiKeyAdmission'>,
  access: ApiKeyRateLimitAccess,
  keyId: string
): Promise<ApiKeyRateLimitStatus | null> {
  const { id, userId, externalIdentity } = await findRateLimitedApiKey(config, access, keyId);
  if (!config.apiKeyRateLimit) return null;
  const { apiKeyAdmission } = config;
  if (typeof apiKeyAdmission?.readStatus !== 'function') {
    throw new AuthFnConfigError('The status of an API key rate limit needs an apiKeyAdmission with readStatus', {
      option: 'apiKeyAdmission'
    });
  }
  return askInTime(async () => {
    // It can be the host's own, so only the known fields are passed on.
    const status = readApiKeyRateLimitStatus(await apiKeyAdmission.readStatus!({
      keyId: id, userId: userId ?? null, externalIdentity: externalIdentity ?? null
    }));
    if (!status) throw new TypeError('Unknown rate limit status');
    return status;
  }, 'The API key rate limit status could not be read');
}

/**
 * Where one customer key stands with its quota, as BillFn says it at this moment. It reserves and counts nothing, and
 * does not mark the key as used; a disabled, expired or revoked key can be read too. Refusals are those of
 * `getApiKeyRateLimit`, before BillFn is asked. A quota that cannot be read, or is malformed, fails and is never made up.
 */
export async function getApiKeyQuota(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'apiKeyAdmission'>,
  access: ApiKeyRateLimitAccess,
  keyId: string
): Promise<ApiKeyQuotaStatus> {
  const byRootKey = isRootAccess(access);
  if (!byRootKey) assertValidReadScope(access);
  const record = byRootKey
    ? await findCustomerKeyInRootScope(config, access.rootScope, keyId)
    : await findCoveredApiKey(config, keyId, (key) => isInReadScope(key, access),
        access.userId === undefined ? [] : [{ field: 'userId', operator: 'eq', value: access.userId }]);
  if (!record) throw new AuthFnNotFoundError('API key not found', { keyId });
  if (readApiKeyRole(record) === 'root') throw new AuthFnValidationError('A root key has no quota', { field: 'keyId' });
  const failed = 'The API key quota could not be read';
  const { apiKeyAdmission } = config;
  // It can be a getter of the host. Wrapped, so that a function with a `then` is not awaited.
  const { readQuota } = await askInTime(async () => ({ readQuota: apiKeyAdmission?.readQuota }), failed);
  if (typeof readQuota !== 'function') {
    throw new AuthFnConfigError('The quota of an API key needs an apiKeyAdmission with readQuota', { option: 'apiKeyAdmission' });
  }
  return askInTime(async () => {
    const answer = await readQuota.call(apiKeyAdmission, describeVerifiedKey(record));
    if (answer === null) return { state: 'not_configured' };
    const { resource, quota } = answer;
    return describeApiKeyQuota(readApiKeyQuota(quota, resource));
  }, failed);
}

/**
 * Sets the rate limit of one customer key, or with null removes it. One outside
 * the bounds is refused, never adjusted. The owner and an operator change the
 * same setting, and the last write wins. Emits `authfn.api_key.rate_limit_updated`.
 */
export async function setApiKeyRateLimit(
  config: ApiKeyRateLimitReadConfig,
  access: ApiKeyRateLimitAccess,
  keyId: string,
  rateLimit: ApiKeyRateLimit | null,
  options?: { now?: () => Date; /** The request the event belongs to. */ requestId?: string }
): Promise<ApiKeyRateLimitDetail> {
  if (!config.apiKeyRateLimit) {
    throw new AuthFnConfigError('Setting an API key rate limit needs apiKeyRateLimit', { option: 'apiKeyRateLimit' });
  }
  const bounds = assertValidApiKeyRateLimitConfig(config.apiKeyRateLimit);
  const setting = rateLimit === null ? null : assertValidApiKeyRateLimit(rateLimit, bounds);
  const record = await findRateLimitedApiKey(config, access, keyId);
  const { applied, stored } = await writeUnrevokedApiKey(
    config, keyId, rateLimitColumns(setting), options?.now?.() ?? new Date(), readRateLimitRow
  );
  if (!applied) {
    throw new AuthFnConflictError('A revoked API key cannot be changed', { keyId });
  }
  const actor = isRootAccess(access) ? { rootKeyId: access.keyId } : access.operator ? { operator: true } : {};
  await emitAuthEvent(config, {
    type: 'authfn.api_key.rate_limit_updated',
    requestId: options?.requestId ?? eventRequestId(),
    ...(isRootAccess(access) || access.operator ? {} : { actorId: access.userId, userId: access.userId }),
    outcome: 'updated',
    metadata: { keyId, ...actor, rateLimit: setting, previousRateLimit: readStoredApiKeyRateLimit(record) }
  });
  return describeApiKeyRateLimit(config, stored);
}

/**
 * The limit in force for the key that `apiKeyAdmission` is asked about. It reads
 * the key, so a changed setting counts at once, and fails for a key deleted
 * meanwhile, or one that now has another owner or external identity than `key` names. Null, without a read, when the host set no `apiKeyRateLimit`.
 */
export async function getEffectiveApiKeyRateLimit(
  config: ApiKeyRateLimitReadConfig,
  { key }: { key: Pick<VerifiedApiKey, 'keyId'> & Partial<VerifiedApiKey> }
): Promise<ApiKeyRateLimit | null> {
  if (!config.apiKeyRateLimit) return null;
  const record = await findRateLimitedApiKey(config, { operator: true }, key.keyId);
  const { userId = record.userId, externalIdentity = record.externalIdentity } = key;
  if ((record.userId ?? null) !== (userId ?? null) || (record.externalIdentity ?? null) !== (externalIdentity ?? null)) {
    throw new AuthFnNotFoundError('API key not found', { keyId: key.keyId });
  }
  return (await describeApiKeyRateLimit(config, record)).effective;
}

type ApiKeyRateLimitReadConfig = Pick<
  AuthFnRuntimeConfig,
  'database' | 'namespace' | 'observability' | 'apiKeyRateLimit'
>;

function isRootAccess(access: ApiKeyRateLimitAccess): access is Pick<RootApiKeyPrincipal, 'keyId' | 'rootScope'> {
  return (access as Partial<RootApiKeyPrincipal> | undefined)?.rootScope !== undefined;
}

function rateLimitColumns(setting: ApiKeyRateLimit | null) {
  return { rateLimit: setting?.limit ?? null, rateLimitWindowSeconds: setting?.windowSeconds ?? null };
}

/**
 * Only what is needed: decoding the rest of a row could fail, which would show
 * that a foreign key exists, or hide that a covered one was changed.
 */
function readRateLimitRow(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  keyId: string,
  /** For the read after a write, which is of a covered key. */
  more = ['revokedAt']
): Promise<AuthFnApiKeyRecord | null> {
  return readApiKeyColumns(config, keyId, [...SCOPE_COLUMNS, 'secretHash', 'rateLimit', 'rateLimitWindowSeconds', ...more]);
}

/** All that decides whether a tenant's root key reaches a key. */
const SCOPE_COLUMNS = ['id', 'userId', 'externalIdentity'];

function readApiKeyColumns(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  keyId: string,
  select: string[],
  within: WhereClause[] = []
): Promise<AuthFnApiKeyRecord | null> {
  return keepRowOutOfErrors(() => config.database.findOne<AuthFnApiKeyRecord>({
    model: 'api_keys',
    where: [{ field: 'id', operator: 'eq', value: keyId }, ...within],
    select,
    namespace: namespace(config)
  }), 'The API key could not be read');
}

/**
 * What a step of the host needs of a key that `covers` accepts, and null for any other; `within` leaves other rows out
 * of the query. `covers` is asked for each read, the first time without the key's hash.
 */
async function findCoveredApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  keyId: string,
  covers: (key: AuthFnApiKeyRecord) => boolean,
  within: WhereClause[]
): Promise<AuthFnApiKeyRecord | null> {
  if (!isStorableText(keyId)) return null;
  const read = async (...more: string[]) => {
    const key = await readApiKeyColumns(config, keyId, [...SCOPE_COLUMNS, ...more], within);
    return key?.id === keyId && covers(key) ? key : null;
  };
  // First only what decides the scope: decoding the rest of a foreign row could fail, and show that it exists.
  return await read() && read('secretHash', 'expiresAt').catch(async (error: unknown) => {
    // The hash can say that `covers` refuses the key, so that an expiry that cannot be decoded shows nothing either.
    if (!await read('secretHash')) return null;
    throw error;
  });
}

/** For the holder of a root key, every root key looks like one that does not exist. */
function findCustomerKeyInRootScope(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  scope: RootApiKeyScope | undefined,
  keyId: string
): Promise<AuthFnApiKeyRecord | null> {
  return findCoveredApiKey(
    config, keyId, (key) => coversApiKey(scope, key) && readApiKeyRole(key) !== 'root', filterOfRootScope(scope)
  );
}

async function findRateLimitedApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  access: ApiKeyRateLimitAccess,
  keyId: string
): Promise<AuthFnApiKeyRecord> {
  if (!isRootAccess(access)) assertValidReadScope(access);
  const record = isStorableText(keyId) ? await readRateLimitRow(config, keyId, []) : null;
  const isRootKey = record !== null && readApiKeyRole(record) === 'root';
  if (!record || record.id !== keyId
    || !(isRootAccess(access) ? !isRootKey && coversApiKey(access.rootScope, record) : isInReadScope(record, access))) {
    throw new AuthFnNotFoundError('API key not found', { keyId });
  }
  if (isRootKey) {
    throw new AuthFnValidationError('A root key has no rate limit', { field: 'keyId' });
  }
  return record;
}

async function describeApiKeyRateLimit(
  config: ApiKeyRateLimitReadConfig,
  record: AuthFnApiKeyRecord
): Promise<ApiKeyRateLimitDetail> {
  const override = readStoredApiKeyRateLimit(record);
  if (!config.apiKeyRateLimit) return { override, effective: null };
  const limits = assertValidApiKeyRateLimitConfig(config.apiKeyRateLimit);
  let ownerDefault: ApiKeyRateLimit | null = null;
  if (!override && record.userId != null && limits.ownerDefault) {
    try {
      const value = await limits.ownerDefault({ userId: record.userId });
      ownerDefault = value == null ? null : assertValidApiKeyRateLimit(value);
    } catch {
      // Counts as no owner default, so the host's default or the bounds apply, never no limit.
    }
  }
  return { override, effective: resolveApiKeyRateLimit({ override, ownerDefault, hostDefault: limits.default }, limits) };
}

/**
 * Every key of one owner in one array, for trusted server code. The result is
 * not bounded; use `listApiKeys` to answer a request.
 */
export async function listApiKeysForUser(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  userId: string,
  options?: {
    /** Returns only the keys that this owner issued for the identity. */
    externalIdentity?: string;
  }
): Promise<SanitizedApiKey[]> {
  const externalIdentity = options?.externalIdentity;
  assertValidExternalIdentity(externalIdentity);
  const records = await config.database.findMany<AuthFnApiKeyRecord>({
    model: 'api_keys',
    where: [
      { field: 'userId', operator: 'eq', value: userId },
      ...(externalIdentity === undefined
        ? []
        : [{ field: 'externalIdentity', operator: 'eq' as const, value: externalIdentity }])
    ],
    orderBy: [
      { field: 'createdAt', direction: 'asc' },
      { field: 'id', direction: 'asc' }
    ],
    namespace: namespace(config)
  });

  return records
    // MySQL's default collation also matches another case, accent or trailing space.
    .filter((record) => externalIdentity === undefined || record.externalIdentity === externalIdentity)
    .map((record) => sanitizeApiKeyRecord(record));
}

export async function findApiKeyById(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  keyId: string
): Promise<AuthFnApiKeyRecord | null> {
  return config.database.findOne<AuthFnApiKeyRecord>({
    model: 'api_keys',
    where: [{ field: 'id', operator: 'eq', value: keyId }],
    namespace: namespace(config)
  });
}

/**
 * Revokes one key for good. `userId` limits the call to that owner's keys, and
 * `scope` to a scope; without either the call has an operator's reach, so authorize the caller first.
 * Revoking a revoked key succeeds and keeps its first `revokedAt`.
 */
export async function revokeApiKeyById(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  keyId: string,
  options?: {
    userId?: string;
    /** Limits the call like every other key call; instead of `userId`. */
    scope?: ApiKeyReadScope;
    now?: () => Date;
    /**
     * An opted-in cell's credential placement; defaults as for `createApiKey`.
     * After the key is revoked, its entry is retired so it no longer routes.
     * An index failure, or no confirmation within
     * `AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS`, throws
     * `AuthFnPlacementDirectoryUnavailableError` with the key already
     * revoked; repeating the call retires the entry.
     */
    credentialPlacement?: AuthFnResolvedCredentialPlacement | null;
  }
): Promise<AuthFnApiKeyRecord> {
  const { userId, scope = userId === undefined ? { operator: true } : { userId } } = options ?? {};
  if (options?.scope && userId !== undefined) {
    throw new AuthFnValidationError('Pass either scope or userId', { field: 'scope' });
  }
  const record = await findApiKeyInScope(config, scope, keyId);

  const now = options?.now?.() ?? new Date();
  const revoked = record.revokedAt
    ? record
    : (await writeUnrevokedApiKey(config, keyId, { revokedAt: now }, now)).stored;
  const placement = selectAuthFnCredentialPlacement(config, options?.credentialPlacement);
  if (placement) {
    await retireAuthFnCredentialPlacements(placement, [storedApiKey(revoked)], options?.now ?? now);
  }
  return revoked;
}

/** The one authorization decision of every read and change of a key. */
async function findApiKeyInScope(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  scope: ApiKeyReadScope,
  keyId: string
): Promise<AuthFnApiKeyRecord> {
  assertValidReadScope(scope);
  const record = isStorableText(keyId) ? await findApiKeyById(config, keyId) : null;
  if (!record || record.id !== keyId || !isInReadScope(record, scope)) {
    throw new AuthFnNotFoundError('API key not found', { keyId });
  }
  return record;
}

async function changeApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  { id: keyId }: AuthFnApiKeyRecord,
  changes: Partial<AuthFnApiKeyRecord>,
  now: Date
): Promise<ApiKeyDetail> {
  const { applied, stored } = await writeUnrevokedApiKey(config, keyId, changes, now);
  if (!applied) {
    throw new AuthFnConflictError('A revoked API key cannot be changed', { keyId });
  }
  // An ORM model without the column drops the field silently, and the key would stay enabled.
  if (changes.enabled !== undefined && stored.enabled == null) {
    throw new AuthFnConfigError('The api_keys table does not store enabled; apply AuthFn schema version 5', { keyId });
  }
  return describeApiKey(config, stored, now);
}

/**
 * Writes only the given fields, and only while the key is not revoked, in one
 * statement; then reads the key back.
 */
async function writeUnrevokedApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  keyId: string,
  changes: Partial<AuthFnApiKeyRecord>,
  now: Date,
  readBack = findApiKeyById
): Promise<{ applied: boolean; stored: AuthFnApiKeyRecord }> {
  const outcome = await keepRowOutOfErrors(() => updateRowOutcome(
    config,
    'api_keys',
    keyId,
    [{ field: 'revokedAt', operator: 'eq', value: null }],
    { ...changes, updatedAt: now }
  ));
  const stored = await readBack(config, keyId);
  if (!stored) {
    throw new AuthFnNotFoundError('API key not found', { keyId });
  }
  // Revocation is final: a key that is unrevoked now was unrevoked at the
  // write, whatever the adapter reported about it.
  return { applied: outcome === 'applied' || !stored.revokedAt, stored };
}

/**
 * Runs one write of a key's row, or a lookup or deletion by hash. An adapter's error can hold the row,
 * the secret's hash included, and a failed request reports its error in an
 * event. So only the error's class and code are kept, as the cause.
 */
async function keepRowOutOfErrors<T>(run: () => Promise<T>, message = 'The API key could not be stored'): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const cause = new Error(readErrorCode(error) ?? 'no error code');
    if (error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name)) cause.name = error.name;
    throw new AuthFnError('AUTHFN_INTERNAL_ERROR', message, {
      status: 500,
      retryable: true,
      cause
    });
  }
}

/** The error's code or its cause's, such as `23505`, `P2002` or `SQLITE_BUSY`; never a longer value, such as a hash. */
function readErrorCode(error: unknown): string | undefined {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } | null };
  return [code, cause?.code].find((value): value is string =>
    typeof value === 'string' && /^[A-Z0-9_]{1,40}$/.test(value));
}

/** What a check of a key reads from the config. */
type ApiKeyCheckConfig = Pick<
  AuthFnRuntimeConfig,
  'database' | 'namespace' | 'observability' | 'apiKeyVerificationCache'
>;

export async function authenticateApiKey(
  config: ApiKeyCheckConfig & Pick<AuthFnRuntimeConfig, 'scopes'>,
  secret: string,
  options?: { now?: () => Date; /** The request a failed usage write is reported for. */ requestId?: string }
): Promise<AuthFnApiKeySession | null> {
  const used = await useApiKey(config, [hashSecret(secret)], options);
  if (!used) {
    return null;
  }
  const { owner, record: updatedRecord } = used;
  // Keys stored before 0.6.0 may hold any JSON. The session grant keeps only
  // entries the current registry could grant, and `requireScopes` expands
  // them: a stored `*` covers every registered scope and `<owner>:*` every
  // action of that registered owner. Unregistered entries grant nothing.
  const grantedScopes = readStoredScopeGrant(config.scopes, updatedRecord.scopes);
  // Deprecated `metadata.scopes` keeps every stored string for display; it is
  // never a grant (`requireScopes` reads only `session.scopes`).
  const storedScopes = Array.isArray(updatedRecord.scopes)
    ? updatedRecord.scopes.filter((scope): scope is string => typeof scope === 'string')
    : [];
  const actor = owner
    ? { actorId: owner.id, actorType: 'user' as const }
    : { actorId: updatedRecord.id, actorType: 'api-key' as const };

  return {
    id: updatedRecord.id,
    type: 'api-key',
    subject: { ...actor },
    ...actor,
    credential: { type: 'api-key', id: updatedRecord.id },
    resourceIds: [],
    methods: ['api-key'],
    scopes: [...grantedScopes],
    expiresAt: updatedRecord.expiresAt ?? undefined,
    metadata: {
      ...(updatedRecord.metadata ?? {}),
      // Deprecated: kept for one minor version; read `actorId` instead.
      ownerUserId: owner?.id,
      // Deprecated: read `session.scopes` (checked by `requireScopes`).
      scopes: storedScopes
    }
  };
}

/**
 * Authenticates a root key: the only function that accepts one. Null for
 * anything else, a customer key included, and for a disabled or expired root
 * key or one whose owner cannot act; a revoked one throws
 * `AUTHFN_API_KEY_REVOKED`. The caller must stay within `rootScope`.
 */
export async function authenticateRootApiKey(
  config: ApiKeyCheckConfig,
  secret: string,
  options?: { now?: () => Date; /** The request a failed usage write is reported for. */ requestId?: string }
): Promise<RootApiKeyPrincipal | null> {
  const hashes = (['tenant', 'installation'] as const).map((type) => hashRootApiKeySecret(secret, type));
  const used = await useApiKey(config, hashes, options);
  const rootScope = used && readRootApiKeyScope(used.record);
  if (!rootScope) {
    return null;
  }
  return { type: 'root-key', keyId: used.record.id, rootScope, expiresAt: used.record.expiresAt ?? undefined };
}

/**
 * Verifies a customer key for the holder of a root key. `root` is what
 * `authenticateRootApiKey` returned for the caller with the same `config`. The
 * checks are those of `authenticateApiKey`, and an allowed key is marked as
 * used, except with `apiKeyVerificationCache` when it was marked less than 60
 * seconds ago. A key outside `root.rootScope`, a root key,
 * and any value that is no key give the same `invalid`. With `apiKeyAdmission`,
 * every key found allowed is admitted or refused before it is marked as used.
 * `operationKey` names the client's operation, 1 to 256 visible ASCII characters
 * without spaces, so that the quota step does not reserve for it twice.
 * `policy` decides about this one request. It is asked once about a key that may
 * act, before `apiKeyAdmission`: a request it refuses is not counted, holds
 * nothing and does not mark the key as used. Its answer is never remembered. When
 * it fails or takes too long, so does the check.
 * Emits `authfn.api_key.verified`.
 */
export function verifyApiKey(
  config: VerifyApiKeyConfig,
  root: Pick<RootApiKeyPrincipal, 'keyId' | 'rootScope'>,
  secret: string,
  options: VerifyApiKeyOptions & { policy: ApiKeyPolicy }
): Promise<ApiKeyVerification | ApiKeyPolicyDenial>;
export function verifyApiKey(
  config: VerifyApiKeyConfig,
  root: Pick<RootApiKeyPrincipal, 'keyId' | 'rootScope'>,
  secret: string,
  options?: VerifyApiKeyOptions & { policy?: never }
): Promise<ApiKeyVerification>;
export async function verifyApiKey(
  config: VerifyApiKeyConfig,
  root: Pick<RootApiKeyPrincipal, 'keyId' | 'rootScope'>,
  secret: string,
  options?: VerifyApiKeyOptions & { policy?: ApiKeyPolicy }
): Promise<ApiKeyVerification | ApiKeyPolicyDenial> {
  const operationKey: unknown = options?.operationKey;
  assertOperationKey(operationKey);
  const policy = options?.policy;
  // One that was looked up and not found must not let every request through.
  if (options && 'policy' in options && typeof policy !== 'function') {
    throw new AuthFnConfigError('The policy of an API key check must be a function', { option: 'policy' });
  }
  const checked: ApiKeyCheck = typeof secret === 'string'
    ? await checkApiKeyInRootScope(config, root, hashSecret(secret), options, operationKey, policy)
    : { code: 'invalid' };
  const verification = describeVerification(config, checked);
  const reservation = verification.code === 'allowed' ? verification.reservation : undefined;
  const assertHeld = () => {
    // The units of an expired hold can belong to another request by now.
    if (reservation && isPast(reservation.expiresAt)) throw notAdmitted();
  };
  assertHeld();
  await emitAuthEvent(config, {
    type: 'authfn.api_key.verified',
    requestId: options?.requestId ?? eventRequestId(),
    outcome: verification.code,
    metadata: {
      rootKeyId: root.keyId,
      ...(verification.code === 'invalid' ? {} : { keyId: verification.key.keyId })
    }
  });
  // The event can take its time too.
  assertHeld();
  return verification;
}

type VerifyApiKeyConfig = Pick<
  AuthFnRuntimeConfig,
  'database' | 'namespace' | 'scopes' | 'observability' | 'apiKeyVerificationCache' | 'apiKeyAdmission'
>;

const OPERATION_KEY = /^[\x21-\x7e]{1,256}$/;

/** @internal */
export function assertOperationKey(value: unknown): asserts value is string | undefined {
  if (value !== undefined && !(typeof value === 'string' && OPERATION_KEY.test(value))) {
    throw new AuthFnValidationError('An operation key must be 1 to 256 visible ASCII characters without spaces', { field: 'operationKey' });
  }
}

/** Counts the reserved usage of an `allowed` answer, once however often it is asked, after the work has succeeded. */
export async function commitApiKeyUsage(...input: SettleInput): Promise<{ code: ApiKeyUsageCommitCode }> {
  return { code: await settleApiKeyUsage('commit', ['committed', 'expired', 'cancelled', 'not_found'], ...input) };
}

/** Gives the reserved usage of an `allowed` answer back when the work was refused or has failed. */
export async function cancelApiKeyUsage(...input: SettleInput): Promise<{ code: ApiKeyUsageCancelCode }> {
  return { code: await settleApiKeyUsage('cancel', ['ended', 'not_found'], ...input) };
}

type SettleInput = [
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'apiKeyAdmission'>,
  /** What `authenticateRootApiKey` returned for the caller. */
  root: Pick<RootApiKeyPrincipal, 'rootScope'>,
  /** `key.keyId` and `reservation.id` of the answer, unchanged. */
  reservation: { keyId: string; reservationId: string }
];

/**
 * Whatever does not belong together is `not_found`: a key outside the root key's scope, a root key, a reservation of
 * another key, payer or resource, one of a host's own step, a malformed handle. The key may have been disabled or revoked since: its work was admitted.
 * A failure throws the retryable service error, and the same call can be repeated.
 */
async function settleApiKeyUsage<Code extends ApiKeyUsageCommitCode | ApiKeyUsageCancelCode>(
  action: 'commit' | 'cancel',
  codes: readonly Code[],
  ...[config, { rootScope }, { keyId, reservationId }]: SettleInput
): Promise<Code | 'not_found'> {
  const record = await findCustomerKeyInRootScope(config, rootScope, keyId);
  if (!record) return 'not_found';
  const failed = 'The API key usage could not be settled';
  const held = await askInTime(() => openUsageHandle(record, reservationId), failed);
  if (held === null) return 'not_found';
  const { apiKeyAdmission } = config;
  const settle = apiKeyAdmission?.settle;
  if (typeof settle !== 'function') {
    throw new AuthFnConfigError('Settling API key usage needs an apiKeyAdmission with settle', { option: 'apiKeyAdmission' });
  }
  const deadline = performance.now() + AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS;
  return askInTime(async () => {
    const answer = await settle.call(apiKeyAdmission, action, describeVerifiedKey(record), held, deadline);
    const code = codes.find((known) => known === answer);
    if (!code) throw new TypeError('Unknown settlement');
    return code;
  }, failed);
}

async function checkApiKeyInRootScope(
  config: ApiKeyCheckConfig & Pick<AuthFnRuntimeConfig, 'scopes' | 'apiKeyAdmission'>,
  root: Pick<RootApiKeyPrincipal, 'keyId' | 'rootScope'>,
  secretHash: string,
  options?: { now?: () => Date; requestId?: string },
  operationKey?: string,
  policy?: ApiKeyPolicy
): Promise<ApiKeyCheck> {
  const rootScope: RootApiKeyScope | undefined = root.rootScope;
  const covers = (key: ApiKeyScopeColumns) => coversApiKey(rootScope, key);
  const within = filterOfRootScope(rootScope);
  const { apiKeyAdmission } = config;
  // Under the key's stored hash, so that neither a step nor a client can work out the value of another key.
  const operation = operationKey === undefined ? undefined : createHmac('sha256', secretHash).update(operationKey).digest('hex');
  const admit = apiKeyAdmission === undefined && !policy
    ? undefined
    : async (record: AuthFnApiKeyRecord, clock: () => Date): Promise<AdmittedApiKey | RefusedApiKeyCheck> =>
      // First what costs nothing: the step counts the request and can hold its units.
      (policy && await askApiKeyPolicy(config, policy, record, clock))
        ?? (apiKeyAdmission === undefined ? { code: 'admitted', forTenant: false } : admitApiKey(apiKeyAdmission, root, record, clock, operation));
  const clock = () => options?.now?.() ?? new Date();
  const check = () => checkApiKey(config, [secretHash], options, covers, within, admit);
  if (config.apiKeyVerificationCache !== true || !rootScope) return check();

  const cache = apiKeyOwnerCacheOf(config.database);
  const entryKey = cache.entryKey(namespace(config), rootScope, secretHash);
  const known = cache.entries.get(entryKey);
  // A failed read decides nothing: the full check may not need that row, or reports the failure itself.
  const warm = known && wasJustUsed(known.lastUsedAt, options?.now?.() ?? new Date())
    ? await checkKnownApiKey(config, secretHash, known, options, covers, within).catch(() => null)
    : null;
  // A gateway's clock throws once its time is over: no full check then.
  if (known && !warm) clock();
  // Outside that catch: a failed admission must not lead to a second one.
  const answer = warm && await admit?.(warm.record, clock);
  const checked = !warm ? await check()
    : !answer ? warm
      : answer.code === 'admitted' ? { ...warm, reservation: answer.reservation } : answer;
  if (checked.code === 'allowed' && checked.record.lastUsedAt) {
    cache.set(entryKey, { userId: checked.record.userId ?? null, lastUsedAt: new Date(checked.record.lastUsedAt) });
  } else if (!isAdmissionRefusal(checked.code) && checked.code !== 'policy_denied') {
    cache.entries.delete(entryKey);
  }
  return checked;
}

/**
 * Asks the policy of the call about a key that may act; null when it allows the request and the key has not expired
 * meanwhile. It gets copies. One that throws, takes too long, could not decide or gives another answer fails the check.
 */
async function askApiKeyPolicy(
  config: Pick<AuthFnRuntimeConfig, 'scopes'>,
  policy: ApiKeyPolicy,
  record: AuthFnApiKeyRecord,
  clock: () => Date
): Promise<RefusedApiKeyCheck | null> {
  const readRefusedStatus = (): RefusedApiKeyCheck | null => {
    const status = readApiKeyStatus(record, clock());
    return status === 'active' ? null : { code: status, record };
  };
  // Reading the owner can take a while.
  const refused = readRefusedStatus();
  if (refused) return refused;
  const mayGoOn = await askInTime(async () => {
    const key = describeVerifiedKey(record);
    const { allowed, category }: { allowed: unknown; category?: unknown } = await policy({
      code: 'allowed',
      key: { ...key, expiresAt: key.expiresAt && new Date(key.expiresAt) },
      scopes: readStoredScopeGrant(config.scopes, record.scopes)
    });
    if (typeof allowed !== 'boolean') throw new TypeError('Unknown policy answer');
    if (!allowed && typeof category === 'string' && category.endsWith('_unavailable')) throw new Error('The policy could not decide');
    return allowed;
  }, 'The API key policy could not be checked');
  return readRefusedStatus() ?? (mayGoOn ? null : { code: 'policy_denied', record });
}

/**
 * Asks the host's admission step about a key that may act. A key that expires
 * before or while the step runs is refused as expired. The step gets copies, so it cannot change what is checked. A step that throws, gives another
 * answer or takes too long fails the check, with nothing of its error but the
 * class and code.
 */
async function admitApiKey(
  admission: ApiKeyAdmission,
  { keyId, rootScope }: Pick<RootApiKeyPrincipal, 'keyId' | 'rootScope'>,
  record: AuthFnApiKeyRecord,
  clock: () => Date,
  operation?: string
): Promise<AdmittedApiKey | RefusedApiKeyCheck> {
  const readRefusedStatus = (): RefusedApiKeyCheck | null => {
    const status = readApiKeyStatus(record, clock());
    return status === 'active' ? null : { code: status, record };
  };
  const refused = readRefusedStatus();
  if (refused) return refused;

  const key = describeVerifiedKey(record);
  const check = {
    key: { ...key, expiresAt: key.expiresAt && new Date(key.expiresAt) },
    root: {
      keyId,
      rootScope: rootScope.type === 'tenant'
        ? { type: rootScope.type, userId: rootScope.userId, externalIdentity: rootScope.externalIdentity }
        : { type: rootScope.type }
    },
    ...(operation !== undefined && { operation })
  };
  const answer = await askInTime(async () => {
    const result = await admission(check);
    const { code } = result;
    if (code === 'rate_limited') return { code, details: readApiKeyRateLimitRefusal(result) };
    if (code === 'admitted') return { code, reservation: await readReservation(result.reservation, record), forTenant: FOR_TENANT in result };
    if (code === 'operation_repeated') {
      const { state } = result;
      if (state !== 'active' && state !== 'committed') throw new TypeError('Unknown operation state');
      return { code, state };
    }
    if (isAdmissionRefusal(code)) return { code };
    throw new TypeError('Unknown admission result');
  }, 'The API key could not be admitted');
  return readRefusedStatus() ?? (answer.code === 'admitted' ? answer : { ...answer, record });
}

/**
 * Marks the `admitted` of AuthFn's quota step for a key without a quota: it holds only for the tenant that was asked about.
 * @internal
 */
export const FOR_TENANT = Symbol.for('authfn.apiKeyAdmission.forTenant');

/**
 * The one check of a reservation that a step gives: a plain object, not a promise of one, with both fields of its own,
 * each read once. Only these two are passed on, and the ID of AuthFn's quota step only as a handle of the key.
 */
async function readReservation(value: unknown, record: AuthFnApiKeyRecord): Promise<ApiKeyReservation | undefined> {
  if (value === undefined) return undefined;
  if (isPlainObjectWith(value, 'id', 'expiresAt') && !('then' in value)) {
    const { id, expiresAt } = value;
    if (isReservationId(id) && isIsoTime(expiresAt) && !isPast(expiresAt)) {
      return { id: QUOTA_HOLD in value ? await sealUsageHandle(record, id) : id, expiresAt };
    }
  }
  throw new TypeError('Unknown reservation');
}

/**
 * Whether a value is a plain object that has these fields of its own.
 * @internal
 */
export function isPlainObjectWith<Field extends string>(value: unknown, ...fields: Field[]): value is Record<Field, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    // Not `Object.hasOwn`: a package that compiles this file has an older language library.
    && fields.every((field) => Object.prototype.hasOwnProperty.call(value, field));
}

/** @internal */
export function isReservationId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 256;
}

const isPast = (time: string) => Date.parse(time) <= Date.now();

const notAdmitted = () =>
  new AuthFnError('AUTHFN_INTERNAL_ERROR', 'The API key could not be admitted', { status: 500, retryable: true });

/**
 * Runs a function of the host's admission step, or a gateway's whole verification. One that throws or takes too long
 * fails the call, with nothing of its error but the class and code.
 * @internal
 */
export function askInTime<T>(ask: () => Promise<T>, message: string, timeoutMs = AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS): Promise<T> {
  return keepRowOutOfErrors(async () => {
    const lateError = () => Object.assign(new Error(), { code: 'ETIMEDOUT' });
    const start = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(lateError()), timeoutMs);
    });
    try {
      const answer = await Promise.race([ask(), timedOut]);
      // Code that blocks the process also holds up the timer.
      if (performance.now() - start >= timeoutMs) throw lateError();
      return answer;
    } finally {
      clearTimeout(timer);
    }
  }, message);
}

function isAdmissionRefusal(code: string): code is ApiKeyAdmissionRefusal {
  return (API_KEY_ADMISSION_REFUSALS as readonly string[]).includes(code);
}

/** With `apiKeyVerificationCache`, a key marked as used less than this long ago is not marked again. */
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

/** A time ahead of this clock, from another server, counts by its distance too. */
function wasJustUsed(lastUsedAt: Date, now: Date): boolean {
  return Math.abs(now.getTime() - new Date(lastUsedAt).getTime()) < LAST_USED_WRITE_INTERVAL_MS;
}

/**
 * Checks a key whose owner is remembered: asks for the key and that owner at
 * once and writes nothing. A change stored before the call is seen, whoever
 * wrote it, as long as the database answers reads with every stored change: a
 * lagging replica or a query cache in front of it does not, and unlike
 * `checkApiKey` there is no usage write here that could still see the change.
 * A change stored while the two reads run counts from the next call on if its
 * row was already read, as for any read. Null for anything but a key that may
 * act and was marked as used lately; `checkApiKey` then decides.
 */
async function checkKnownApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  secretHash: string,
  { userId }: KnownApiKey,
  options: { now?: () => Date } | undefined,
  covers: (key: ApiKeyScopeColumns) => boolean,
  within: WhereClause[]
): Promise<Extract<ApiKeyCheck, { code: 'allowed' }> | null> {
  const [record, owner] = await Promise.all([
    findApiKeyByHash(config, [secretHash], within),
    userId === null ? null : findApiKeyOwner(config, userId)
  ]);
  if (!record || !covers(record) || (record.userId ?? null) !== userId || (userId !== null && !owner)) return null;
  const now = options?.now?.() ?? new Date();
  return readApiKeyStatus(record, now) === 'active' && record.lastUsedAt && wasJustUsed(record.lastUsedAt, now)
    ? { code: 'allowed', record, owner }
    : null;
}

/** Fields are listed one by one so a new column stays private. */
function describeVerifiedKey(record: AuthFnApiKeyRecord): VerifiedApiKey {
  return {
    keyId: record.id,
    userId: record.userId ?? null,
    externalIdentity: record.externalIdentity ?? null,
    expiresAt: record.expiresAt ?? null
  };
}

function describeVerification(config: Pick<AuthFnRuntimeConfig, 'scopes'>, checked: ApiKeyCheck): ApiKeyVerification | ApiKeyPolicyDenial {
  if (checked.code === 'invalid') return { code: 'invalid' };
  const { code, record } = checked;
  const key = describeVerifiedKey(record);
  // A refused key has no scopes here, so nobody can take them for a grant.
  if (code === 'allowed') {
    const { reservation } = checked;
    return { code, key, scopes: readStoredScopeGrant(config.scopes, record.scopes), ...(reservation && { reservation }) };
  }
  if (code === 'operation_repeated') return { code, key, state: checked.state };
  return code === 'rate_limited' ? { code, key, ...checked.details } : { code, key };
}

type ApiKeyCheck =
  | { code: 'allowed'; record: AuthFnApiKeyRecord; owner: AuthFnUserRecord | null; reservation?: ApiKeyReservation }
  | RefusedApiKeyCheck
  | { code: 'invalid' };

interface AdmittedApiKey {
  code: 'admitted';
  reservation?: ApiKeyReservation;
  forTenant: boolean;
}

type RefusedApiKeyCheck = { record: AuthFnApiKeyRecord } & (
  | { code: 'disabled' | 'expired' | 'revoked' | 'usage_exceeded' | 'policy_denied' }
  | { code: 'operation_repeated'; state: ApiKeyOperationState }
  | { code: 'rate_limited'; details?: ApiKeyRateLimitRefusal }
);

/** The key's check for an authentication: null for a refused key, and a revoked one throws. */
async function useApiKey(
  config: ApiKeyCheckConfig,
  secretHashes: string[],
  options?: { now?: () => Date; requestId?: string }
): Promise<Extract<ApiKeyCheck, { code: 'allowed' }> | null> {
  const checked = await checkApiKey(config, secretHashes, options);
  if (checked.code === 'revoked') {
    throw new AuthFnApiKeyRevokedError('API key has been revoked', { keyId: checked.record.id });
  }
  return checked.code === 'allowed' ? checked : null;
}

/**
 * Finds the key stored under one of the hashes, checks that it and its owner
 * may act, and marks it as used. With `covers`, a key it refuses is a missing
 * one: nothing more is read or written for it. `within` is the same limit as
 * conditions, for the queries after the first, in case the key is moved meanwhile.
 * `admit` can still refuse a key that may act, before it is marked as used.
 */
async function checkApiKey(
  config: ApiKeyCheckConfig,
  secretHashes: string[],
  options?: { now?: () => Date; requestId?: string },
  covers?: (key: ApiKeyScopeColumns) => boolean,
  within: WhereClause[] = [],
  admit?: (record: AuthFnApiKeyRecord, clock: () => Date) => Promise<AdmittedApiKey | RefusedApiKeyCheck>
): Promise<ApiKeyCheck> {
  const find = (select?: string[]) => findApiKeyByHash(config, secretHashes, select ? [] : within, select);

  const isCovered = (key: AuthFnApiKeyRecord | null): key is AuthFnApiKeyRecord => key !== null && (!covers || covers(key));

  if (covers) {
    // Only what decides the scope: decoding the rest of a foreign row could fail, and show that it exists.
    if (!isCovered(await find(['userId', 'externalIdentity']))) return { code: 'invalid' };
  }
  const record = await find();
  if (!isCovered(record)) {
    return { code: 'invalid' };
  }

  const clock = () => options?.now?.() ?? new Date();
  const status = readApiKeyStatus(record, clock());
  if (status !== 'active') {
    return { code: status, record };
  }

  // An owned key acts as its owner, so the owner must still be able to act:
  // with a deleted or disabled owner the key fails authentication, no session
  // is issued and the key is not touched.
  let owner: AuthFnUserRecord | null = null;
  const refuseWithoutOwner = async (): Promise<ApiKeyCheck | null> => {
    if (record.userId == null) return null;
    owner = await findApiKeyOwner(config, record.userId);
    if (owner) return null;
    // An account deletion revokes or deletes the key before its owner.
    const current = await find();
    if (!isCovered(current)) return { code: 'invalid' };
    const currentStatus = readApiKeyStatus(current, clock());
    return { code: currentStatus === 'active' ? 'disabled' : currentStatus, record: current };
  };
  const orphaned = await refuseWithoutOwner();
  if (orphaned) return orphaned;

  const admitted = await admit?.(record, clock);
  if (admitted) {
    if (admitted.code !== 'admitted') return admitted;
    // The step can take seconds, and the owner may have been disabled meanwhile.
    const refused = await refuseWithoutOwner();
    if (refused) return refused;
  }
  // Nothing is awaited between this look at the expiry and the write, which takes its time.
  const now = clock();
  const currentStatus = readApiKeyStatus(record, now);
  if (currentStatus !== 'active') return { code: currentStatus, record };

  // One tenant may not pay for another, or use another's exemption from a quota.
  const forTenant = admitted !== undefined && (admitted.reservation !== undefined || admitted.forTenant);
  const lapsed = admitted?.reservation !== undefined && isPast(admitted.reservation.expiresAt);
  const current = await markApiKeyUsed(config, record, now, within, find, { forTenant, lapsed }, options?.requestId);
  // A key that changed hands during the check has an owner nobody checked.
  if (!isCovered(current) || (current.userId ?? null) !== (record.userId ?? null)) return { code: 'invalid' };
  if (forTenant && (current.externalIdentity ?? null) !== (record.externalIdentity ?? null)) return { code: 'invalid' };
  // The key may have been revoked, disabled or expired since it was read above.
  const updatedStatus = readApiKeyStatus(current, now);
  if (updatedStatus !== 'active') return { code: updatedStatus, record: current };
  if (lapsed) throw notAdmitted();
  return { code: 'allowed', record: current, owner, reservation: admitted?.reservation };
}

/**
 * Marks a key that a check accepted as used at `now` and returns its current
 * row, null when it is gone. In one statement, the time is stored only while
 * the key may still act for the same owner, and with `forTenant` for the same
 * `externalIdentity`, as the database compares it, and never replaces a later
 * one. A stored time a whole interval or more ahead of this clock is wrong, and
 * is replaced. With `lapsed`, for a hold that has expired, no time is stored.
 *
 * Without `apiKeyVerificationCache`, every check writes, and the row comes from
 * the write: that still sees a revocation when reads are old. With it, reads
 * are current: a key marked lately is only read, and a failed write is
 * reported in an event and left to the next check.
 */
async function markApiKeyUsed(
  config: ApiKeyCheckConfig,
  record: AuthFnApiKeyRecord,
  now: Date,
  within: WhereClause[],
  find: () => Promise<AuthFnApiKeyRecord | null>,
  { forTenant, lapsed }: { forTenant: boolean; lapsed: boolean },
  requestId = eventRequestId()
): Promise<AuthFnApiKeyRecord | null> {
  const isKey: WhereClause[] = [{ field: 'id', operator: 'eq', value: record.id }, ...within];
  /** Null when no row matched. */
  const write = (where: WhereClause[], data: Partial<AuthFnApiKeyRecord>) => keepRowOutOfErrors(() =>
    config.database.update<AuthFnApiKeyRecord>({ model: 'api_keys', where, data, namespace: namespace(config) })
      .catch((error: unknown) => {
        if (isNotFoundError(error)) return null;
        throw error;
      }));
  const farAhead = new Date(now.getTime() + LAST_USED_WRITE_INTERVAL_MS);
  const readFarAhead = record.lastUsedAt != null && new Date(record.lastUsedAt).getTime() >= farAhead.getTime();
  const mark = () => write([
    // Clauses join from left to right: (never used, or earlier, or far ahead) and all the others.
    // The row still matches once `now` is stored, for adapters that read it back with this condition.
    { field: 'lastUsedAt', operator: 'eq', value: null },
    { field: 'lastUsedAt', operator: 'lte', value: now, connector: 'OR' },
    // Only when the time read was far ahead: one stored since then is a later use, and this write was slow.
    ...(readFarAhead ? [{ field: 'lastUsedAt', operator: 'gte' as const, value: farAhead, connector: 'OR' as const }] : []),
    ...isKey,
    { field: 'userId', operator: 'eq', value: record.userId ?? null },
    { field: 'revokedAt', operator: 'eq', value: null },
    record.expiresAt
      ? { field: 'expiresAt', operator: 'gt', value: now }
      : { field: 'expiresAt', operator: 'eq', value: null },
    // An ORM model without a column cannot take a condition on it.
    ...(forTenant && record.externalIdentity !== undefined
      ? [{ field: 'externalIdentity', operator: 'eq' as const, value: record.externalIdentity }]
      : []),
    ...(record.enabled === undefined ? [] : [{ field: 'enabled', operator: 'eq' as const, value: record.enabled }])
  ], { lastUsedAt: now, updatedAt: now });
  const markedLately = record.lastUsedAt != null && wasJustUsed(record.lastUsedAt, now);

  if (config.apiKeyVerificationCache === true) {
    const marked = markedLately || lapsed ? null : await mark().catch(async (error: AuthFnError) => {
      const { name, message } = error.cause as Error;
      await emitAuthEvent(config, {
        type: 'authfn.api_key.last_used_failed',
        requestId,
        outcome: 'failure',
        metadata: { keyId: record.id, errorType: name, errorCode: message }
      });
      return null;
    });
    return marked ?? find();
  }

  try {
    const hasLaterTime = markedLately && new Date(record.lastUsedAt!).getTime() > now.getTime();
    // Returns the row, with only a column that every check writes, so the same database rights suffice.
    return (hasLaterTime || lapsed ? null : await mark()) ?? await write(isKey, { updatedAt: now });
  } catch (error) {
    // A key deleted or moved since it was read cannot be marked.
    if (await find()) throw error;
    return null;
  }
}

function findApiKeyByHash(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  secretHashes: string[],
  within: WhereClause[],
  select?: string[]
): Promise<AuthFnApiKeyRecord | null> {
  return keepRowOutOfErrors(() => config.database.findOne<AuthFnApiKeyRecord>({
    model: 'api_keys',
    where: [secretHashes.length === 1
      ? { field: 'secretHash', operator: 'eq', value: secretHashes[0] }
      : { field: 'secretHash', operator: 'in', value: secretHashes }, ...within],
    select,
    namespace: namespace(config)
  }), 'The API key could not be read');
}

function findApiKeyOwner(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  userId: string
): Promise<AuthFnUserRecord | null> {
  return keepRowOutOfErrors(() => findActiveApiKeyOwner(config, userId), 'The API key owner could not be read');
}

/** Leaves a tenant's foreign rows out of a query, as far as the database compares exactly; `coversApiKey` decides. */
function filterOfRootScope(scope: RootApiKeyScope | undefined) {
  return scope?.type === 'tenant'
    ? [
        { field: 'userId', operator: 'eq' as const, value: scope.userId },
        { field: 'externalIdentity', operator: 'eq' as const, value: scope.externalIdentity }
      ]
    : [];
}

type ApiKeyScopeColumns = Pick<AuthFnApiKeyRecord, 'userId' | 'externalIdentity'>;

/**
 * A tenant is one owner's identity, compared exactly; a key without an identity
 * belongs to no tenant. A missing scope, or one of another shape, covers nothing.
 */
function coversApiKey(scope: RootApiKeyScope | undefined, key: ApiKeyScopeColumns): boolean {
  if (scope?.type === 'installation') return true;
  return scope?.type === 'tenant'
    && key.externalIdentity != null
    && key.externalIdentity === scope.externalIdentity
    && (key.userId ?? null) === scope.userId;
}

export { isAuthFnUserDisabled } from './users.js';

/**
 * The stored API keys of one cell for `backfillAuthFnCredentialPlacements`,
 * paged by key ID. A key is live unless it is revoked or expired, or orphaned
 * when its owner no longer exists (an account deletion keeps a key's revoked
 * row until its entry is retired; the backfill then deletes it). A disabled
 * key, or a disabled owner's key, stays live here: `authenticateApiKey` checks
 * both on every use.
 */
export function createApiKeyCredentialPlacementSource(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>
): AuthFnCredentialPlacementSource {
  return {
    async *scan({ now, pageSize }) {
      let after: string | undefined;
      for (;;) {
        const page = await config.database.findMany<AuthFnApiKeyRecord>({
          model: 'api_keys',
          where: after === undefined ? [] : [{ field: 'id', operator: 'gt', value: after }],
          orderBy: [{ field: 'id', direction: 'asc' }],
          limit: pageSize,
          namespace: namespace(config)
        });
        const owners = new Map<string, Promise<boolean>>();
        const ownerExists = (userId: string) => {
          if (!owners.has(userId)) owners.set(userId, findUserById(config, userId).then((user) => user !== null));
          return owners.get(userId)!;
        };
        for (const record of page) {
          const orphaned = record.userId != null && !(await ownerExists(record.userId)); // NOSONAR S9382: paged scan
          const status = orphaned ? 'orphaned' : apiKeyStatus(record, now);
          yield { kind: 'api_key', ...storedApiKey(record), status };
        }
        if (page.length < pageSize) return;
        after = page[page.length - 1].id;
      }
    },
    async removeOrphaned(credential) {
      // A root key's credential names no user, because it is never indexed; its row does.
      const userId = credential.userId ?? (await keepRowOutOfErrors(() => config.database.findOne<AuthFnApiKeyRecord>({
        model: 'api_keys',
        where: [{ field: 'secretHash', operator: 'eq', value: credential.credentialHash }],
        namespace: namespace(config)
      }), 'The API key could not be read'))?.userId;
      if (userId == null || await findUserById(config, userId)) return false;
      const removed = await keepRowOutOfErrors(() => config.database.deleteMany({
        model: 'api_keys',
        where: [
          { field: 'secretHash', operator: 'eq', value: credential.credentialHash },
          { field: 'userId', operator: 'eq', value: userId }
        ],
        namespace: namespace(config)
      }), 'The API key could not be deleted');
      return Number.isFinite(removed) && removed > 0;
    }
  };
}

function apiKeyStatus(record: AuthFnApiKeyRecord, now: Date): AuthFnStoredCredentialStatus {
  if (record.revokedAt) return 'revoked';
  if (record.expiresAt && record.expiresAt.getTime() <= now.getTime()) return 'expired';
  return storedApiKey(record).userId === null ? 'unowned' : 'live';
}

/**
 * Loads the owner an API key acts as. Returns `null` when the owner was
 * deleted or is disabled, so the key fails authentication (401) and no
 * session is issued. Shared by every
 * API-key authentication path so they cannot disagree on owner eligibility.
 */
export async function findActiveApiKeyOwner(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  userId: string
): Promise<AuthFnUserRecord | null> {
  const owner = await findUserById(config, userId);
  if (!owner || isAuthFnUserDisabled(owner)) {
    return null;
  }
  return owner;
}

/**
 * Whether the key's enabled flag lets it authenticate. A key stored before the
 * flag existed has no value and is enabled. Any stored false value disables
 * the key, including the 0 some SQL drivers return for a boolean column.
 * Shared by every API-key authentication path.
 */
export function isApiKeyEnabled(record: Pick<AuthFnApiKeyRecord, 'enabled'>): boolean {
  return record.enabled == null || Boolean(record.enabled);
}

/** The key's metadata without its secret hash; fields are listed one by one so a new column stays private. */
export function sanitizeApiKeyRecord(record: AuthFnApiKeyRecord): SanitizedApiKey {
  return {
    id: record.id,
    userId: record.userId,
    name: record.name,
    externalIdentity: record.externalIdentity ?? null,
    role: readApiKeyRole(record),
    rootScope: readRootApiKeyScope(record),
    displayPrefix: record.displayPrefix ?? null,
    enabled: isApiKeyEnabled(record),
    scopes: record.scopes,
    metadata: record.metadata,
    expiresAt: record.expiresAt ?? null,
    revokedAt: record.revokedAt ?? null,
    lastUsedAt: record.lastUsedAt ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };
}

async function describeApiKey(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  record: AuthFnApiKeyRecord,
  now: Date
): Promise<ApiKeyDetail> {
  return (await describeApiKeys(config, [record], now))[0]!;
}

async function describeApiKeys(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  records: AuthFnApiKeyRecord[],
  now: Date
): Promise<ApiKeyDetail[]> {
  const owners = new Map<string, string | null>();
  for (let start = 0; start < records.length; start += REPLACEMENT_CHUNK_SIZE) {
    const ids = records.slice(start, start + REPLACEMENT_CHUNK_SIZE).map(({ id }) => nextApiKeyId(id));
    const found = await config.database.findMany<AuthFnApiKeyRecord>({ // NOSONAR S9382: at most two reads a page
      model: 'api_keys',
      where: [{ field: 'id', operator: 'in', value: ids }],
      limit: ids.length,
      namespace: namespace(config)
    });
    for (const { id, userId } of found) owners.set(id, userId ?? null);
  }
  return records.map((record) => {
    const nextId = nextApiKeyId(record.id);
    return {
      ...sanitizeApiKeyRecord(record),
      status: readApiKeyStatus(record, now),
      replacesKeyId: previousApiKeyId(record.id),
      // A replacement always has the owner of the key it replaces.
      replacedByKeyId: owners.get(nextId) === (record.userId ?? null) ? nextId : null
    };
  });
}

/** IDs per read: Cloudflare D1 allows 100 bound parameters per statement. */
const REPLACEMENT_CHUNK_SIZE = 50;

/**
 * Rotation is recorded in the key ID: `key_1` is replaced by `key_1_rot2`,
 * that one by `key_1_rot3`. AuthFn gives no other key an ID of this form.
 */
const ROTATED_KEY_ID = /^(.+)_rot([2-9]|[1-9]\d{1,8})$/s;

function nextApiKeyId(keyId: string): string {
  const [, base = keyId, generation = '1'] = ROTATED_KEY_ID.exec(keyId) ?? [];
  return `${base}_rot${Number(generation) + 1}`;
}

function previousApiKeyId(keyId: string): string | null {
  const [, base, generation] = ROTATED_KEY_ID.exec(keyId) ?? [];
  if (base === undefined) return null;
  return generation === '2' ? base : `${base}_rot${Number(generation) - 1}`;
}

function readApiKeyStatus(record: AuthFnApiKeyRecord, now: Date): ApiKeyStatus {
  if (record.revokedAt) return 'revoked';
  if (record.expiresAt && new Date(record.expiresAt).getTime() <= now.getTime()) return 'expired';
  return isApiKeyEnabled(record) ? 'active' : 'disabled';
}

/** Compared here as well as in the query: MySQL's default collation also matches another case. */
function isInReadScope(record: AuthFnApiKeyRecord, scope: ApiKeyReadScope): boolean {
  return coversOwner(scope, record.userId ?? null, readRootApiKeyType(record) === 'installation');
}

/** An installation key covers every owner's keys, so only an operator of the whole namespace reaches it. */
function coversOwner(scope: ApiKeyReadScope, userId: string | null, installation: boolean): boolean {
  return scope.userId === undefined || (userId === scope.userId && !installation);
}

/** The columns that bind a root key. Any other shape is refused, never narrowed or widened. */
function readRootScopeInput(
  rootScope: RootApiKeyScope
): { type: RootApiKeyScope['type']; userId: string | null; externalIdentity?: string } {
  const fields = isPlainObject(rootScope) ? Object.keys(rootScope).sort().join() : '';
  if (rootScope?.type === 'installation' && fields === 'type') {
    return { type: 'installation', userId: null };
  }
  if (rootScope?.type === 'tenant' && fields === 'externalIdentity,type,userId') {
    const { type, userId, externalIdentity } = rootScope;
    if ((userId === null || (typeof userId === 'string' && userId !== '')) && typeof externalIdentity === 'string') {
      assertValidExternalIdentity(externalIdentity);
      return { type, userId, externalIdentity };
    }
  }
  throw new AuthFnValidationError('A root key needs one tenant or the installation as its scope', { field: 'rootScope' });
}

/** @internal */
export function assertRootApiKeyScope(rootScope: RootApiKeyScope): void {
  readRootScopeInput(rootScope);
}

function assertValidReadScope(scope: ApiKeyReadScope): void {
  const isOwner = typeof scope?.userId === 'string' && scope.userId.length > 0;
  if (!isOwner && !(scope?.operator === true && scope.userId == null)) {
    throw new AuthFnValidationError('API keys need an owner or operator scope', { field: 'scope' });
  }
}

function resolvePageLimit(limit: number = AUTHFN_API_KEY_PAGE_LIMIT): number {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new AuthFnValidationError('limit must be a positive integer', { field: 'limit' });
  }
  return Math.min(limit, AUTHFN_API_KEY_PAGE_LIMIT);
}

interface ApiKeyPosition {
  createdAt: number;
  id: string;
}

function apiKeyPosition(record: AuthFnApiKeyRecord): ApiKeyPosition {
  return { createdAt: new Date(record.createdAt).getTime(), id: record.id };
}

function compareApiKeyPositions(left: ApiKeyPosition, right: ApiKeyPosition): number {
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

/** A position only. The scope is applied to every read, so a cursor grants nothing. */
function encodeApiKeyCursor({ createdAt, id }: ApiKeyPosition): string {
  return Buffer.from(JSON.stringify([createdAt, id])).toString('base64url');
}

function decodeApiKeyCursor(cursor: string): ApiKeyPosition {
  try {
    const [createdAt, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as [number, string];
    // Encoding it again refuses anything but the exact text a page returned.
    if (Number.isInteger(createdAt) && Math.abs(createdAt) <= MAX_CURSOR_TIME && isStorableText(id) && id !== ''
      && encodeApiKeyCursor({ createdAt, id }) === cursor) {
      return { createdAt, id };
    }
  } catch {
    // Reported below, like a decoded value of another shape.
  }
  throw new AuthFnValidationError('Invalid API keys cursor', { field: 'cursor' });
}

/** The end of year 2999, which every supported database can compare with. */
const MAX_CURSOR_TIME = Date.UTC(3000, 0) - 1;

/** Random characters of the secret shown in its display prefix; the other 26 (156 bits) stay secret. */
const DISPLAY_PREFIX_RANDOM_LENGTH = 6;

/** `_root_` is for people telling secrets apart; the stored hash decides the role. */
function createApiKeySecret(secretPrefix: string = 'ak', root = false): { secret: string; displayPrefix: string } {
  const prefix = root ? `${secretPrefix}_root` : secretPrefix;
  const random = randomBytes(24).toString('base64url');
  return {
    secret: `${prefix}_${random}`,
    displayPrefix: `${prefix}_${random.slice(0, DISPLAY_PREFIX_RANDOM_LENGTH)}`
  };
}

function createIdentifier(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function namespace(config: Pick<AuthFnRuntimeConfig, 'namespace'>): string {
  return config.namespace ?? 'authfn';
}

function assertValidApiKeyName(name: string): void {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new AuthFnValidationError('API key name is required', {
      field: 'name'
    });
  }

  const bytes = Buffer.byteLength(name, 'utf8');
  if (bytes > 128) {
    throw new AuthFnValidationError('API key name must be 128 UTF-8 bytes or fewer', {
      field: 'name',
      maxBytes: 128,
      receivedBytes: bytes
    });
  }
}

/** Databases cannot store, and some refuse to compare, NUL or an unpaired surrogate. */
function isStorableText(value: unknown): value is string {
  return typeof value === 'string' && !/[\0\uD800-\uDFFF]/u.test(value);
}

function assertValidExternalIdentity(externalIdentity: string | undefined): void {
  if (externalIdentity === undefined) {
    return;
  }
  if (!isStorableText(externalIdentity) || externalIdentity.trim().length === 0) {
    throw new AuthFnValidationError('API key external identity must be a non-empty string without NUL or unpaired surrogate characters', {
      field: 'externalIdentity'
    });
  }
  assertAuthFnDatabaseKeyLength(externalIdentity, 'externalIdentity');
}

const UPDATABLE_FIELDS: ReadonlySet<string> = new Set(['name', 'scopes', 'metadata', 'expiresAt']);

/** The validated changes of an update. Any other field is refused, never ignored. */
function readApiKeyChanges(
  config: Pick<AuthFnRuntimeConfig, 'scopes'>,
  input: UpdateApiKeyInput,
  role: ApiKeyRole
): Pick<Partial<AuthFnApiKeyRecord>, 'name' | 'scopes' | 'metadata' | 'expiresAt'> {
  if (!isPlainObject(input)) {
    throw new AuthFnValidationError('API key update must be an object');
  }
  const fields = Object.keys(input).filter((field) => input[field as keyof UpdateApiKeyInput] !== undefined);
  const field = fields.find((name) => !UPDATABLE_FIELDS.has(name) || (role === 'root' && name === 'scopes'));
  if (field !== undefined) {
    throw new AuthFnValidationError('API key field cannot be updated', { field });
  }
  if (fields.length === 0) {
    throw new AuthFnValidationError('API key update needs at least one field');
  }
  // Only what was checked above: an inherited property is no field of the update.
  const { name, scopes, metadata, expiresAt }: UpdateApiKeyInput = Object.fromEntries(
    fields.map((key) => [key, input[key as keyof UpdateApiKeyInput]])
  );
  if (name !== undefined) assertValidApiKeyName(name);
  if (metadata !== undefined) assertValidMetadata(metadata);
  if (expiresAt !== undefined && expiresAt !== null) assertValidDate(expiresAt);
  return {
    ...(name === undefined ? {} : { name }),
    ...(scopes === undefined ? {} : { scopes: assertRegisteredScopes(config.scopes, scopes) }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(expiresAt === undefined ? {} : { expiresAt })
  };
}

/** The new key's expiry, null for none. Any other field is refused, as in an update. */
function readRotationExpiry(input: RotateApiKeyInput, record: AuthFnApiKeyRecord, now: Date): Date | null {
  if (!isPlainObject(input)) {
    throw new AuthFnValidationError('API key rotation must be an object');
  }
  const field = Object.keys(input).find((name) => name !== 'expiresAt');
  if (field !== undefined) {
    throw new AuthFnValidationError('API key field cannot be set in a rotation', { field });
  }
  const { expiresAt } = input;
  if (expiresAt === undefined) return record.expiresAt ?? null;
  if (expiresAt === null) return null;
  assertValidDate(expiresAt);
  assertFutureExpiry(expiresAt, now);
  return expiresAt;
}

function assertFutureExpiry(expiresAt: Date, now: Date): void {
  if (expiresAt.getTime() <= now.getTime()) {
    throw new AuthFnValidationError('API key expiry must be in the future', { field: 'expiresAt' });
  }
}

function assertValidMetadata(metadata: unknown): void {
  if (!isPlainObject(metadata)) {
    throw new AuthFnValidationError('API key metadata must be an object', { field: 'metadata' });
  }
}

function isPlainObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A key without an expiry never expires. */
function expiryTime(expiresAt: Date | null | undefined): number {
  return expiresAt ? new Date(expiresAt).getTime() : Infinity;
}

function assertValidApiKeyExpiry(expiresAt: Date | undefined): void {
  if (expiresAt) assertValidDate(expiresAt);
}

/** `from` is when the key was or is being created. Without a maximum, any expiry and none are allowed. */
export function assertApiKeyLifetime(
  expiresAt: Date | null | undefined,
  maxExpiresInSeconds: number | undefined,
  from: Date
): void {
  if (maxExpiresInSeconds === undefined) {
    return;
  }
  const latest = new Date(from).getTime() + maxExpiresInSeconds * 1000;
  if (!(expiryTime(expiresAt) <= latest)) {
    throw new AuthFnValidationError('API key expiry exceeds the allowed lifetime', {
      field: 'expiresAt',
      maxExpiresInSeconds
    });
  }
}

function assertValidDate(expiresAt: Date): void {
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) {
    throw new AuthFnValidationError('API key expiry must be a valid date', {
      field: 'expiresAt'
    });
  }
}
