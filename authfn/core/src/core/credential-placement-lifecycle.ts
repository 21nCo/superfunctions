import type { AuthFnCredentialPlacementConfig } from '../plugin-types.js';
import type { AuthFnApiKeyRecord, AuthFnRuntimeConfig } from '../types.js';
import type { AuthFnCredentialPlacementIndex } from './credential-placement.js';
import {
  AuthFnConfigError,
  AuthFnConflictError,
  AuthFnPlacementDirectoryUnavailableError,
  AuthFnValidationError
} from './errors.js';
import { getMultiRegionPluginConfig } from './regions.js';
import { readApiKeyRole } from './root-keys.js';

/**
 * Routing expiry indexed for a credential that never expires (a legacy API
 * key without `expiresAt`). Fixed, so repeated backfills write the same entry.
 */
export const AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY = '9999-12-31T23:59:59.999Z';

const DEFAULT_BACKFILL_PAGE_SIZE = 200;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** An opted-in cell's credential placement settings, with `identityKeyForUserId` resolved. */
export interface AuthFnResolvedCredentialPlacement {
  index: AuthFnCredentialPlacementIndex;
  identityKeyForUserId: (userId: string) => string | Promise<string>;
  /** The index's stable identity (`credentialPlacement.indexId`), which retirement records name. */
  indexId?: string;
}

/** A stored bearer credential, described by its hash; never the credential itself. */
export interface AuthFnStoredCredential {
  credentialHash: string;
  /** The user the credential acts for; null for an unowned credential, which is never indexed. */
  userId: string | null;
  /** Null for a credential that never expires. */
  expiresAt: Date | null;
}

/** A stored API key as a credential. A root key authenticates no customer request, so it names no user and is never indexed. */
export function storedApiKey(
  record: Pick<AuthFnApiKeyRecord, 'secretHash' | 'userId' | 'expiresAt'>
): AuthFnStoredCredential {
  return {
    credentialHash: record.secretHash,
    userId: readApiKeyRole(record) === 'root' ? null : record.userId ?? null,
    expiresAt: record.expiresAt ?? null
  };
}

/**
 * A stored credential's state under its issuing plugin's own validity rules.
 * `revoked` and `rotated` are final: the credential can never be used again.
 * `orphaned` is final too: the user it acts for no longer exists (the
 * account was deleted). `uncommitted` is a staged credential whose issuing
 * claim has not (or never) committed; it may still commit, so it is neither
 * indexed nor retired.
 */
export type AuthFnStoredCredentialStatus =
  | 'live'
  | 'expired'
  | 'revoked'
  | 'rotated'
  | 'orphaned'
  | 'uncommitted'
  | 'unowned';

export interface AuthFnStoredCredentialState extends AuthFnStoredCredential {
  /** For the backfill report, such as `api_key`, `oauth_access_token` or `oauth_refresh_token`. */
  kind: string;
  status: AuthFnStoredCredentialStatus;
}

/** Pages through the bearer credentials a plugin stores, for `backfillAuthFnCredentialPlacements`. */
export interface AuthFnCredentialPlacementSource {
  scan(options: { now: Date; pageSize: number; includeExpiredRotations?: boolean }): AsyncIterable<AuthFnStoredCredentialState>;
  /**
   * Deletes the stored row of an `orphaned` credential once its hash no
   * longer routes in the cell's configured index (retired there, or
   * expired), for rows an account deletion had to keep until then. Not
   * called for an unexpired credential by a backfill into any index but the
   * cell's configured one (also before the cell opts in): the cell's index
   * may still route it. Resolves whether a row was deleted.
   */
  removeOrphaned?(credential: AuthFnStoredCredentialState): Promise<boolean>;
  /**
   * Records that a revoked or rotated credential's hash is retired in the
   * index named `indexId` (this run retired it, or found it retired), so a
   * later revocation through the cell's configured placement need not wait
   * on it again while that placement's `indexId` is the same. Called only
   * when the backfill's target is the cell's configured index, with its
   * configured `indexId`; never before the cell opts in, without an
   * `indexId`, or for a backfill into another index. Best effort: awaited at most
   * `AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS`, and a failure is ignored.
   */
  recordRetired?(credential: AuthFnStoredCredentialState, indexId: string): Promise<void>;
}

export interface AuthFnCredentialPlacementBackfillResult {
  /** Live credentials newly indexed. */
  indexed: number;
  /** Live credentials already indexed to the same identity. */
  unchanged: number;
  /**
   * Revoked or rotated credentials whose hash this run retired, fencing it
   * with a retired record when nothing was indexed; already retired ones are
   * counted under `skipped`.
   */
  retired: number;
  /** Credentials whose hash is indexed or retired differently; they were left as they are. */
  conflicts: number;
  /** Rows of orphaned credentials deleted once their hash no longer routes (also counted above). */
  removed: number;
  /** Credentials neither indexed nor retired, by status and kind. */
  skipped: Record<string, number>;
}

/** Why an OAuth provider cell's credential placement is refused without an `indexId`. */
export const AUTHFN_OAUTH_PLACEMENT_INDEX_ID_REQUIRED =
  'AuthFn credential placement requires indexId when the OAuth provider is installed';

/** Placements `resolveAuthFnCredentialPlacement` read from a cell's own configuration. */
const configuredPlacements = new WeakSet<AuthFnResolvedCredentialPlacement>();

/**
 * The index identity that retirement records on stored rows are written with
 * and trusted for through `placement`: the configured `indexId` of a
 * placement a cell's configuration resolves to (`resolveAuthFnCredentialPlacement`,
 * which requires one when the OAuth provider is installed), or null for one
 * built by hand or configured without an `indexId`, through which records are
 * neither written nor trusted.
 */
