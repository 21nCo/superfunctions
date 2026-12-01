import type { AuthFnCredentialPlacementConfig } from '../plugin-types.js';
import type { AuthFnRuntimeConfig } from '../types.js';
import type { AuthFnCredentialPlacementIndex } from './credential-placement.js';
import {
  AuthFnConfigError,
  AuthFnConflictError,
  AuthFnPlacementDirectoryUnavailableError,
  AuthFnValidationError
} from './errors.js';
import { getMultiRegionPluginConfig } from './regions.js';

/**
 * Routing expiry indexed for a credential that never expires (a legacy API
 * key without `expiresAt`). Fixed, so repeated backfills write the same entry.
 */
export const AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY = '9999-12-31T23:59:59.999Z';

const DEFAULT_BACKFILL_PAGE_SIZE = 200;

/** An opted-in cell's credential placement settings, with `identityKeyForUserId` resolved. */
export interface AuthFnResolvedCredentialPlacement {
  index: AuthFnCredentialPlacementIndex;
  identityKeyForUserId: (userId: string) => string | Promise<string>;
}

/** A stored bearer credential, described by its hash; never the credential itself. */
export interface AuthFnStoredCredential {
  credentialHash: string;
  /** The user the credential acts for; null for an unowned credential, which is never indexed. */
  userId: string | null;
  /** Null for a credential that never expires. */
  expiresAt: Date | null;
}

/**
 * A stored credential's state under its issuing plugin's own validity rules.
 * `revoked` and `rotated` are final: the credential can never be used again.
 * `uncommitted` is a staged credential whose issuing claim has not (or never)
 * committed; it may still commit, so it is neither indexed nor retired.
 */
export type AuthFnStoredCredentialStatus = 'live' | 'expired' | 'revoked' | 'rotated' | 'uncommitted' | 'unowned';

export interface AuthFnStoredCredentialState extends AuthFnStoredCredential {
  /** For the backfill report, such as `api_key`, `oauth_access_token` or `oauth_refresh_token`. */
  kind: string;
  status: AuthFnStoredCredentialStatus;
}

/** Pages through the bearer credentials a plugin stores, for `backfillAuthFnCredentialPlacements`. */
export interface AuthFnCredentialPlacementSource {
  scan(options: { now: Date; pageSize: number }): AsyncIterable<AuthFnStoredCredentialState>;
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
  /** Credentials neither indexed nor retired, by status and kind. */
  skipped: Record<string, number>;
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
  return { index, identityKeyForUserId };
}

/**
 * Indexes a credential being issued, before it is returned to its caller.
 * Fails closed: any index or identity-key failure throws a retryable
 * `AuthFnPlacementDirectoryUnavailableError`, so the issuer returns no
 * credential. An unowned credential is not indexed (it has no identity to route to).
 */
export async function indexAuthFnCredentialPlacement(
  placement: AuthFnResolvedCredentialPlacement,
  credential: AuthFnStoredCredential
): Promise<void> {
  if (credential.userId === null) return;
  try {
    const identityKey = await placement.identityKeyForUserId(credential.userId);
    await placement.index.put({
      credentialHash: credential.credentialHash,
      identityKey,
      expiresAt: placementExpiry(credential.expiresAt)
    });
  } catch {
    throw new AuthFnPlacementDirectoryUnavailableError('Credential placement index is unavailable');
  }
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
  now: Date
): Promise<void> {
  if (credential.userId === null) return;
  try {
    const identityKey = await placement.identityKeyForUserId(credential.userId);
    await fenceAndRetire(placement.index, credential, identityKey, now);
  } catch {
    throw new AuthFnPlacementDirectoryUnavailableError('Credential placement index is unavailable');
  }
}

/**
 * Leaves a retired record for the hash (see `retireAuthFnCredentialPlacement`).
 * Resolves `retired` when this call retired it, `unchanged` when it was
 * already retired, `absent` when the credential expired before any record
 * could be written (an expired entry never routes), and `foreign` when the
 * hash is indexed to another identity.
 */
