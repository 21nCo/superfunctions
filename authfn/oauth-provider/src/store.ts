import { randomBytes } from 'node:crypto';
import {
  AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
  type AuthFnRuntimeConfig,
  type AuthFnSchemaDefinition
} from 'authfn';
import { findActiveApiKeyOwner } from 'authfn/core/api-keys';
import { hashAuthFnOAuthCodePlacement } from 'authfn/core/credential-placement';
import {
  AUTHFN_OAUTH_PLACEMENT_INDEX_ID_REQUIRED,
  AUTHFN_OAUTH_TOKEN_INVENTORY_TIMED_OUT,
  AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS,
  AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS,
  authFnRetirementRecordIndexId,
  awaitAuthFnPlacementDeadline,
  indexAuthFnCredentialPlacements,
  retireAuthFnCredentialPlacement,
  retireAuthFnCredentialPlacements,
  retireAuthFnDeletedUserCredentials,
  selectAuthFnCredentialPlacement,
  type AuthFnCredentialPlacementSource,
  type AuthFnResolvedCredentialPlacement,
  type AuthFnStoredCredential,
  type AuthFnStoredCredentialStatus
} from 'authfn/core/credential-placement-lifecycle';
import { AuthFnConfigError, AuthFnError, AuthFnPlacementDirectoryUnavailableError } from 'authfn/core/errors';
import { findUserById } from 'authfn/core/users';
import { hashSecret } from 'authfn/core/sessions';
import { OAuthError } from './http.js';
import { createDeviceSchema, DEVICE_CODE_ID_PREFIX, DEVICE_CODE_MODEL } from './device/store.js';
import { createRegistrationSchema } from './registration/store.js';
import {
  buildEventRow,
  createEventSchema,
  disconnectEventId,
  dropPendingEvent,
  findEvent,
  markEventCommitted,
  OAUTH_EVENTS_MODEL,
  settleWitnessedEvent,
  type OAuthLifecycleEventKind,
  type StagedEventInput
} from './events.js';
import {
  OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  OAUTH_AUTHORIZATION_CODE_TTL_SECONDS,
  OAUTH_REFRESH_TOKEN_TTL_SECONDS,
  type OAuthAccessTokenInfo,
  type OAuthAuthorizationCodeRecord,
  type OAuthConsentRecord,
  type OAuthGrantRecord,
  type OAuthTokenKind,
  type OAuthTokenRecord
} from './types.js';

/** Storage scope: the AuthFn database adapter and namespace (default `authfn`). */
export interface OAuthStore {
  database: AuthFnRuntimeConfig['database'];
  namespace?: string;
  /**
   * An opted-in cell's credential placement (`resolveAuthFnCredentialPlacement`;
   * a placement built by hand is treated as another index, so grant revocations
   * through it record nothing and wait for every unexpired rotated token).
   * With it, issued tokens are indexed before they are returned, and revoking
   * a token or grant retires their entries. When it is omitted and the store
   * is the AuthFn runtime config itself (it has `plugins`), the cell's
   * configured placement is used; null turns it off.
   */
  credentialPlacement?: AuthFnResolvedCredentialPlacement | null;
  /** Present when the AuthFn runtime config is passed as the store. */
  plugins?: AuthFnRuntimeConfig['plugins'];
  environment?: AuthFnRuntimeConfig['environment'];
}

/** How long a response waits, after its commit point, for best-effort entry retirement. */
const POST_COMMIT_RETIREMENT_WAIT_MS = 1_000;

function placementOf(store: OAuthStore): AuthFnResolvedCredentialPlacement | null {
  const placement = selectAuthFnCredentialPlacement(store, store.credentialPlacement);
  // The cell's own placement needs an `indexId` for grant revocations to record retired rotations and converge.
  if (placement && store.credentialPlacement === undefined && !placement.indexId) {
    throw new AuthFnConfigError(AUTHFN_OAUTH_PLACEMENT_INDEX_ID_REQUIRED);
  }
  return placement;
}

const MODELS = {
  grants: 'oauth_provider_grants',
  codes: 'oauth_provider_codes',
  tokens: 'oauth_provider_tokens',
  consents: 'oauth_provider_consents',
  disconnects: 'oauth_provider_disconnects'
} as const;

export function createOAuthProviderSchema(): AuthFnSchemaDefinition['schemas'] {
  const id = { type: 'string', required: true, fieldName: 'id', maxLength: 255 } as const;
  const ref = (fieldName: string) => ({ type: 'string', required: true, fieldName, maxLength: 255 }) as const;
  const text = (fieldName: string) => ({ type: 'string', required: true, fieldName }) as const;
  const date = (fieldName: string, required = true) => ({ type: 'date', required, fieldName }) as const;
  const scopes = { type: 'json', required: true, fieldName: 'scopes' } as const;
  // Written with every conditional claim and read back to decide its winner.
  const claimId = { type: 'string', required: false, fieldName: 'claim_id', maxLength: 64 } as const;
  // Users created before AuthFn v2 may have IDs up to the legacy bound.
  const userId = { ...ref('user_id'), maxLength: AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH } as const;
  return [
    {
      modelName: MODELS.grants,
      fields: {
        id,
        clientId: ref('client_id'),
        userId,
        resource: text('resource'),
        scopes,
        revokedAt: date('revoked_at', false),
        revokedReason: { type: 'string', required: false, fieldName: 'revoked_reason', maxLength: 64 },
        claimId,
        createdAt: date('created_at'),
        updatedAt: date('updated_at')
      },
      indexes: [{ name: 'idx_authfn_oauth_provider_grants_user_id', fields: ['userId'] }]
    },
    {
      modelName: MODELS.codes,
      fields: {
        id,
        codeHash: ref('code_hash'),
        grantId: ref('grant_id'),
        clientId: ref('client_id'),
        userId,
        resource: text('resource'),
        scopes,
        redirectUri: text('redirect_uri'),
        codeChallenge: ref('code_challenge'),
        expiresAt: date('expires_at'),
        consumedAt: date('consumed_at', false),
        claimId,
        createdAt: date('created_at')
      },
      indexes: [{ name: 'idx_authfn_oauth_provider_codes_code_hash', fields: ['codeHash'], unique: true }]
    },
    {
      modelName: MODELS.tokens,
      fields: {
        id,
        kind: { type: 'string', required: true, fieldName: 'kind', maxLength: 16 },
        tokenHash: ref('token_hash'),
        grantId: ref('grant_id'),
        clientId: ref('client_id'),
        userId,
        resource: text('resource'),
        scopes,
        expiresAt: date('expires_at'),
        rotatedAt: date('rotated_at', false),
        revokedAt: date('revoked_at', false),
        // The `indexId` of the cell's configured index that confirmed a rotated
        // refresh token's retirement (`isRotationRetired`); null until then.
        placementRetiredIndexId: { type: 'string', required: false, fieldName: 'placement_retired_index_id', maxLength: 255 },
        claimId,
        // The code or refresh token this token was issued for, and the claim
        // that must have spent it: the token is valid only once it has.
        sourceId: ref('source_id'),
        issuingClaimId: { type: 'string', required: true, fieldName: 'issuing_claim_id', maxLength: 64 },
        createdAt: date('created_at')
      },
      indexes: [
        { name: 'idx_authfn_oauth_provider_tokens_token_hash', fields: ['tokenHash'], unique: true },
        { name: 'idx_authfn_oauth_provider_tokens_grant_id', fields: ['grantId'] }
      ]
    },
    {
      modelName: MODELS.consents,
      fields: {
        id,
        userId,
        clientId: ref('client_id'),
        resource: text('resource'),
        scopes,
        // The triple's disconnect generation when the user approved.
        generation: { type: 'string', required: true, fieldName: 'generation', maxLength: 64 },
        createdAt: date('created_at')
      },
      // A user's rows for one client and resource are few (see recordConsent);
      // `resource` is unbounded text, so it cannot be part of a MySQL key.
      indexes: [{ name: 'idx_authfn_oauth_provider_consents_user_id', fields: ['userId'] }]
    },
    {
      modelName: MODELS.disconnects,
      // Found by triple: one row, or a few after concurrent first disconnects
      // (see readGeneration); each disconnect writes a fresh `generation`.
      fields: {
        id,
        userId,
        clientId: ref('client_id'),
        resource: text('resource'),
        generation: { type: 'string', required: true, fieldName: 'generation', maxLength: 64 },
        createdAt: date('created_at'),
        updatedAt: date('updated_at')
      },
      indexes: [{ name: 'idx_authfn_oauth_provider_disconnects_user_id', fields: ['userId'] }]
    },
    ...createRegistrationSchema(),
    ...createDeviceSchema(),
    ...createEventSchema()
  ];
}