export function authFnRetirementRecordIndexId(placement: AuthFnResolvedCredentialPlacement): string | null {
  return configuredPlacements.has(placement) && placement.indexId ? placement.indexId : null;
}

/**
 * The cell's credential placement settings, or null when the cell has not
 * opted in (`credentialPlacement` on the multi-region runtime config).
 * `identityKeyForUserId` defaults to the gateway routing one.
 */
export function resolveAuthFnCredentialPlacement(
  config: Pick<AuthFnRuntimeConfig, 'plugins' | 'environment'>
): AuthFnResolvedCredentialPlacement | null {
  const multiRegion = getMultiRegionPluginConfig(config);
  const placement: AuthFnCredentialPlacementConfig | undefined = multiRegion?.credentialPlacement;
  if (!placement) return null;
  const index = placement.index;
  if (
    !index
    || typeof index.resolve !== 'function'
    || typeof index.put !== 'function'
    || typeof index.retire !== 'function'
  ) {
    throw new AuthFnConfigError('AuthFn credential placement requires an index with resolve, put and retire');
  }
  const identityKeyForUserId = placement.identityKeyForUserId
    ?? (multiRegion?.routing?.mode === 'gateway' ? multiRegion.routing.identityKeyForUserId : undefined);
  if (typeof identityKeyForUserId !== 'function') {
    throw new AuthFnConfigError(
      'AuthFn credential placement requires identityKeyForUserId (or gateway routing identityKeyForUserId)'
    );
  }
  const indexId = placement.indexId;
  // The marker column stores the ID as text of at most 255 characters (code
  // points): PostgreSQL rejects U+0000 and lone surrogates have no UTF-8 form,
  // so a write recording a retirement would fail.
  if (
    indexId !== undefined
    && (typeof indexId !== 'string' || indexId.length === 0 || [...indexId].length > 255
      || indexId.includes('\0') || LONE_SURROGATE.test(indexId))
  ) {
    throw new AuthFnConfigError(
      'AuthFn credential placement indexId must be a well-formed string of 1 to 255 characters without U+0000'
    );
  }
  // Grant revocations converge only by recording the rotations they retired, which needs the index's identity.
  if (indexId === undefined && hasPlugin(config, 'oauthProvider')) {
    throw new AuthFnConfigError(AUTHFN_OAUTH_PLACEMENT_INDEX_ID_REQUIRED);
  }
  const resolved: AuthFnResolvedCredentialPlacement = { index, identityKeyForUserId, indexId };
  configuredPlacements.add(resolved);
  return resolved;
}

/**
 * Indexes a credential being issued, before it is returned to its caller.
 * Fails closed: any index or identity-key failure, or no answer within
 * `AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS`, throws a retryable
 * `AuthFnPlacementDirectoryUnavailableError`, so the issuer returns no
 * credential. An unowned credential is not indexed (it has no identity to route to).
 */
export async function indexAuthFnCredentialPlacement(
  placement: AuthFnResolvedCredentialPlacement,
  credential: AuthFnStoredCredential
): Promise<void> {
  await indexAuthFnCredentialPlacements(placement, [credential]);
}

/**
 * Indexes an issuance's credentials concurrently, each with its own deadline.
 * If any fails, retire every attempted write once it settles. A rejected put
 * may have reached the index. On success, the caller can use the returned
 * cleanup if a later issuance step fails, even if the owner no longer exists.
 */
export async function indexAuthFnCredentialPlacements(
  placement: AuthFnResolvedCredentialPlacement,
  credentials: AuthFnStoredCredential[]
): Promise<() => Promise<void>> {
  const writes = credentials.flatMap(({ userId, credentialHash, expiresAt }) => {
    if (userId === null) return [];
    let identityKey: string | undefined;
    const write = (async () => {
      identityKey = await placement.identityKeyForUserId(userId);
      await placement.index.put({ credentialHash, identityKey, expiresAt: placementExpiry(expiresAt) });
    })();
    const retire = async () => {
      await write.catch(() => undefined);
      if (identityKey !== undefined) await placement.index.retire({ credentialHash, identityKey });
    };
    return [{ write, retire }];
  });
  const retire = async () => {
    await Promise.all(writes.map((entry) => entry.retire()));
  };
  try {
    await Promise.all(writes.map(({ write }) => awaitAuthFnPlacementDeadline(write)));
  } catch (error) {
    void retire().catch(() => undefined);
    throw error;
  }
  return retire;
}

/**
 * Longest a fencing entry written by `retireAuthFnCredentialPlacement` can
 * route before it is retired: should the retire fail, the entry stops routing
 * on its own within this time.
 */
export const AUTHFN_RETIRED_CREDENTIAL_FENCE_TTL_MS = 60_000;

/**
 * Permanently stops a revoked, rotated or removed credential from routing.
 * When no entry is indexed yet (a credential issued before the cell opted
 * in, or staged and never indexed), a short-lived entry is written first and
 * then retired, so the retired record fences the hash: a backfill or a
 * delayed issuance write that lands later is refused instead of making the
 * credential routable again. If the retire then fails, that entry expires
 * within `AUTHFN_RETIRED_CREDENTIAL_FENCE_TTL_MS`. Any failure throws a
 * retryable `AuthFnPlacementDirectoryUnavailableError`; repeating the call
 * is safe. An entry indexed to another identity is left as it is: it never
 * routes to this cell's credential.
 */
export async function retireAuthFnCredentialPlacement(
  placement: AuthFnResolvedCredentialPlacement,
  credential: AuthFnStoredCredential,
  /** The operation's time, or a clock; the fence's expiry is set from the time of its write. */
  now: Date | (() => Date)
): Promise<void> {
  if (credential.userId === null) return;
  const clock = typeof now === 'function' ? now : clockFrom(now);
  try {
    const identityKey = await placement.identityKeyForUserId(credential.userId);
    await fenceAndRetire(placement.index, credential, identityKey, clock);
  } catch {
    throw new AuthFnPlacementDirectoryUnavailableError('Credential placement index is unavailable');
  }
}