async function fenceAndRetire(
  index: AuthFnCredentialPlacementIndex,
  credential: AuthFnStoredCredential,
  identityKey: string,
  now: Date
): Promise<'retired' | 'unchanged' | 'absent' | 'foreign'> {
  const { credentialHash } = credential;
  const fenceExpiry = Math.min(
    credential.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY,
    now.getTime() + AUTHFN_RETIRED_CREDENTIAL_FENCE_TTL_MS
  );
  try {
    await index.put({ credentialHash, identityKey, expiresAt: new Date(fenceExpiry) });
  } catch (error) {
    // Already indexed (with its own expiry, retired, or to another identity)
    // or already expired: the retire below settles each of them.
    if (!(error instanceof AuthFnConflictError) && !(error instanceof AuthFnValidationError)) throw error;
  }
  try {
    return (await index.retire({ credentialHash, identityKey })).status;
  } catch (error) {
    if (!(error instanceof AuthFnConflictError)) throw error;
    // Indexed to another identity: nothing routes this credential here.
    if ((await index.resolve(credentialHash))?.identityKey === identityKey) throw error;
    return 'foreign';
  }
}

/**
 * Longest an account claim or deletion waits for the placement index after it
 * has removed a user's credentials locally.
 */
export const AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS = 1_000;

/**
 * Removes a user's API keys for an account claim or deletion. The cell's own
 * state comes first and never waits on the placement index. Without opt-in
 * the rows are deleted as before. On an opted-in cell every key is revoked,
 * the unexpired keys' entries are retired (waiting at most
 * `AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS`), and the rows are deleted only
 * once that succeeded. Otherwise the revoked rows stay: the cell refuses them,
 * and a later removal pass, account deletion or backfill can still read their
 * hashes and retire their entries.
 */
export async function removeAuthFnUserApiKeys(
  config: AuthFnRuntimeConfig,
  userId: string,
  now: Date
): Promise<{ deleted: number; kept: number }> {
  const placement = resolveAuthFnCredentialPlacement(config);
  const byUser = [{ field: 'userId', operator: 'eq' as const, value: userId }];
  const deleteKeys = async () => {
    const removed = await config.database.deleteMany({ model: 'api_keys', where: byUser, namespace: namespace(config) });
    // Some adapters report a count they could not read as NaN.
    return Number.isFinite(removed) && removed > 0 ? removed : 0;
  };
  if (!placement) return { deleted: await deleteKeys(), kept: 0 };
  await config.database.updateMany({
    model: 'api_keys',
    where: [...byUser, { field: 'revokedAt', operator: 'eq', value: null }],
    data: { revokedAt: now, updatedAt: now },
    namespace: namespace(config)
  });
  // Read after the revoke, so every key read here is already refused by the cell.
  const keys = await config.database.findMany<{ secretHash: string; userId?: string | null; expiresAt?: Date | null }>({
    model: 'api_keys',
    where: byUser,
    namespace: namespace(config)
  });
  const credentials = keys.map((key) => ({
    credentialHash: key.secretHash,
    userId: key.userId ?? null,
    expiresAt: key.expiresAt ?? null
  }));
  if (await retireWithinRemovalWait(placement, credentials, now) === 0) {
    return { deleted: await deleteKeys(), kept: 0 };
  }
  return { deleted: 0, kept: keys.length };
}

/**
 * Retires the entries of a user's OAuth tokens once an account claim has
 * revoked their grants (or a deletion has removed the account), waiting at
 * most `AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS`. The local change is
 * already committed and never waits on the index; the token rows stay, and a later pass or backfill
 * retires an entry left. Resolves the number of unexpired tokens whose
 * retirement was not confirmed (0 when all were retired).
 */