function namespace(store: OAuthStore): string {
  return store.namespace ?? 'authfn';
}

function createIdentifier(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

function createSecret(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000);
}

type Model = (typeof MODELS)[keyof typeof MODELS] | typeof DEVICE_CODE_MODEL | typeof OAUTH_EVENTS_MODEL;

function insert(store: OAuthStore, model: Model, data: object): Promise<unknown> {
  return store.database.create({ model, data: data as Record<string, unknown>, namespace: namespace(store) });
}

/**
 * Inserts a row naming `data.userId` and fences it against account deletion.
 * A rejected write may still have committed, so the fence also runs on the
 * error path; if the user is gone it erases what was left and reports that.
 */
async function insertForUser<T extends { userId: string }>(store: OAuthStore, model: Model, data: T): Promise<void> {
  try {
    await insert(store, model, data);
  } catch (error) {
    await fenceDeletedUser(store, data.userId);
    throw error;
  }
  await fenceDeletedUser(store, data.userId);
}

function findBy<T>(store: OAuthStore, model: Model, field: string, value: string): Promise<T | null> {
  return store.database.findOne<T>({ model, where: [{ field, operator: 'eq', value }], namespace: namespace(store) });
}

function whereId(id: string, unset: string[] = []) {
  return [
    { field: 'id', operator: 'eq' as const, value: id },
    ...unset.map((field) => ({ field, operator: 'eq' as const, value: null }))
  ];
}

const CODE_ID_PREFIX = 'oco';

/**
 * Updates the row `id` only while every field in `unset` is still null, in one
 * conditional statement that also writes `claimId` to `claimField` (by
 * default the `claimId` column), then reads the row back:
 * the caller whose claim ID is stored won. Exactly one concurrent caller wins;
 * that is the single-use guarantee for codes and refresh tokens. The adapter's
 * affected-row count is never consulted, because adapters do not all report
 * it reliably. When the write throws, the read-back still decides: it may have
 * committed before its acknowledgement was lost. A claim is never undone.
 */
export async function claimIfUnset(
  store: OAuthStore,
  model: Model,
  id: string,
  unset: string[],
  data: Record<string, unknown>,
  claimId = createIdentifier('ocl'),
  claimField = 'claimId'
): Promise<boolean> {
  let writeError: { error: unknown } | undefined;
  try {
    await store.database.updateMany({
      model,
      where: whereId(id, unset),
      data: { ...data, [claimField]: claimId },
      namespace: namespace(store)
    });
  } catch (error) {
    writeError = { error };
  }
  const row = await findBy<Record<string, unknown>>(store, model, 'id', id);
  if (row?.[claimField] === claimId) {
    return true;
  }
  // Unclaimed after a failed write: nothing happened, so report the failure.
  if (writeError && !row?.[claimField]) {
    throw writeError.error;
  }
  return false;
}

export type StagedEvent = ReturnType<typeof buildEventRow>;

/**
 * Stores a lifecycle event before its transition's commit point, bound to
 * the claim that commits it (`events.ts`); it is fenced like any row naming
 * the user. A failure here fails the transition before anything changed.
 */
export async function stageEvent(store: OAuthStore, input: StagedEventInput): Promise<StagedEvent> {
  const row = buildEventRow(input);
  await insertForUser(store, OAUTH_EVENTS_MODEL, row);
  return row;
}

/**
 * `stageEvent` for a revocation, which must still work on the retained token
 * of an erased user (RFC 7009 2.2): an erased user, also one erased while
 * staging, records nothing.
 */
async function stageEventUnlessErased(store: OAuthStore, input: StagedEventInput): Promise<StagedEvent | undefined> {
  if (!(await userExists(store, input.userId))) return undefined;
  try {
    return await stageEvent(store, input);
  } catch (error) {
    if (error instanceof OAuthUserDeletedError) return undefined;
    throw error;
  }
}

/**
 * Stages a grant revocation's event. When staging fails on a grant that is
 * already revoked, which this revocation cannot change (a retry that only
 * retires entries), it goes on without an event; otherwise it fails before
 * the revocation, as any failed staging does.
 */
async function stageGrantEvent(store: OAuthStore, grantId: string, input: StagedEventInput): Promise<StagedEvent | undefined> {
  try {
    return await stageEventUnlessErased(store, input);
  } catch (error) {
    if ((await findGrant(store, grantId).catch(() => null))?.revokedAt) return undefined;
    throw error;
  }
}

/**
 * Settles a `claim` or `generation` event once its transition's outcome is
 * known; best effort, since a read settles it from its witness otherwise.
 */
export function settleEvent(store: OAuthStore, row: StagedEvent, committed: boolean, now: Date): Promise<void> {
  return settleWitnessedEvent(store, row.id, committed, now);
}

/**
 * Commits an approval's `oauth.consent.granted` event, the approval's commit
 * point: false (or a thrown error) means it did not commit, and the approval
 * must not hand out its code.
 */
export function commitApprovalEvent(store: OAuthStore, row: StagedEvent, now: Date): Promise<boolean> {
  return markEventCommitted(store, row.id, now);
}

/** Drops an approval's event when the approval is withdrawn; best effort, a pending one is never returned. */
export async function dropApprovalEvent(store: OAuthStore, row: StagedEvent): Promise<void> {
  try {
    await dropPendingEvent(store, row.id);
  } catch {
    // A pending approval event is never returned.
  }
}

/** A refresh token's spending claim, which commits its rotation. */
export function refreshClaimWitness(tokenId: string) {
  return { kind: 'claim' as const, model: MODELS.tokens, id: tokenId };
}

/** The event a grant revocation records, and whom it concerns. */
export interface GrantRevocationEvent {
  kind: Extract<OAuthLifecycleEventKind, 'oauth.refresh.reuse_detected' | 'oauth.token.revoked'>;
  userId: string;
  clientId: string;
  resource: string;
  tokenKind?: 'access' | 'refresh';
}

/** Stores a new live grant: the user's authorization of a client, resource and scopes. */
export async function createGrant(
  store: OAuthStore,
  input: { clientId: string; userId: string; resource: string; scopes: string[]; now: Date }
): Promise<OAuthGrantRecord> {
  const { now, ...shared } = input;
  const grant: OAuthGrantRecord = {
    ...shared,
    id: createIdentifier('ogr'),
    revokedAt: null,
    revokedReason: null,
    createdAt: now,
    updatedAt: now
  };
  await insertForUser(store, MODELS.grants, grant);
  return grant;
}