/**
 * Longest an explicit revocation (an API key, an OAuth token, a grant or a
 * disconnected app) waits for the placement index once it has revoked
 * locally. Past it, the revocation, already committed, reports the retryable
 * `AuthFnPlacementDirectoryUnavailableError` while its retirements carry on
 * in the background; repeating it retires what is left.
 */
export const AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS = 3_000;

/**
 * Longest one placement read or retirement is awaited before the next is
 * attempted, so a stalled one cannot starve the rest. A stalled retirement
 * carries on in the background; repeating it is safe.
 */
export const AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS = 1_000;

/** A deadline `ms` from now, on the monotonic clock. */
function retirementDeadline(ms = AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS): number {
  return performance.now() + ms;
}

/** Awaits `work` at most `ms`; null when it failed or did not settle in time (it is left to finish). */
async function settleWithin<T>(work: Promise<T>, ms: number): Promise<{ value: T } | null> {
  const settled = work.then((value) => ({ value }), () => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, ms));
  });
  try {
    return await Promise.race([settled, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Awaits placement work (an inventory read, then retirements) until
 * `deadline` (default `AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS` from now).
 * A failure or timeout throws the retryable `AuthFnPlacementDirectoryUnavailableError`;
 * work still running carries on in the background.
 */
export async function awaitAuthFnPlacementDeadline<T>(work: Promise<T>, deadline = retirementDeadline()): Promise<T> {
  const outcome = await settleWithin(work, deadline - performance.now());
  if (!outcome) throw new AuthFnPlacementDirectoryUnavailableError('Credential placement index is unavailable');
  return outcome.value;
}

/**
 * Starts the credentials' retirements (`retireAuthFnCredentialPlacement`) one
 * at a time, moving on to the next once the previous has settled or
 * `AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS` has passed, so a stalled one cannot
 * starve the rest and a stalled index gets at most one new call per attempt
 * time. `onRetired` is called for each confirmed retirement, whenever it
 * confirms. Resolves whether every one was confirmed, once all have settled;
 * never rejects (a retirement that never settles keeps it pending).
 */
export async function retireAuthFnCredentialPlacementsInTurn(
  placement: AuthFnResolvedCredentialPlacement,
  credentials: AuthFnStoredCredential[],
  now: Date | (() => Date),
  onRetired?: (credential: AuthFnStoredCredential) => void
): Promise<boolean> {
  const clock = typeof now === 'function' ? now : clockFrom(now);
  const attempts: Array<Promise<boolean>> = [];
  for (const credential of credentials) {
    const attempt = retireAuthFnCredentialPlacement(placement, credential, clock)
      .then(() => { onRetired?.(credential); return true; }, () => false);
    attempts.push(attempt);
    await settleWithin(attempt, AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS); // NOSONAR S9382: one entry at a time bounds index load
  }
  return (await Promise.all(attempts)).every(Boolean);
}

/**
 * Retires the entries of credentials an explicit revocation has already
 * revoked locally (`retireAuthFnCredentialPlacementsInTurn`). Throws the
 * retryable `AuthFnPlacementDirectoryUnavailableError` unless every one is
 * confirmed before `deadline`; past it, the rest carry on in the background.
 */
export async function retireAuthFnCredentialPlacements(
  placement: AuthFnResolvedCredentialPlacement,
  credentials: AuthFnStoredCredential[],
  now: Date | (() => Date),
  deadline = retirementDeadline()
): Promise<void> {
  if (!(await awaitAuthFnPlacementDeadline(retireAuthFnCredentialPlacementsInTurn(placement, credentials, now), deadline))) {
    throw new AuthFnPlacementDirectoryUnavailableError('Credential placement index is unavailable');
  }
}

/**
 * A clock that starts at `start` (an operation's time) and advances with
 * the host's clock, so work that runs later, such as a retirement the index
 * delays, reads the time it actually runs at.
 */
function clockFrom(start: Date): () => Date {
  const startedAt = Date.now();
  return () => new Date(start.getTime() + Math.max(0, Date.now() - startedAt));
}

/**
 * Leaves a retired record for the hash (see `retireAuthFnCredentialPlacement`).
 * Resolves `retired` when this call retired it, `unchanged` when it was
 * already retired, `absent` when the credential has expired and nothing was
 * indexed (an expired entry never routes), and `foreign` when the hash is
 * indexed to another identity. Throws when an unexpired credential is still
 * not fenced (its fencing write was refused as already expired by the
 * index's clock): the retirement is unconfirmed and must be repeated.
 */
async function fenceAndRetire(
  index: AuthFnCredentialPlacementIndex,
  credential: AuthFnStoredCredential,
  identityKey: string,
  clock: () => Date,
  locateOnly = false
): Promise<'retired' | 'unchanged' | 'absent' | 'foreign'> {
  const { credentialHash } = credential;
  // Read at the write, not when the operation started: a fence written late still lasts its full TTL.
  const fenceExpiry = Math.min(
    credential.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY,
    clock().getTime() + AUTHFN_RETIRED_CREDENTIAL_FENCE_TTL_MS
  );
  try {
    const written = await index.put({ credentialHash, identityKey, expiresAt: new Date(fenceExpiry), ...(locateOnly && { locateOnly }) });
    if (locateOnly && written.entry.retiredAt !== undefined) {
      return written.status === 'inserted' ? 'retired' : 'unchanged';
    }
  } catch (error) {
    // Already indexed (with its own expiry, retired, or to another identity)
    // or already expired: the retire below settles each of them.
    if (!(error instanceof AuthFnConflictError) && !(error instanceof AuthFnValidationError)) throw error;
  }
  let status: 'retired' | 'unchanged' | 'absent';
  try {
    status = (await index.retire({ credentialHash, identityKey })).status;
  } catch (error) {
    if (!(error instanceof AuthFnConflictError)) throw error;
    // Indexed to another identity: nothing routes this credential here.
    if ((await index.resolve(credentialHash))?.identityKey === identityKey) throw error;
    return 'foreign';
  }
  if (status === 'absent' && (locateOnly || !hasExpired(credential, clock))) {
    throw new AuthFnPlacementDirectoryUnavailableError('Credential placement retirement was not confirmed');
  }
  return status;
}

/**
 * Longest an account claim or deletion waits for the placement index after it
 * has removed a user's credentials locally.
 */
export const AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS = 1_000;

/** A user's API keys an account claim or deletion has removed or revoked locally. */
export interface AuthFnUserApiKeyRemoval {
  /** Rows deleted outright, on a cell that has not opted in. */
  deleted: number;
  /** Revoked rows this pass read; each is deleted by ID once its entry is retired. */
  pending: Array<{ id: string; credential: AuthFnStoredCredential }>;
  /**
   * Set when the revoked rows could not be read: the keys this pass revoked
   * (as far as storage reported them) are kept for a backfill or a later pass.
   */
  unread?: { revoked: number };
}

/**
 * The local half of removing a user's API keys for an account claim or
 * deletion; it never touches the placement index. Without opt-in the rows
 * are deleted as before. On an opted-in cell every key is revoked and the
 * revoked rows are read, so the cell refuses each of them before anything
 * waits on the index; `retireAuthFnUserCredentials` then retires their
 * entries and deletes the rows by ID.
 */
export async function revokeAuthFnUserApiKeys(
  config: AuthFnRuntimeConfig,
  userId: string,
  now: Date
): Promise<AuthFnUserApiKeyRemoval> {
  if (!resolveAuthFnCredentialPlacement(config)) {
    const removed = await config.database.deleteMany({
      model: 'api_keys',
      where: [{ field: 'userId', operator: 'eq', value: userId }],
      namespace: namespace(config)
    });
    // Some adapters report a count they could not read as NaN.
    return { deleted: Number.isFinite(removed) && removed > 0 ? removed : 0, pending: [] };
  }
  const revoked = await revokeApiKeyRows(config, userId, now);
  let keys: Array<{
    id: string;
    secretHash: string;
    userId?: string | null;
    expiresAt?: Date | null;
    revokedAt?: Date | null;
  }>;
  try {
    keys = await config.database.findMany({
      model: 'api_keys',
      where: [{ field: 'userId', operator: 'eq', value: userId }],
      namespace: namespace(config)
    });
  } catch {
    // Placement-only: the keys are already revoked, so the cell refuses them,
    // and their rows stay for a backfill or the next pass to retire.
    return { deleted: 0, pending: [], unread: { revoked: Number.isFinite(revoked) && revoked > 0 ? revoked : 0 } };
  }
  // A key stored between the revoke and the read is revoked here, so every key this pass acts on is refused by the cell.
  for (const key of keys) {
    if (!key.revokedAt) await revokeApiKeyRows(config, userId, now, key.id); // NOSONAR S9382: rare; one row at a time
  }
  return {
    deleted: 0,
    pending: keys.map((key) => {
      const credential = storedApiKey(key);
      return { id: key.id, credential };
    })
  };
}

/** The hashes of a user's OAuth tokens an account claim or deletion read for retiring their entries. */
export interface AuthFnUserOAuthTokenInventory {
  credentials: AuthFnStoredCredential[];
  /** True when a grant or token read failed or timed out; missed tokens are left for a backfill. */
  incomplete: boolean;
}

/**
 * Reads the hashes of a user's OAuth tokens, for retiring their entries
 * (`retireAuthFnUserCredentials`) once an account claim has revoked their
 * grants or an account deletion has removed the user. Empty when the cell
 * has not opted in or has no OAuth provider. Placement-only, so it never
 * throws. The reads share one placement deadline. A failed or timed-out read
 * marks the inventory incomplete, and a backfill retires what it missed.
 */
export async function readAuthFnUserOAuthTokenCredentials(
  config: AuthFnRuntimeConfig,
  userId: string
): Promise<AuthFnUserOAuthTokenInventory> {
  const inventory: AuthFnUserOAuthTokenInventory = { credentials: [], incomplete: false };
  if (!resolveAuthFnCredentialPlacement(config) || !hasPlugin(config, 'oauthProvider')) return inventory;
  const deadline = retirementDeadline();
  const grants = await settleWithin(Promise.resolve().then(() => config.database.findMany<{ id: string }>({
    model: 'oauth_provider_grants',
    where: [{ field: 'userId', operator: 'eq', value: userId }],
    namespace: namespace(config)
  })), deadline - performance.now());
  if (!grants || !Array.isArray(grants.value)) return { credentials: [], incomplete: true };
  for (const grant of grants.value) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      inventory.incomplete = true;
      break;
    }
    const tokens = await settleWithin( // NOSONAR S9382: one grant at a time
      Promise.resolve().then(() => config.database.findMany<{ tokenHash: string; userId: string; expiresAt: Date }>({
        model: 'oauth_provider_tokens',
        where: [{ field: 'grantId', operator: 'eq', value: grant.id }],
        namespace: namespace(config)
      })), remaining
    );
    if (!tokens) {
      inventory.incomplete = true;
      continue;
    }
    try {
      for (const token of tokens.value) {
        if (typeof token?.tokenHash !== 'string' || typeof token.userId !== 'string' ||
            !(token.expiresAt instanceof Date) || !Number.isFinite(token.expiresAt.getTime())) {
          inventory.incomplete = true;
          continue;
        }
        inventory.credentials.push({ credentialHash: token.tokenHash, userId: token.userId, expiresAt: token.expiresAt });
      }
    } catch {
      inventory.incomplete = true;
    }
  }
  return inventory;
}

/**
 * Starts resolving a user's identity key for an account deletion, before it
 * deletes the user: a host's `identityKeyForUserId` may load the user, so the
 * deletion carries the key to `retireAuthFnUserCredentials`. The deletion
 * awaits the result before it deletes the user row, at most
 * `AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS` from then, and never fails on it:
 * the result is undefined when the cell has not opted in, or the resolver
 * fails or is still running.
 */
export function startAuthFnUserIdentityKeyResolution(
  config: AuthFnRuntimeConfig,
  userId: string
): { settle(): Promise<string | undefined> } {
  const resolving = Promise.resolve()
    .then(() => resolveAuthFnCredentialPlacement(config)?.identityKeyForUserId(userId))
    .then((identityKey) => (typeof identityKey === 'string' ? identityKey : undefined), () => undefined);
  return {
    async settle() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS);
      });
      try {
        return await Promise.race([resolving, waited]);
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

export interface AuthFnUserCredentialRetirement {
  /** API key rows deleted: outright without opt-in, otherwise once their entries were retired. */
  apiKeysDeleted: number;
  /** Revoked API key rows kept because their retirement was not confirmed in time. */
  apiKeysKept: number;
  /** Unexpired OAuth tokens whose retirement was not confirmed in time. */
  oauthTokensUnretired: number;
  /**
   * Inventories (API keys, OAuth tokens) that could not be read in full; what
   * they missed is not in the counts above and is left for a backfill.
   */
  inventoriesUnread: number;
}

/**
 * The second half of an account claim or deletion, run once every local
 * revocation and deletion has committed: one retirement of the API keys' and
 * OAuth tokens' entries, waiting at most `AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS`
 * and never failing on the index, then deletion by ID of the key rows whose
 * entries were retired. A key stored while this ran is revoked at the end, so
 * the cell refuses it; its row stays for the next pass or a backfill. What
 * the wait left behind is retired by a backfill (which also deletes a deleted
 * account's kept rows). An inventory the pass could not read is left to a
 * backfill and reported in `inventoriesUnread`. Storage errors still throw.
 */
export async function retireAuthFnUserCredentials(
  config: AuthFnRuntimeConfig,
  userId: string,
  removed: {
    apiKeys?: AuthFnUserApiKeyRemoval;
    oauthTokens: AuthFnUserOAuthTokenInventory;
    /** The user's identity key, resolved before an account deletion removed the user. */
    identityKey?: string;
    /** Shares retirement slots with the other passes of this account operation. */
    operationState?: Map<symbol, unknown>;
  },
  now: Date
): Promise<AuthFnUserCredentialRetirement> {
  const configured = resolveAuthFnCredentialPlacement(config);
  const pending = removed.apiKeys?.pending ?? [];
  let apiKeysDeleted = removed.apiKeys?.deleted ?? 0;
  const oauthTokens = removed.oauthTokens.credentials;
  const inventoriesUnread = (removed.apiKeys?.unread ? 1 : 0) + (removed.oauthTokens.incomplete ? 1 : 0);
  if (!configured) return { apiKeysDeleted, apiKeysKept: 0, oauthTokensUnretired: 0, inventoriesUnread };
  const { identityKey } = removed;
  const placement: AuthFnResolvedCredentialPlacement = identityKey === undefined
    ? configured
    : {
      index: configured.index,
      identityKeyForUserId: (id) => (id === userId ? identityKey : configured.identityKeyForUserId(id))
    };
  const settled = await retireWithinWait(
    placement,
    [...pending.map((key) => key.credential), ...oauthTokens],
    now,
    accountRemovalRetirements(removed.operationState)
  );
  // A key stored after the pass read the keys was neither revoked nor retired
  // by it; revoked before the deletes below, so a failing delete cannot skip it.
  if (removed.apiKeys) await revokeApiKeyRows(config, userId, now);
  // Rows revoked by a pass that could not read them stay for a backfill.
  let apiKeysKept = removed.apiKeys?.unread?.revoked ?? 0;
  for (const key of pending) {
    if (!settled.has(key.credential.credentialHash)) {
      apiKeysKept += 1;
      continue;
    }
    const count = await config.database.deleteMany({ // NOSONAR S9382: one row at a time
      model: 'api_keys',
      where: [{ field: 'userId', operator: 'eq', value: userId }, { field: 'id', operator: 'eq', value: key.id }],
      namespace: namespace(config)
    });
    apiKeysDeleted += Number.isFinite(count) && count > 0 ? count : 0;
  }
  const oauthTokensUnretired = oauthTokens.filter((token) => !settled.has(token.credentialHash)).length;
  return { apiKeysDeleted, apiKeysKept, oauthTokensUnretired, inventoriesUnread };
}

function revokeApiKeyRows(config: AuthFnRuntimeConfig, userId: string, now: Date, id?: string): Promise<number> {
  return config.database.updateMany({
    model: 'api_keys',
    where: [
      { field: 'userId', operator: 'eq', value: userId },
      ...(id === undefined ? [] : [{ field: 'id', operator: 'eq' as const, value: id }]),
      { field: 'revokedAt', operator: 'eq', value: null }
    ],
    data: { revokedAt: now, updatedAt: now },
    namespace: namespace(config)
  });
}

const ACCOUNT_REMOVAL_RETIREMENT_LIMIT = 4;
const ACCOUNT_REMOVAL_RETIREMENTS = Symbol.for('authfn.accountDeletion.retirements');

interface AccountRemovalRetirements {
  inFlight: Map<string, Promise<void>>;
  confirmed: Set<string>;
}

function accountRemovalRetirements(operationState?: Map<symbol, unknown>): AccountRemovalRetirements {
  const existing = operationState?.get(ACCOUNT_REMOVAL_RETIREMENTS) as AccountRemovalRetirements | undefined;
  if (existing) return existing;
  const retirements: AccountRemovalRetirements = { inFlight: new Map(), confirmed: new Set() };
  operationState?.set(ACCOUNT_REMOVAL_RETIREMENTS, retirements);
  return retirements;
}

/** Retires up to four entries at a time, continuing after the caller's wait ends. */
async function retireWithinWait(
  placement: AuthFnResolvedCredentialPlacement,
  credentials: AuthFnStoredCredential[],
  now: Date,
  { inFlight, confirmed }: AccountRemovalRetirements,
  identityKeys?: ReadonlyMap<string, string>
): Promise<Set<string>> {
  const settled = new Set<string>();
  const live: AuthFnStoredCredential[] = [];
  for (const credential of credentials) {
    if (credential.userId === null || hasExpired(credential, () => now)) {
      settled.add(credential.credentialHash);
    } else {
      live.push(credential);
    }
  }
  if (live.length === 0) return settled;
  const clock = clockFrom(now);
  const retire = async (batch: AuthFnStoredCredential[], keyForHash: (hash: string) => string | undefined) => {
    const attempts: Promise<void>[] = [];
    for (const credential of batch) {
      const hash = credential.credentialHash;
      while (inFlight.size >= ACCOUNT_REMOVAL_RETIREMENT_LIMIT && !inFlight.has(hash) && !confirmed.has(hash)) {
        await Promise.race(inFlight.values()); // NOSONAR S9382: wait for a slot shared with the other phase
      }
      if (confirmed.has(hash)) continue;
      let attempt = inFlight.get(hash);
      if (!attempt) {
        const key = keyForHash(hash);
        if (key === undefined) continue;
        attempt = fenceAndRetire(placement.index, credential, key, clock)
          .then(() => { confirmed.add(hash); }, () => undefined)
          .finally(() => { inFlight.delete(hash); });
        inFlight.set(hash, attempt);
      }
      attempts.push(attempt);
    }
    await Promise.all(attempts);
  };
  const retireWithResolvedKeys = async () => {
    if (identityKeys) return retire(live, (hash) => identityKeys.get(hash));

    const batches = new Map<string, AuthFnStoredCredential[]>();
    const running: Promise<void>[] = [];
    for (const credential of live) {
      const { credentialHash, userId } = credential;
      if (userId === null || confirmed.has(credentialHash)) continue;
      const attempt = inFlight.get(credentialHash);
      if (attempt) {
        running.push(attempt);
        continue;
      }
      const batch = batches.get(userId);
      if (batch) batch.push(credential);
      else batches.set(userId, [credential]);
    }
    // Resolving a user may hang. A batch joins the shared index queue only
    // once it has an identity, so a later pass can use keys from index entries.
    for (const [userId, batch] of batches) {
      running.push(Promise.resolve().then(() => placement.identityKeyForUserId(userId)).then(
        (key) => retire(batch, () => key),
        () => undefined
      ));
    }
    await Promise.all(running);
  };
  await settleWithin(retireWithResolvedKeys(), AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS);
  // Snapshot the confirmations for this caller while the queue continues draining.
  for (const { credentialHash } of live) {
    if (confirmed.has(credentialHash)) settled.add(credentialHash);
  }
  return settled;
}

/**
 * Where an account deletion leaves the user's identity key, resolved before
 * it deleted the user, in its hooks' `operationState`, for a plugin's
 * erasure to pass to `retireAuthFnDeletedUserCredentials`.
 */
export const AUTHFN_DELETED_USER_IDENTITY_KEY = Symbol.for('authfn.accountDeletion.identityKey');

/** Marks a token inventory timeout in the OAuth erasure hook's operation state. */
export const AUTHFN_OAUTH_TOKEN_INVENTORY_TIMED_OUT = Symbol.for('authfn.accountDeletion.oauthTokenInventoryTimedOut');

/** Readers that schedule entry lookups when the user's identity cannot be resolved. */
const DELETED_USER_ENTRY_READERS = 4;
/** Longest one of those reads is awaited before its reader moves on. */
const DELETED_USER_ENTRY_READ_MS = 250;

/**
 * Retires the stored credentials of a user an account deletion has removed,
 * for a plugin erasing the user's rows: waits at most
 * `AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS` for the retirements and never
 * fails on the index. Each credential is keyed by `identityKey` (the key the
 * deletion resolved before it removed the user), else the cell's resolver,
 * else, once the deleted user cannot be keyed (a resolver that loads the
 * user), the identity its routable entry names; one no entry routes needs
 * nothing, as for a backfill. Entry reads run a few at a time and what was
 * read within the wait counts, so a stalled read holds back only its own credential.
 * Resolves the hashes that no longer route (retired, expired or unrouted):
 * the plugin deletes their rows and keeps the rest for a repeat or a
 * backfill, which retires a deleted owner's credentials.
 */
export async function retireAuthFnDeletedUserCredentials(
  placement: AuthFnResolvedCredentialPlacement,
  userId: string,
  credentials: AuthFnStoredCredential[],
  now: Date,
  identityKey?: string,
  operationState?: Map<symbol, unknown>
): Promise<Set<string>> {
  const retirements = accountRemovalRetirements(operationState);
  const keyed = (key: string): AuthFnResolvedCredentialPlacement =>
    ({ index: placement.index, identityKeyForUserId: () => key });
  if (identityKey !== undefined) return retireWithinWait(keyed(identityKey), credentials, now, retirements);
  const resolved = await settleWithin(
    Promise.resolve().then(() => placement.identityKeyForUserId(userId)),
    AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS
  );
  if (resolved) return retireWithinWait(keyed(resolved.value), credentials, now, retirements);
  const settled = new Set<string>();
  const identityKeys = new Map<string, string>();
  const routed: AuthFnStoredCredential[] = [];
  const unexpired = credentials.filter((credential) => {
    if (!retirements.confirmed.has(credential.credentialHash) && !hasExpired(credential, () => now)) return true;
    settled.add(credential.credentialHash);
    return false;
  });
  // Readers move on after 250 ms, even while the earlier read is pending.
  // Any result that arrives within the full wait counts. A random start lets
  // a repeat reach rows a stall held back.
  const start = Math.floor(Math.random() * unexpired.length);
  let next = 0;
  let open = true;
  const reads: Promise<void>[] = [];
  const reader = async () => {
    while (open && next < unexpired.length) {
      const credential = unexpired[(start + next++) % unexpired.length];
      const { credentialHash } = credential;
      const read = Promise.resolve().then(() => placement.index.resolve(credentialHash)).then((entry) => {
        if (!open) return;
        if (entry === null) settled.add(credentialHash);
        else {
          identityKeys.set(credentialHash, entry.identityKey);
          routed.push(credential);
        }
      }, () => undefined);
      reads.push(read);
      await settleWithin(read, DELETED_USER_ENTRY_READ_MS); // NOSONAR S9382: stagger reads when one stalls
    }
  };
  await settleWithin(
    Promise.all(Array.from({ length: Math.min(DELETED_USER_ENTRY_READERS, unexpired.length) }, reader))
      .then(() => Promise.all(reads)),
    AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS
  );
  open = false;
  for (const hash of await retireWithinWait(placement, routed, now, retirements, identityKeys)) settled.add(hash);
  for (const { credentialHash } of unexpired) {
    if (retirements.confirmed.has(credentialHash)) settled.add(credentialHash);
  }
  return settled;
}

/**
 * The placement an operation on `config` maintains: `explicit` when given
 * (null turns maintenance off), otherwise the cell's configured
 * `credentialPlacement` when `config` is a full AuthFn runtime config, and
 * none for a storage-only config.
 */
export function selectAuthFnCredentialPlacement(
  config: object,
  explicit?: AuthFnResolvedCredentialPlacement | null
): AuthFnResolvedCredentialPlacement | null {
  if (explicit !== undefined) return explicit;
  const { plugins } = config as { plugins?: unknown };
  return Array.isArray(plugins)
    ? resolveAuthFnCredentialPlacement(config as Pick<AuthFnRuntimeConfig, 'plugins' | 'environment'>)
    : null;
}

/**
 * Brings one cell's credential placement index up to date with the bearer
 * credentials it stores: every live API key and committed OAuth token of an
 * installed plugin is indexed to its owner's stable identity key, and the
 * hash of an unexpired revoked or rotated credential is left retired (a
 * retired record is written when nothing was indexed). A credential whose
 * owner was deleted is retired the same way (under the identity its routable
 * entry names when the owner's identity key can no longer be resolved), and
 * its row is then deleted when its source keeps such rows (API keys an
 * account deletion could not retire), and only when the target is the
 * cell's configured index, as for the records `recordRetired` keeps.
 * Expired, unowned and uncommitted credentials are skipped, except that an
 * expired rotation of an OAuth grant still in use is retained for `locate`. Repeating it is safe and
 * reads back the same entries. Run it on every cell before routing an
 * existing host's bearer traffic through the gateway's credential index.
 * The cell still verifies each credential on every request.
 */
export async function backfillAuthFnCredentialPlacements(
  config: AuthFnRuntimeConfig,
  options: {
    /** Defaults to the cell's configured `credentialPlacement`. */
    placement?: AuthFnResolvedCredentialPlacement;
    /** Defaults to every installed plugin's `credentialPlacementSource`. */
    sources?: AuthFnCredentialPlacementSource[];
    /** The clock; read again for each credential, so one that expires mid-scan is skipped. */
    now?: () => Date;
    pageSize?: number;
  } = {}
): Promise<AuthFnCredentialPlacementBackfillResult> {
  const placement = options.placement ?? resolveAuthFnCredentialPlacement(config);
  if (!placement) {
    throw new AuthFnConfigError('AuthFn credential placement backfill requires credentialPlacement');
  }
  // Retirement is recorded, and orphaned rows deleted, only when the target is the index the cell's
  // configuration resolves to, the one its revocations retire from; records name its configured
  // `indexId`, so a cell that later configures another index ignores them. A target that cannot be
  // established as the cell's index (before the cell opts in, or another index) records nothing.
  const cell = options.placement ? cellPlacementOf(config) : placement;
  const recordsRetirement = cell !== null && cell.index === placement.index;
  const recordIndexId = recordsRetirement ? cell.indexId : undefined;
  const pageSize = options.pageSize ?? DEFAULT_BACKFILL_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new AuthFnConfigError('AuthFn credential placement backfill pageSize must be a positive integer');
  }
  const sources = options.sources ?? config.plugins.flatMap((plugin) =>
    plugin.credentialPlacementSource ? [plugin.credentialPlacementSource(config)] : []);
  const clock = options.now ?? (() => new Date());
  const result: AuthFnCredentialPlacementBackfillResult = {
    indexed: 0,
    unchanged: 0,
    retired: 0,
    conflicts: 0,
    removed: 0,
    skipped: {}
  };
  const identityKeys = new Map<string, string>();
  const identityKeyFor = async (userId: string) => {
    let identityKey = identityKeys.get(userId);
    if (identityKey === undefined) {
      identityKey = await placement.identityKeyForUserId(userId);
      identityKeys.set(userId, identityKey);
    }
    return identityKey;
  };
  for (const source of sources) {
    for await (const credential of source.scan({ now: clock(), pageSize, includeExpiredRotations: !!placement.index.locate })) {
      const outcome = await backfillOne(placement, credential, identityKeyFor, clock); // NOSONAR S9382: one credential at a time bounds index load
      if (outcome === 'skipped' || outcome === 'expired' || outcome === 'unresolved') {
        const key = `${outcome === 'skipped' ? credential.status : outcome}:${credential.kind}`;
        result.skipped[key] = (result.skipped[key] ?? 0) + 1;
      } else {
        result[outcome] += 1;
      }
      if (recordIndexId) await recordRetired(source, credential, outcome, recordIndexId); // NOSONAR S9382: one row at a time
      // Its hash no longer routes in the cell's index (an expired one routes nowhere): the row an account deletion kept can go.
      if (
        credential.status === 'orphaned'
        && source.removeOrphaned
        && (outcome === 'expired' || (recordsRetirement && ['retired', 'skipped', 'unresolved'].includes(outcome)))
        && await source.removeOrphaned(credential) // NOSONAR S9382: one row at a time
      ) {
        result.removed += 1;
      }
    }
  }
  return result;
}