export async function retireAuthFnUserOAuthTokenPlacements(
  config: AuthFnRuntimeConfig,
  userId: string,
  now: Date
): Promise<number> {
  const placement = resolveAuthFnCredentialPlacement(config);
  if (!placement || !hasPlugin(config, 'oauthProvider')) return 0;
  const grants = await config.database.findMany<{ id: string }>({
    model: 'oauth_provider_grants',
    where: [{ field: 'userId', operator: 'eq', value: userId }],
    namespace: namespace(config)
  });
  const credentials: AuthFnStoredCredential[] = [];
  for (const grant of grants) {
    const tokens = await config.database.findMany<{ tokenHash: string; userId: string; expiresAt: Date }>({ // NOSONAR S9382: one grant at a time
      model: 'oauth_provider_tokens',
      where: [{ field: 'grantId', operator: 'eq', value: grant.id }],
      namespace: namespace(config)
    });
    credentials.push(...tokens.map((token) => ({
      credentialHash: token.tokenHash,
      userId: token.userId,
      expiresAt: token.expiresAt
    })));
  }
  return retireWithinRemovalWait(placement, credentials, now);
}

/**
 * Retires the unexpired credentials' entries. Resolves 0 once all are
 * retired, or the number of unexpired credentials on an index failure or when
 * the wait elapses first (the retirement then carries on in the background).
 */
async function retireWithinRemovalWait(
  placement: AuthFnResolvedCredentialPlacement,
  credentials: AuthFnStoredCredential[],
  now: Date
): Promise<number> {
  const live = credentials.filter((credential) =>
    credential.expiresAt === null || credential.expiresAt.getTime() > now.getTime());
  if (live.length === 0) return 0;
  const retireAll = async () => {
    for (const credential of live) {
      await retireAuthFnCredentialPlacement(placement, credential, now); // NOSONAR S9382: one entry at a time bounds index load
    }
    return 0;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<number>((resolve) => {
    timer = setTimeout(() => resolve(live.length), AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS);
  });
  try {
    return await Promise.race([retireAll().catch(() => live.length), waited]);
  } finally {
    clearTimeout(timer);
  }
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
 * retired record is written when nothing was indexed). Expired,
 * unowned and uncommitted credentials are skipped. Repeating it is safe and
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
  const pageSize = options.pageSize ?? DEFAULT_BACKFILL_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new AuthFnConfigError('AuthFn credential placement backfill pageSize must be a positive integer');
  }
  const sources = options.sources ?? config.plugins.flatMap((plugin) =>
    plugin.credentialPlacementSource ? [plugin.credentialPlacementSource(config)] : []);
  const clock = options.now ?? (() => new Date());
  const result: AuthFnCredentialPlacementBackfillResult = { indexed: 0, unchanged: 0, retired: 0, conflicts: 0, skipped: {} };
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
    for await (const credential of source.scan({ now: clock(), pageSize })) {
      const outcome = await backfillOne(placement, credential, identityKeyFor, clock); // NOSONAR S9382: one credential at a time bounds index load
      if (outcome === 'skipped' || outcome === 'expired') {
        const key = `${outcome === 'expired' ? 'expired' : credential.status}:${credential.kind}`;
        result.skipped[key] = (result.skipped[key] ?? 0) + 1;
      } else {
        result[outcome] += 1;
      }
    }
  }
  return result;
}

type BackfillOutcome = 'indexed' | 'unchanged' | 'retired' | 'conflicts' | 'skipped' | 'expired';

async function backfillOne(
  placement: AuthFnResolvedCredentialPlacement,
  credential: AuthFnStoredCredentialState,
  identityKeyFor: (userId: string) => Promise<string>,
  clock: () => Date
): Promise<BackfillOutcome> {
  if (credential.userId === null || !['live', 'revoked', 'rotated'].includes(credential.status)) {
    return 'skipped';
  }
  const identityKey = await identityKeyFor(credential.userId);
  const { credentialHash } = credential;
  if (credential.status !== 'live') {
    // Revoked or rotated: leave a retired record even when nothing is indexed,
    // so a stale backfill or delayed write that read the credential as live
    // and lands later is refused instead of making it routable again.
    const outcome = await fenceAndRetire(placement.index, credential, identityKey, clock());
    if (outcome === 'retired') return 'retired';
    if (outcome === 'foreign') return 'conflicts';
    return outcome === 'absent' ? 'expired' : 'skipped';
  }
  try {
    // Classified live when its page was read; it may have expired since.
    if (hasExpired(credential, clock)) return 'expired';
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