export async function createGrantWithCode(
  store: OAuthStore,
  input: {
    clientId: string;
    userId: string;
    resource: string;
    scopes: string[];
    redirectUri: string;
    codeChallenge: string;
    now: Date;
  }
): Promise<{ grantId: string; code: string }> {
  const { redirectUri, codeChallenge, now, ...shared } = input;
  const placement = placementOf(store); // A misconfigured placement fails before any write.
  const code = createSecret('oac');
  const codeHash = hashSecret(code);
  const expiresAt = addSeconds(now, OAUTH_AUTHORIZATION_CODE_TTL_SECONDS);
  const retire = placement && await indexAuthFnCredentialPlacements(placement, [
    { credentialHash: hashAuthFnOAuthCodePlacement(codeHash), userId: shared.userId, expiresAt }
  ]);
  const onWriteFailure = (error: unknown): never => {
    void retire?.().catch(() => undefined);
    throw error;
  };
  const grant = await createGrant(store, { ...shared, now }).catch(onWriteFailure);
  const record: OAuthAuthorizationCodeRecord = {
    ...shared,
    id: createIdentifier(CODE_ID_PREFIX),
    codeHash,
    grantId: grant.id,
    redirectUri,
    codeChallenge,
    expiresAt,
    consumedAt: null,
    createdAt: now
  };
  await insertForUser(store, MODELS.codes, record).catch(onWriteFailure);
  return { grantId: grant.id, code };
}

export function findCode(store: OAuthStore, code: string): Promise<OAuthAuthorizationCodeRecord | null> {
  return findBy(store, MODELS.codes, 'codeHash', hashSecret(code));
}

/**
 * Atomically marks a code consumed with `claimId`, which commits the tokens
 * staged under it; false when another caller already did.
 */
export function claimCode(store: OAuthStore, codeId: string, now: Date, claimId: string): Promise<boolean> {
  return claimIfUnset(store, MODELS.codes, codeId, ['consumedAt'], { consumedAt: now }, claimId);
}

export function findGrant(store: OAuthStore, grantId: string): Promise<OAuthGrantRecord | null> {
  return findBy(store, MODELS.grants, 'id', grantId);
}

/**
 * The grant, while it is unrevoked and its user still exists and is not
 * disabled (the same owner rule API keys follow); null otherwise. This is the
 * one grant rule: token issuance checks it before staging and again after its
 * claim commits, and `activeTokenState` checks it at every use.
 */
export async function findLiveGrant(store: OAuthStore, grantId: string): Promise<OAuthGrantRecord | null> {
  const grant = await findGrant(store, grantId);
  return grant && !grant.revokedAt && (await isActiveUser(store, grant.userId)) ? grant : null;
}

/**
 * Revokes a grant. Every code, access token and refresh token issued under it
 * stops working at once, because each validity check reads the grant. Its
 * tokens' entries are then retired within `AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS`;
 * past it, or on an index failure, the retryable
 * `AuthFnPlacementDirectoryUnavailableError` is thrown with the grant revoked.
 */
export async function revokeGrant(
  store: OAuthStore,
  grantId: string,
  reason: string,
  now: Date,
  /** The token presented for the revocation: its retirement is awaited even when it is rotated. */
  presented?: OAuthTokenRecord,
  /** Recorded when this call revokes the grant. */
  event?: GrantRevocationEvent
): Promise<boolean> {
  placementOf(store); // A misconfigured placement fails before any write.
  const revoked = await markGrantRevoked(store, grantId, reason, now, event);
  // Also after an earlier revocation, so a retry retires what a failed one left.
  await retireGrantTokenPlacements(store, [grantId], now, presented);
  return revoked;
}

/**
 * Revokes the grant locally only; true when this call revoked it. With
 * `event`, the event is staged under the revocation's claim, so it commits
 * exactly when this call revokes the grant.
 */
async function markGrantRevoked(
  store: OAuthStore,
  grantId: string,
  reason: string,
  now: Date,
  event?: GrantRevocationEvent
): Promise<boolean> {
  const data = { revokedAt: now, revokedReason: reason, updatedAt: now };
  const claimId = createIdentifier('ocl');
  // A user already erased has nothing left to record.
  const staged = event && await stageGrantEvent(store, grantId, {
    ...event,
    grantId,
    witness: { kind: 'claim', model: MODELS.grants, id: grantId },
    claimId,
    now
  });
  const revoked = await claimIfUnset(store, MODELS.grants, grantId, ['revokedAt'], data, claimId);
  if (staged) await settleEvent(store, staged, revoked, now);
  return revoked;
}

/**
 * Revokes a grant where the caller's outcome follows from the local
 * revocation alone: a replayed code, device code or refresh token (answered
 * `invalid_grant`), and an authorization or device approval withdrawn,
 * expired or decided meanwhile (consent removed, denial recorded). Once the
 * grant is revoked, retiring its tokens' entries, reading them included, is
 * best effort and waits at most `POST_COMMIT_RETIREMENT_WAIT_MS`: a failure or
 * hang leaves the entries, whose tokens the cell already refuses, for a later
 * revocation or backfill. Storage errors of the revocation itself still throw.
 */
export async function revokeGrantWithBoundedRetirement(
  store: OAuthStore,
  grantId: string,
  reason: string,
  now: Date,
  /** Recorded when this call revokes the grant. */
  event?: GrantRevocationEvent
): Promise<boolean> {
  placementOf(store); // A misconfigured placement fails before any write.
  const revoked = await markGrantRevoked(store, grantId, reason, now, event);
  await waitBrieflyForRetirement(store, () => retireGrantTokenPlacements(store, [grantId], now));
  return revoked;
}

/**
 * Retires the routing entries of every unexpired token issued under revoked
 * grants, staged ones included, within `AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS`
 * (`retireGrantTokensInTurn`). Through the cell's configured placement, a
 * rotated refresh token whose retirement is recorded for that placement's
 * `indexId` (`isRotationRetired`) is skipped unless it is `presented`, the
 * token a client revoked, so the wait does not grow with the grants' rotation
 * history. The cell's configured placement has an `indexId` (`placementOf`
 * refuses one without). Through any other placement, or one without an `indexId`, every
 * unexpired token is awaited. Index or
 * inventory failures and timeouts throw the retryable
 * `AuthFnPlacementDirectoryUnavailableError`; the grants stay revoked.
 */
async function retireGrantTokenPlacements(
  store: OAuthStore,
  grantIds: string[],
  now: Date,
  presented?: OAuthTokenRecord
): Promise<void> {
  const placement = placementOf(store);
  if (!placement || grantIds.length === 0) return;
  const records: Array<Promise<void>> = [];
  // The deadline's own monotonic clock, so a wall-clock step cannot extend the wait.
  const startedAt = performance.now();
  if (!(await awaitAuthFnPlacementDeadline(retireGrantTokensInTurn(store, placement, grantIds, now, records, presented)))) {
    throw new AuthFnPlacementDirectoryUnavailableError('Credential placement index is unavailable');
  }
  // Every entry is retired: wait for the rotation records, so a later revocation skips them, only for
  // what is left of the deadline; a stalled record write never fails or delays a confirmed revocation past it.
  const remaining = AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS - (performance.now() - startedAt);
  if (remaining > 0) await settledOrAfter(Promise.all(records), remaining);
}

/** Grants per inventory query, within the bind-parameter limits of supported adapters. */
const GRANT_INVENTORY_CHUNK = 50;