/** The cell's configured placement, or null (also when its settings cannot be resolved). */
function cellPlacementOf(config: AuthFnRuntimeConfig): AuthFnResolvedCredentialPlacement | null {
  try {
    return resolveAuthFnCredentialPlacement(config);
  } catch {
    return null;
  }
}

/**
 * Lets the source record a revoked or rotated credential whose hash is
 * retired. Bookkeeping only: waited for at most
 * `AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS`, and a failure, throw or stall
 * neither aborts nor holds back the scan; never rejects.
 */
async function recordRetired(
  source: AuthFnCredentialPlacementSource,
  credential: AuthFnStoredCredentialState,
  outcome: BackfillOutcome,
  indexId: string
): Promise<void> {
  const record = source.recordRetired?.bind(source);
  // For an owned credential of these statuses, `skipped` means the hash was already retired.
  if (!record || credential.userId === null || !['revoked', 'rotated'].includes(credential.status)) return;
  if (!['retired', 'skipped'].includes(outcome)) return;
  await settleWithin(Promise.resolve().then(() => record(credential, indexId)), AUTHFN_PLACEMENT_RETIREMENT_ATTEMPT_MS);
}

/**
 * `unresolved`: an orphaned credential whose deleted owner has no identity
 * key any more and whose hash no routable entry names.
 */