/**
 * Reads the grants' tokens a chunk of grants at a time, starting the next
 * read once the previous one has settled or `AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS`
 * has passed, into one retirement queue for the whole operation. The queue
 * starts one retirement at a time, the next once the previous has settled or
 * that time has passed, so a stalled index gets at most one new call per
 * attempt time: current and `presented` tokens as soon as they are read, and
 * rotated ones only once every read has settled or one has outlasted its
 * time, so current tokens of every chunk go first. A chunk whose read fails or stalls neither
 * drops the retirement of tokens already read nor keeps later chunks unread.
 * Each rotated token whose retirement confirms through the cell's configured
 * placement is recorded for its `indexId` (`recordRotationRetired`) as soon as
 * it confirms, into `records`, so a retry after a timeout skips it; the result
 * never waits on a record. Resolves whether every
 * chunk was read and every retirement confirmed; never rejects.
 */
async function retireGrantTokensInTurn(
  store: OAuthStore,
  placement: AuthFnResolvedCredentialPlacement,
  grantIds: string[],
  now: Date,
  records: Array<Promise<void>>,
  presented?: OAuthTokenRecord
): Promise<boolean> {
  const indexId = authFnRetirementRecordIndexId(placement);
  const queue: RetirementQueue = { current: [], rotated: [], takenCurrent: 0, takenRotated: 0 };
  const attempts: Array<Promise<boolean>> = [];
  const startedAt = Date.now();
  // The time each retirement runs at, so a fence written late still lasts its full TTL.
  const clock = () => new Date(now.getTime() + Math.max(0, Date.now() - startedAt));
  // Rotated tokens wait until every read has settled or one has outlasted its time.
  let started = false;
  // Set and cleared synchronously, so tokens queued while it drains are taken by the same drain.
  let running = false;
  let drained: Promise<void> = Promise.resolve();
  const drain = async () => {
    try {
      for (let token = nextToRetire(queue, started); token; token = nextToRetire(queue, started)) {
        const record = token;
        const attempt = retireAuthFnCredentialPlacement(placement, tokenCredential(record), clock).then(() => {
          if (indexId && record.rotatedAt) records.push(recordRotationRetired(store, { field: 'id', value: record.id }, indexId));
          return true;
        }, () => false);
        attempts.push(attempt);
        await settledOrAfter(attempt, AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS); // NOSONAR S9382: one entry at a time bounds index load
      }
    } finally {
      running = false;
    }
  };
  const startDrain = () => {
    if (running) return;
    running = true;
    drained = drain();
  };
  const enqueue = (tokens: OAuthTokenRecord[]) => {
    for (const token of tokens) {
      if (!token.rotatedAt || token.id === presented?.id) queue.current.push(token);
      else if (!isRotationRetired(token, indexId)) queue.rotated.push(token);
    }
    startDrain();
  };
  const reads: Array<Promise<boolean>> = [];
  for (let start = 0; start < grantIds.length; start += GRANT_INVENTORY_CHUNK) {
    // A read that throws synchronously is handled like one that rejects.
    const read = Promise.resolve().then(() => store.database.findMany<OAuthTokenRecord>({
      model: MODELS.tokens,
      where: [
        { field: 'grantId', operator: 'in', value: grantIds.slice(start, start + GRANT_INVENTORY_CHUNK) },
        { field: 'expiresAt', operator: 'gt', value: now }
      ],
      namespace: namespace(store)
    })).then((tokens) => { enqueue(tokens); return true; }, () => false);
    reads.push(read);
    let settled = false;
    void read.then(() => { settled = true; });
    await settledOrAfter(read, AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS); // NOSONAR S9382: one chunk read at a time bounds storage load
    // A read that outlasts its time releases rotated tokens, so stalled reads cannot hold back what was read.
    if (!settled) {
      started = true;
      startDrain();
    }
  }
  started = true;
  startDrain();
  const read = (await Promise.all(reads)).every(Boolean);
  // Every read has settled, so nothing is queued after the latest drain.
  await drained;
  return read && (await Promise.all(attempts)).every(Boolean);
}

interface RetirementQueue {
  current: OAuthTokenRecord[];
  rotated: OAuthTokenRecord[];
  /** How many of each list were taken. */
  takenCurrent: number;
  takenRotated: number;
}

/** The next queued token to retire, current tokens (also ones a late read queued) before rotated ones, if `rotated`. */
function nextToRetire(queue: RetirementQueue, rotated: boolean): OAuthTokenRecord | undefined {
  if (queue.takenCurrent < queue.current.length) return queue.current[queue.takenCurrent++];
  if (rotated && queue.takenRotated < queue.rotated.length) return queue.rotated[queue.takenRotated++];
  return undefined;
}

/** Returns the result of `work`, or undefined if it rejects or `ms` passes first. */
async function settledOrAfter<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([work.catch(() => undefined), elapsed]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A rotated refresh token whose entry's retirement in the index `indexId`
 * names was confirmed, by its rotation, a revocation or a backfill, so a
 * revocation through the cell's configured placement with that `indexId`
 * (`authFnRetirementRecordIndexId`) need not wait on it again. A record
 * naming any other index, or no `indexId` to compare, is not trusted.
 */
function isRotationRetired(token: OAuthTokenRecord, indexId: string | null): boolean {
  return token.kind === 'refresh' && Boolean(token.rotatedAt) && indexId !== null
    && token.placementRetiredIndexId === indexId;
}

/**
 * Records on rotated refresh tokens that their entries' retirement in the
 * index named `indexId` was confirmed (`isRotationRetired`); called only for
 * the cell's configured index. Best effort and never rejects: a token left
 * unrecorded is retired again by its grant's revocation.
 */
async function recordRotationRetired(
  store: OAuthStore,
  token: { field: 'id' | 'tokenHash'; value: string },
  indexId: string
): Promise<void> {
  try {
    // One row per update, within every supported adapter's bind-parameter limit.
    await store.database.updateMany({
      model: MODELS.tokens,
      where: [
        { field: token.field, operator: 'eq', value: token.value },
        { field: 'kind', operator: 'eq', value: 'refresh' },
        { field: 'rotatedAt', operator: 'ne', value: null }
      ],
      data: { placementRetiredIndexId: indexId },
      namespace: namespace(store)
    });
  } catch {
    // Left unrecorded: its grant's revocation retires it again.
  }
}

/**
 * Retires the routing entries of tokens that can no longer be used (revoked,
 * rotated, or issued under a grant that ended), within
 * `AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS` (`retireAuthFnCredentialPlacements`). An expired token is skipped: its
 * entry no longer routes. Index failures and timeouts throw the retryable
 * `AuthFnPlacementDirectoryUnavailableError`.
 */
export async function retireTokenPlacements(
  store: OAuthStore,
  records: OAuthTokenRecord[],
  now: Date
): Promise<void> {
  const placement = placementOf(store);
  if (!placement) return;
  const unexpired = records.filter((record) => record.expiresAt.getTime() > now.getTime());
  await retireAuthFnCredentialPlacements(placement, unexpired.map(tokenCredential), now);
}

/**
 * Best-effort retirement after a claim has committed: the response neither
 * fails nor waits longer than `POST_COMMIT_RETIREMENT_WAIT_MS` for the index,
 * so a slow index cannot hold committed tokens back (a client retrying a
 * spent refresh token would revoke its grant as reuse). The cell refuses the
 * retired tokens by itself; a later revocation or backfill retires entries left.
 */
export function retireTokenPlacementsAfterCommit(
  store: OAuthStore,
  records: OAuthTokenRecord[],
  now: Date
): Promise<void> {
  return waitBrieflyForRetirement(store, () => retireTokenPlacements(store, records, now));
}

/**
 * `retireTokenPlacementsAfterCommit` for the refresh token a rotation has just
 * spent; once its retirement through the cell's configured placement is
 * confirmed, that is recorded on its row for the placement's `indexId`
 * (`recordRotationRetired`), so revoking its grant later through that index
 * does not wait on it. An unconfirmed one, or one retired through any other
 * placement, is retired, and awaited, by that revocation.
 */
export function retireRotatedTokenPlacementAfterCommit(
  store: OAuthStore,
  record: OAuthTokenRecord,
  now: Date
): Promise<void> {
  return waitBrieflyForRetirement(store, async () => {
    await retireTokenPlacements(store, [record], now);
    const placement = placementOf(store);
    const indexId = placement && authFnRetirementRecordIndexId(placement);
    if (indexId) await recordRotationRetired(store, { field: 'id', value: record.id }, indexId);
  });
}

/**
 * Runs a best-effort retirement on an opted-in cell, waiting for it at most
 * `POST_COMMIT_RETIREMENT_WAIT_MS` and never failing; past the wait it carries
 * on in the background.
 */
async function waitBrieflyForRetirement(store: OAuthStore, retire: () => Promise<void>): Promise<void> {
  if (!placementOf(store)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, POST_COMMIT_RETIREMENT_WAIT_MS);
  });
  try {
    await Promise.race([Promise.resolve().then(retire).catch(() => undefined), waited]);
  } finally {
    clearTimeout(timer);
  }
}