type BackfillOutcome = 'indexed' | 'unchanged' | 'retired' | 'conflicts' | 'skipped' | 'expired' | 'unresolved';

async function backfillOne(
  placement: AuthFnResolvedCredentialPlacement,
  credential: AuthFnStoredCredentialState,
  identityKeyFor: (userId: string) => Promise<string>,
  clock: () => Date
): Promise<BackfillOutcome> {
  if (credential.userId === null || !['live', 'revoked', 'rotated', 'orphaned'].includes(credential.status)) {
    return 'skipped';
  }
  // Classified when its page was read; it may have expired since. Checked
  // before the identity, which a deleted owner may no longer have.
  const locateOnly = credential.status === 'rotated' && typeof placement.index.locate === 'function';
  if (!locateOnly && hasExpired(credential, clock)) return 'expired';
  const { credentialHash } = credential;
  let identityKey: string;
  try {
    identityKey = await identityKeyFor(credential.userId);
  } catch (error) {
    if (credential.status !== 'orphaned') throw error;
    // A deleted owner may have no identity key any more (a host resolver that
    // loads the user): retire under the identity its routable entry names.
    // Nothing routes the hash when there is none, so its row can go too.
    const entry = await placement.index.resolve(credentialHash);
    if (!entry) return 'unresolved';
    identityKey = entry.identityKey;
  }
  if (credential.status !== 'live') {
    // Revoked, rotated or orphaned: leave a retired record even when nothing
    // is indexed, so a stale backfill or delayed write that read the
    // credential as live and lands later is refused instead of making it
    // routable again.
    const outcome = await fenceAndRetire(placement.index, credential, identityKey, clock, locateOnly);
    if (outcome === 'retired') return 'retired';
    if (outcome === 'foreign') return 'conflicts';
    return outcome === 'absent' ? 'expired' : 'skipped';
  }
  try {
    const written = await placement.index.put({
      credentialHash,
      identityKey,
      expiresAt: placementExpiry(credential.expiresAt)
    });
    return written.status === 'inserted' ? 'indexed' : 'unchanged';
  } catch (error) {
    // The index refuses a first write whose expiry elapsed meanwhile (by its own clock).
    if (error instanceof AuthFnValidationError && error.details?.reason === 'expired') {
      return 'expired';
    }
    if (!(error instanceof AuthFnConflictError)) throw error;
    // An entry for the same identity that still routes (for example one whose
    // stored expiry was rounded differently by the database) is up to date.
    const existing = await placement.index.resolve(credentialHash);
    return existing?.identityKey === identityKey ? 'unchanged' : 'conflicts';
  }
}

function hasExpired(credential: AuthFnStoredCredential, clock: () => Date): boolean {
  return credential.expiresAt !== null && credential.expiresAt.getTime() <= clock().getTime();
}

function hasPlugin(config: Pick<AuthFnRuntimeConfig, 'plugins'>, name: string): boolean {
  return config.plugins?.some((plugin) => plugin.name === name) ?? false;
}

function namespace(config: Pick<AuthFnRuntimeConfig, 'namespace'>): string {
  return config.namespace ?? 'authfn';
}

function placementExpiry(expiresAt: Date | null): Date | string {
  return expiresAt ?? AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY;
}