function tokenCredential(record: OAuthTokenRecord): AuthFnStoredCredential {
  return { credentialHash: record.tokenHash, userId: record.userId, expiresAt: record.expiresAt };
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresIn: number;
  scopes: string[];
}

export interface StagedTokens {
  tokens: IssuedTokens;
  claimId: string;
  /** The staged access and refresh token rows. */
  records: OAuthTokenRecord[];
}

/**
 * Stages a one-hour access token for `scopes` and a 30-day refresh token for
 * the full grant scope, in exchange for the code, device code or refresh token
 * `sourceId`. Both are written before the caller claims the source with the
 * returned `claimId` (`claimCode`, `claimDeviceCode`, `claimRefreshToken`), and neither is valid until
 * that claim commits: the claim is the single commit point. A failure before
 * it leaves the source unspent and the staged rows inert; a lost race leaves
 * the loser's rows inert. If the response is lost after the claim, a retry is
 * a replay, which revokes the grant (RFC 6749 4.1.2).
 *
 * On a cell with credential placement, both tokens are indexed concurrently after they are
 * staged and before the claim: an index failure throws before the commit
 * point, leaving the source unspent and the staged rows inert. An entry
 * never makes a token valid: the cell still requires the committed claim.
 */
export async function stageTokens(
  store: OAuthStore,
  grant: OAuthGrantRecord,
  scopes: string[],
  now: Date,
  sourceId: string
): Promise<StagedTokens> {
  placementOf(store); // A misconfigured placement fails before any write.
  const accessToken = createSecret('oat');
  const refreshToken = createSecret('ort');
  const claimId = createIdentifier('ocl');
  const base = {
    grantId: grant.id,
    clientId: grant.clientId,
    userId: grant.userId,
    resource: grant.resource,
    rotatedAt: null,
    revokedAt: null,
    sourceId,
    issuingClaimId: claimId,
    createdAt: now
  };
  const access: OAuthTokenRecord = {
    ...base,
    id: createIdentifier('otk'),
    kind: 'access',
    tokenHash: hashSecret(accessToken),
    scopes,
    expiresAt: addSeconds(now, OAUTH_ACCESS_TOKEN_TTL_SECONDS)
  };
  const refresh: OAuthTokenRecord = {
    ...base,
    id: createIdentifier('otk'),
    kind: 'refresh',
    tokenHash: hashSecret(refreshToken),
    scopes: grant.scopes,
    expiresAt: addSeconds(now, OAUTH_REFRESH_TOKEN_TTL_SECONDS)
  };
  await insertForUser(store, MODELS.tokens, access);
  await insertForUser(store, MODELS.tokens, refresh);
  const placement = placementOf(store);
  if (placement) {
    await indexAuthFnCredentialPlacements(placement, [tokenCredential(access), tokenCredential(refresh)]);
  }
  return {
    tokens: { accessToken, refreshToken, accessTokenExpiresIn: OAUTH_ACCESS_TOKEN_TTL_SECONDS, scopes },
    claimId,
    records: [access, refresh]
  };
}

export function findToken(store: OAuthStore, token: string): Promise<OAuthTokenRecord | null> {
  return findBy(store, MODELS.tokens, 'tokenHash', hashSecret(token));
}

/**
 * Atomically spends a refresh token with `claimId`, which commits the tokens
 * staged under it; false when it was already rotated or revoked.
 */
export function claimRefreshToken(store: OAuthStore, tokenId: string, now: Date, claimId: string): Promise<boolean> {
  return claimIfUnset(store, MODELS.tokens, tokenId, ['rotatedAt', 'revokedAt'], { rotatedAt: now }, claimId);
}

/**
 * Revokes one access token and retires its routing entry within
 * `AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS`; repeating it retires what a
 * failed one left. The revocation claims the row (an access token is never
 * a token source, so its `claimId` is otherwise unused) and records
 * `oauth.token.revoked` when this call revoked it.
 */
export async function revokeToken(store: OAuthStore, record: OAuthTokenRecord, now: Date): Promise<void> {
  placementOf(store); // A misconfigured placement fails before any write.
  if (record.kind !== 'access') {
    throw new Error('revokeToken revokes access tokens; revoke a refresh token through its grant');
  }
  // A token of an erased user (kept until its entry stops routing) records nothing.
  if (!record.revokedAt) {
    const claimId = createIdentifier('ocl');
    const staged = await stageEventUnlessErased(store, {
      kind: 'oauth.token.revoked',
      userId: record.userId,
      clientId: record.clientId,
      resource: record.resource,
      grantId: record.grantId,
      tokenKind: 'access',
      witness: { kind: 'claim', model: MODELS.tokens, id: record.id },
      claimId,
      now
    });
    const revoked = await claimIfUnset(store, MODELS.tokens, record.id, ['revokedAt'], { revokedAt: now }, claimId);
    if (staged) await settleEvent(store, staged, revoked, now);
  }
  await retireTokenPlacements(store, [record], now);
}

/**
 * The one validity rule for issued tokens: the token is of the expected
 * kind, unexpired and unrevoked, the claim that issued it committed (its code,
 * device code or parent refresh token stores `issuingClaimId`), and its grant is live
 * (`findLiveGrant`).
 */
export async function loadActiveToken(
  store: OAuthStore,
  token: string,
  kind: OAuthTokenKind,
  now: Date
): Promise<{ record: OAuthTokenRecord; grant: OAuthGrantRecord } | null> {
  const record = await findToken(store, token);
  return record ? activeTokenState(store, record, kind, now) : null;
}

/** Where the code, device code or refresh token a token was issued for is stored. */
function sourceModelOf(sourceId: string): Model {
  if (sourceId.startsWith(`${CODE_ID_PREFIX}_`)) {
    return MODELS.codes;
  }
  return sourceId.startsWith(`${DEVICE_CODE_ID_PREFIX}_`) ? DEVICE_CODE_MODEL : MODELS.tokens;
}

/** Applies the validity rule of `loadActiveToken` to a record already loaded. */
export async function activeTokenState(
  store: OAuthStore,
  record: OAuthTokenRecord,
  kind: OAuthTokenKind,
  now: Date
): Promise<{ record: OAuthTokenRecord; grant: OAuthGrantRecord } | null> {
  if (record.kind !== kind || record.revokedAt || record.expiresAt.getTime() <= now.getTime()) {
    return null;
  }
  if (!(await isCommittedToken(store, record))) {
    return null;
  }
  const grant = await findLiveGrant(store, record.grantId);
  return grant ? { record, grant } : null;
}

/** The claim that issued the token committed: its source stores `issuingClaimId`. */
async function isCommittedToken(store: OAuthStore, record: OAuthTokenRecord): Promise<boolean> {
  const source = await findBy<{ claimId?: string | null }>(store, sourceModelOf(record.sourceId), 'id', record.sourceId);
  return Boolean(source?.claimId) && source?.claimId === record.issuingClaimId;
}

/**
 * The stored OAuth access and refresh tokens of one cell for
 * `backfillAuthFnCredentialPlacements`, paged by token ID, each with its
 * state under the token validity rule: expired, orphaned (its user was
 * deleted), revoked (the token or its grant), rotated (a spent refresh
 * token), uncommitted (its issuing claim never committed, as for a lost
 * race) or live. A disabled user's tokens stay live here: the user's state is
 * checked at every use.
 */
export function createOAuthCredentialPlacementSource(store: OAuthStore): AuthFnCredentialPlacementSource {
  return {
    async *scan({ now, pageSize, includeExpiredRotations }) {
      let after: string | undefined;
      for (;;) {
        const page = await store.database.findMany<OAuthTokenRecord>({
          model: MODELS.tokens,
          where: after === undefined ? [] : [{ field: 'id', operator: 'gt', value: after }],
          orderBy: [{ field: 'id', direction: 'asc' }],
          limit: pageSize,
          namespace: namespace(store)
        });
        // Read once per page, and only for a row that needs it; each read is awaited where it starts.
        const grants = new Map<string, Promise<OAuthGrantRecord | null>>();
        const owners = new Map<string, Promise<boolean>>();
        const liveTokens = new Map<string, Promise<boolean>>();
        const lookups = {
          grant: (grantId: string) => cached(grants, grantId, () => findGrant(store, grantId)),
          ownerExists: (userId: string) => cached(owners, userId, () => userExists(store, userId)),
          hasLiveToken: includeExpiredRotations ? (id: string) => cached(liveTokens, id, () => grantHasLiveToken(store, id, now)) : undefined
        };
        for (const record of page) {
          const status = await scannedTokenStatus(store, record, now, lookups); // NOSONAR S9382: paged scan
          yield { kind: `oauth_${record.kind}_token`, ...tokenCredential(record), status };
        }
        if (page.length < pageSize) return;
        after = page[page.length - 1].id;
      }
    },
    // A deleted user's token row that account deletion kept until its entry stopped routing.
    async removeOrphaned(credential) {
      if (credential.userId === null) return false;
      const removed = await store.database.deleteMany({
        model: MODELS.tokens,
        where: [
          { field: 'tokenHash', operator: 'eq', value: credential.credentialHash },
          { field: 'userId', operator: 'eq', value: credential.userId }
        ],
        namespace: namespace(store)
      });
      return Number.isFinite(removed) && removed > 0;
    },
    // A rotated refresh token whose hash the backfill retired is recorded as a rotation would (`isRotationRetired`);
    // the backfill calls this only for the cell's configured index (or the one it will opt in with).
    async recordRetired(credential, indexId) {
      if (credential.kind !== 'oauth_refresh_token') return;
      await recordRotationRetired(store, { field: 'tokenHash', value: credential.credentialHash }, indexId);
    }
  };
}

function cached<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  let pending = cache.get(key);
  if (!pending) {
    pending = read();
    cache.set(key, pending);
    // A failed read is not kept, so the next row reads again.
    pending.catch(() => {
      if (cache.get(key) === pending) cache.delete(key);
    });
  }
  return pending;
}

/**
 * An expired rotation still ends its grant on replay while another token is
 * live. Other expired rows only read the owner for orphan cleanup.
 */
async function scannedTokenStatus(
  store: OAuthStore,
  record: OAuthTokenRecord,
  now: Date,
  lookups: {
    grant: (grantId: string) => Promise<OAuthGrantRecord | null>;
    ownerExists: (userId: string) => Promise<boolean>;
    hasLiveToken?: (grantId: string) => Promise<boolean>;
  }
): Promise<AuthFnStoredCredentialStatus> {
  const expired = record.expiresAt.getTime() <= now.getTime();
  const rotated = record.kind === 'refresh' && !!record.rotatedAt;
  if (expired && (!rotated || !lookups.hasLiveToken)) {
    // A deleted user's row that account deletion kept is still removed once it
    // expires; a failed owner read leaves it expired, so the scan goes on.
    return (await lookups.ownerExists(record.userId).catch(() => true)) ? 'expired' : 'orphaned';
  }
  if (!(await lookups.ownerExists(record.userId))) return 'orphaned';
  const grant = await lookups.grant(record.grantId);
  if (record.revokedAt || !grant || grant.revokedAt) return expired ? 'expired' : 'revoked';
  if (rotated) return !expired || await lookups.hasLiveToken?.(record.grantId) ? 'rotated' : 'expired';
  return (await isCommittedToken(store, record)) ? 'live' : 'uncommitted';
}

async function grantHasLiveToken(store: OAuthStore, grantId: string, now: Date): Promise<boolean> {
  const tokens = await store.database.findMany<OAuthTokenRecord>({
    model: MODELS.tokens,
    where: [
      { field: 'grantId', operator: 'eq', value: grantId },
      { field: 'expiresAt', operator: 'gt', value: now }
    ],
    namespace: namespace(store)
  });
  for (const token of tokens) {
    if (!token.revokedAt && !token.rotatedAt && await isCommittedToken(store, token)) return true; // NOSONAR S9382: stop at the first live token
  }
  return false;
}

/** The user still exists (disabled or not). */
async function userExists(store: OAuthStore, userId: string): Promise<boolean> {
  const user = await store.database.findOne({
    model: 'users',
    where: [{ field: 'id', operator: 'eq', value: userId }],
    namespace: namespace(store)
  });
  return user !== null;
}

/** The user exists and is not disabled; shared with the API-key owner rule. */
export async function isActiveUser(store: OAuthStore, userId: string): Promise<boolean> {
  return (await findActiveApiKeyOwner({ database: store.database, namespace: namespace(store) }, userId)) !== null;
}

export function toAccessTokenInfo(record: OAuthTokenRecord): OAuthAccessTokenInfo {
  return {
    tokenId: record.id,
    grantId: record.grantId,
    clientId: record.clientId,
    userId: record.userId,
    resource: record.resource,
    scopes: [...record.scopes],
    issuedAt: record.createdAt,
    expiresAt: record.expiresAt
  };
}

/**
 * Verifies an access token for a resource server in the same process. Returns
 * `null` unless the token is active and was issued for exactly `resource`
 * (its audience, RFC 8707). Pass the result to `requireScopes`.
 */
export async function verifyOAuthAccessToken(
  store: OAuthStore,
  token: string,
  options: { resource: string; now?: () => Date }
): Promise<OAuthAccessTokenInfo | null> {
  if (typeof token !== 'string' || token.length === 0 || typeof options?.resource !== 'string') {
    return null;
  }
  const active = await loadActiveToken(store, token, 'access', options.now?.() ?? new Date());
  return active?.record.resource === options.resource ? toAccessTokenInfo(active.record) : null;
}

/** A user's authorization of one client at one resource. */
export interface OAuthTriple {
  userId: string;
  clientId: string;
  resource: string;
}

function whereTriple({ userId, clientId, resource }: OAuthTriple) {
  return [
    { field: 'userId', operator: 'eq' as const, value: userId },
    { field: 'clientId', operator: 'eq' as const, value: clientId },
    { field: 'resource', operator: 'eq' as const, value: resource }
  ];
}

/**
 * Disconnects an app: the user's access for `clientId` at `resource`. The
 * consent is removed, so even a trusted client shows the consent page again,
 * and every live grant of that user, client and resource is revoked, with
 * every code, access token and refresh token issued under them. Returns the
 * number of grants revoked.
 *
 * The disconnect first writes a new generation for the triple. An
 * authorization in progress reads the generation before it reads or records
 * consent and again after it creates its grant; seeing it change, it revokes
 * its grant and removes the consent it recorded. A grant created before the
 * lookup below is revoked here; one created after it sees the change.
 */
export async function disconnectOAuthClient(
  store: OAuthStore,
  input: OAuthTriple & { now?: () => Date }
): Promise<number> {
  const { userId, clientId, resource } = input;
  const triple = { userId, clientId, resource };
  const now = input.now?.() ?? new Date();
  placementOf(store); // A misconfigured placement fails before any write.
  const [first] = (await findDisconnects(store, triple)).sort((a, b) => (a.id < b.id ? -1 : 1));
  const superseded = first?.generation ?? INITIAL_GENERATION;
  const eventId = disconnectEventId(triple, superseded, first?.updatedAt ? new Date(first.updatedAt) : null);
  let event = await hasAuthorization(store, triple, superseded)
    ? await stageDisconnectEvent(store, triple, eventId, superseded, now)
    : undefined;
  await writeNewGeneration(store, triple, now);
  // An authorization that stood checked the superseded generation before the
  // write above, so its consent or grant is visible by now.
  if (!event && await hasAuthorization(store, triple, superseded)) {
    event = await stageDisconnectEvent(store, triple, eventId, superseded, now);
  }
  // The new generation committed the disconnect.
  if (event) await settleEvent(store, event, true, now);
  // Consent goes before the grants: if revoking a grant then fails, a retry
  // still finds the grant, while consent left behind would silently re-authorize.
  await store.database.deleteMany({ model: MODELS.consents, where: whereTriple(triple), namespace: namespace(store) });
  const grants = await store.database.findMany<OAuthGrantRecord>({
    model: MODELS.grants,
    where: whereTriple(triple),
    namespace: namespace(store)
  });
  let revoked = 0;
  // Required order: the grants are revoked only after the consent delete
  // above, one at a time. A storage failure stops with the earlier grants
  // revoked and leaves the rest live for a retry to find; they are not batched.
  for (const grant of grants) {
    if (!grant.revokedAt && (await markGrantRevoked(store, grant.id, 'revoked', now))) { // NOSONAR S9382: sequential by design (required order above)
      revoked += 1;
    }
  }
  // Only once every grant is revoked locally, so the placement index never
  // holds back a revocation: retire their tokens' entries, earlier revoked
  // grants' too (a retry retires what a failed disconnect left), in one pass,
  // and report an index failure as retryable.
  await retireGrantTokenPlacements(store, grants.map((grant) => grant.id), now);
  return revoked;
}

/**
 * Disconnects the app a grant belongs to, by grant ID (for example from a
 * token's `grantId`). With `userId`, only that user's grant is accepted. Like
 * `disconnectOAuthClient`, it revokes every live grant of the same user,
 * client and resource, not only `grantId`, and removes the consent. Returns
 * whether a live grant was revoked.
 */
export async function revokeOAuthGrant(
  store: OAuthStore,
  grantId: string,
  options?: { userId?: string; now?: () => Date }
): Promise<boolean> {
  const grant = await findGrant(store, grantId);
  if (!grant || (options?.userId !== undefined && grant.userId !== options.userId)) {
    return false;
  }
  const { userId, clientId, resource } = grant;
  return (await disconnectOAuthClient(store, { userId, clientId, resource, now: options?.now })) > 0;
}

/** The generation before the triple's first disconnect. */
const INITIAL_GENERATION = 'initial';

type DisconnectRow = { id: string; generation: string; updatedAt?: Date | string | null };

function findDisconnects(store: OAuthStore, triple: OAuthTriple): Promise<DisconnectRow[]> {
  return store.database.findMany<DisconnectRow>({ model: MODELS.disconnects, where: whereTriple(triple), namespace: namespace(store) });
}

/**
 * The triple's disconnect generation, whatever the disconnect history: its
 * disconnect row holds the value. Concurrent first disconnects can each add
 * a row; the one with the lowest ID decides. Every value written is new and
 * each disconnect overwrites every row, so a generation read before a
 * disconnect never matches one read after it.
 */
export async function readGeneration(store: OAuthStore, triple: OAuthTriple): Promise<string> {
  const [first] = (await findDisconnects(store, triple)).sort((a, b) => (a.id < b.id ? -1 : 1));
  return first?.generation ?? INITIAL_GENERATION;
}

/** Whether the triple has consent in `generation` or an unrevoked grant: something a disconnect ends. */
async function hasAuthorization(store: OAuthStore, triple: OAuthTriple, generation: string): Promise<boolean> {
  if ((await findConsents(store, triple, generation)).length > 0) return true;
  const grants = await store.database.findMany<OAuthGrantRecord>({
    model: MODELS.grants,
    where: whereTriple(triple),
    namespace: namespace(store)
  });
  return grants.some((grant) => !grant.revokedAt);
}

/**
 * Stages the disconnect's `oauth.consent.revoked` event. Every disconnect that
 * supersedes the same generation shares one event, by ID (`disconnectEventId`),
 * so concurrent and retried disconnects of that generation record the
 * transition once. It commits once the generation has moved past the
 * superseded one (see `EventWitness`).
 */
async function stageDisconnectEvent(
  store: OAuthStore,
  triple: OAuthTriple,
  id: string,
  superseded: string,
  now: Date
): Promise<StagedEvent> {
  try {
    return await stageEvent(store, {
      id,
      kind: 'oauth.consent.revoked',
      ...triple,
      witness: { kind: 'generation' },
      claimId: superseded,
      now
    });
  } catch (error) {
    // Another disconnect of the same generation staged it first.
    const existing = await findEvent(store, id);
    if (existing) return existing;
    throw error;
  }
}

async function writeNewGeneration(store: OAuthStore, triple: OAuthTriple, now: Date): Promise<void> {
  if ((await findDisconnects(store, triple)).length === 0) {
    const id = createIdentifier('odc');
    await insertForUser(store, MODELS.disconnects, { ...triple, id, generation: createIdentifier('ogn'), createdAt: now, updatedAt: now });
  }
  await store.database.updateMany({
    model: MODELS.disconnects,
    where: whereTriple(triple),
    data: { generation: createIdentifier('ogn'), updatedAt: now },
    namespace: namespace(store)
  });
}

function findConsents(store: OAuthStore, triple: OAuthTriple, generation: string): Promise<OAuthConsentRecord[]> {
  return store.database.findMany<OAuthConsentRecord>({
    model: MODELS.consents,
    where: [...whereTriple(triple), { field: 'generation', operator: 'eq', value: generation }],
    namespace: namespace(store)
  });
}

function unionScopes(records: OAuthConsentRecord[], scopes: string[] = []): string[] {
  return [...new Set([...records.flatMap((record) => record.scopes), ...scopes])];
}

/**
 * The scopes the user has approved for the triple since its latest disconnect
 * (`generation`, from `readGeneration`): the union of those approvals, or
 * null when there is none. An approval made before a disconnect never counts
 * after it, even if it was written late.
 */
export async function findConsentScopes(store: OAuthStore, triple: OAuthTriple, generation: string): Promise<string[] | null> {
  const records = await findConsents(store, triple, generation);
  return records.length === 0 ? null : unionScopes(records);
}

/**
 * Records that the user approved `scopes` for the triple in `generation`;
 * returns the approval's ID and its pending `oauth.consent.granted` event,
 * which the caller commits (`commitApprovalEvent`) before it hands out the
 * code, or drops when the approval is withdrawn. The new row stores the union
 * of the approvals it read, which the caller deletes (`deleteMergedConsents`)
 * once the approval stands, so a generation keeps one row plus one per
 * approval that ran concurrently, and a withdrawn approval keeps them. Concurrent approvals never overwrite each
 * other: each only deletes rows written before it read them.
 */
export async function recordConsent(
  store: OAuthStore,
  input: OAuthTriple & { scopes: string[]; generation: string; now: Date }
): Promise<{ id: string; event: StagedEvent; merged: string[] }> {
  const { now, scopes, ...consent } = input;
  const earlier = await findConsents(store, consent, consent.generation);
  const id = createIdentifier('ocs');
  // Committed by the approval itself, once it stands (`commitApprovalEvent`).
  const event = await stageEvent(store, {
    kind: 'oauth.consent.granted',
    userId: consent.userId,
    clientId: consent.clientId,
    resource: consent.resource,
    witness: { kind: 'writer' },
    claimId: id,
    now
  });
  // Required order: the union row is inserted before any row it merges is
  // deleted, so a failure part way never loses an approval. The deletes run
  // one at a time after it; they are not batched.
  await insertForUser(store, MODELS.consents, { ...consent, scopes: unionScopes(earlier, scopes), id, createdAt: now });
  return { id, event, merged: earlier.map((record) => record.id) };
}

/**
 * Deletes the approvals a standing approval's row merged (`recordConsent`),
 * one at a time after it stood, so a withdrawn approval keeps them.
 */
export async function deleteMergedConsents(store: OAuthStore, merged: string[]): Promise<void> {
  for (const consentId of merged) {
    await deleteConsent(store, consentId); // NOSONAR S9382: sequential by design (required order above)
  }
}

export async function deleteConsent(store: OAuthStore, consentId: string): Promise<void> {
  await store.database.deleteMany({ model: MODELS.consents, where: whereId(consentId), namespace: namespace(store) });
}

/**
 * Thrown by a write that found its user deleted; the write has been undone.
 * Endpoints answer it as `invalid_grant`, like any grant whose user is gone.
 */
export class OAuthUserDeletedError extends OAuthError {
  constructor() {
    super('invalid_grant', 'The user no longer exists');
    this.name = 'OAuthUserDeletedError';
  }
}

/**
 * Erases everything the provider holds for `userId`: grants, tokens, codes,
 * consents, disconnect records, the device codes the user approved or
 * denied, and lifecycle events not yet acknowledged. Shared client registrations and device requests no user has
 * decided are kept, as is every other user's data. Grants go first, which
 * stops every credential of the user at once. A failure leaves the rest for a
 * retry; repeating the call changes nothing more.
 *
 * On a cell with credential placement (`store` is its AuthFn runtime config,
 * or names the placement), a token row is deleted only once its entry no
 * longer routes (`retireAuthFnDeletedUserCredentials`). A row whose
 * retirement is not confirmed in time is kept, though the cell already
 * refuses its token, so that repeating the call or a backfill retires the
 * entry and removes the row.
 */
export async function eraseOAuthUserData(
  store: OAuthStore,
  userId: string,
  options: {
    /**
     * The user's identity key, resolved before the user was deleted (account
     * deletion's hook passes it), for a resolver that can no longer key them.
     */
    identityKey?: string;
    /** Account deletion hook state, shared with the core retirement pass. */
    operationState?: Map<symbol, unknown>;
  } = {}
): Promise<void> {
  // Grants first: a grant is what makes a code or token valid. Built here, not
  // at load, because the device module imports this one.
  const models = [
    // Events before the disconnect rows their pending disconnect events read.
    MODELS.grants, OAUTH_EVENTS_MODEL, MODELS.tokens, MODELS.codes, MODELS.consents, MODELS.disconnects, DEVICE_CODE_MODEL
  ];
  const placement = placementOf(store);
  let tokenReadTimedOut = false;
  for (const model of models) {
    // Sequential by design: the order above is the fail-closed order.
    if (model === MODELS.tokens && placement) {
      tokenReadTimedOut = !await eraseTokensOnceUnroutable(store, placement, userId, options); // NOSONAR S9382
      continue;
    }
    await store.database.deleteMany({ // NOSONAR S9382
      model,
      where: [{ field: 'userId', operator: 'eq', value: userId }],
      namespace: namespace(store)
    });
  }
  if (tokenReadTimedOut) {
    throw new AuthFnError('AUTHFN_BACKEND_UNAVAILABLE', 'The OAuth token inventory read timed out during account erasure', {
      status: 503,
      retryable: true
    });
  }
}

/** Deletes a deleted user's token rows whose entries no longer route; see `eraseOAuthUserData`. */
async function eraseTokensOnceUnroutable(
  store: OAuthStore,
  placement: AuthFnResolvedCredentialPlacement,
  userId: string,
  { identityKey, operationState }: { identityKey?: string; operationState?: Map<symbol, unknown> }
): Promise<boolean> {
  const read = store.database.findMany<OAuthTokenRecord>({
    model: MODELS.tokens,
    where: [{ field: 'userId', operator: 'eq', value: userId }],
    namespace: namespace(store)
  });
  const outcome = operationState
    ? await settledOrAfter(read.then((tokens) => ({ tokens }), (error: unknown) => ({ error })), AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS)
    : { tokens: await read };
  if (!outcome) {
    operationState?.set(AUTHFN_OAUTH_TOKEN_INVENTORY_TIMED_OUT, true);
    return false;
  }
  if ('error' in outcome) throw outcome.error;
  const { tokens } = outcome;
  const unroutable = await retireAuthFnDeletedUserCredentials(
    placement, userId, tokens.map(tokenCredential), new Date(), identityKey, operationState
  );
  const ids = tokens.filter((token) => unroutable.has(token.tokenHash)).map((token) => token.id);
  for (let start = 0; start < ids.length; start += ERASE_CHUNK_SIZE) {
    await store.database.deleteMany({ // NOSONAR S9382: bounded chunks
      model: MODELS.tokens,
      where: [
        { field: 'userId', operator: 'eq', value: userId },
        { field: 'id', operator: 'in', value: ids.slice(start, start + ERASE_CHUNK_SIZE) }
      ],
      namespace: namespace(store)
    });
  }
  return true;
}

/** Token rows deleted per statement, within every supported adapter's bind-parameter limit. */
const ERASE_CHUNK_SIZE = 100;

/**
 * Fences a write against account deletion. Validity checks already reject a
 * deleted user's credentials, but a write that lands after the erasure would
 * leave rows that identify the user. Called after each user-scoped insert: if
 * the user row is gone by then, the writer erases what it left and fails.
 * A write that still sees the user is covered by the sweep that runs after
 * the user row is deleted.
 */
export async function fenceDeletedUser(store: OAuthStore, userId: string): Promise<void> {
  if (!(await findUserById({ database: store.database, namespace: store.namespace }, userId))) {
    await eraseOAuthUserData(store, userId);
    throw new OAuthUserDeletedError();
  }
}
