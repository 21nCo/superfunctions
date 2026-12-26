import { randomBytes } from 'node:crypto';
import { instrumentMethods, normalizeObservability } from '@superfunctions/observability';
import type {
  MultiRegionPluginRuntimeConfig,
  AuthFnMultiRegionRegionConfig,
  AuthFnRegionLookupRecord
} from '../plugin-types.js';
import type {
  AuthFnRuntimeConfig,
  AuthFnRegionLookup,
  AuthFnRegionLookupResult,
  AuthFnRegionProfileRecord,
  AuthFnEnvironment,
  AuthFnEnvironmentResolver,
  AuthFnUserRecord
} from '../types.js';
import {
  AUTHFN_CACHE_TTL_SECONDS,
  createAuthFnCacheKey,
  deleteCachedValue,
  getAuthFnCacheStore,
  getCachedJson,
  setCachedJson
} from './cache.js';
import {
  AuthFnConfigError,
  AuthFnError,
  AuthFnRegionLookupUnavailableError,
  AuthFnRegionMismatchError,
  AuthFnValidationError
} from './errors.js';
import {
  AUTHFN_DATABASE_KEY_MAX_LENGTH,
  AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
  assertAuthFnDatabaseKeyLength
} from './limits.js';
import { emitAuthEvent, eventRequestId } from './observability.js';
import { findUserById, findUserByPrimaryEmail } from './users.js';

const multiRegionEnvironmentConfig = Symbol.for('authfn.multiRegionEnvironmentConfig');
const REGION_LOOKUP_RELEASES = Symbol.for('authfn.regionLookupReleases');
const REGION_CLAIM_FAILURE = Symbol.for('authfn.regionClaimFailure');
const REGION_CLAIM_ATTEMPTS = 3;
/** The sign-ups running now, by the id of the user each one created. */
const runningSignUps = new Map<string, Map<symbol, unknown>>();

export interface AuthFnMultiRegionEnvironmentResolver extends AuthFnEnvironmentResolver {
  readonly [multiRegionEnvironmentConfig]: MultiRegionPluginRuntimeConfig;
}

/**
 * Creates an AuthFn request environment resolver from multi-region routing config.
 */
export function authFnMultiRegionEnvironment(
  config: MultiRegionPluginRuntimeConfig
): AuthFnMultiRegionEnvironmentResolver {
  assertRegionIdsWithinDatabaseLimit(config);
  const observability = normalizeObservability(config.observability)?.child({ component: 'authfn.lookup' });
  const resolvedConfig: MultiRegionPluginRuntimeConfig = {
    ...config,
    routing: config.routing?.placementDirectory
      ? {
          ...config.routing,
          placementDirectory: instrumentMethods({
            target: config.routing.placementDirectory,
            observability: observability?.child({ component: 'authfn.placement' }),
            kind: 'placement',
            component: 'authfn.placement',
            extract: ({ property }) => ({ operation: String(property) })
          })
        }
      : config.routing,
    lookupStore: config.lookupStore
      ? instrumentMethods({
          target: config.lookupStore,
          observability,
          kind: 'lookup',
          component: 'authfn.lookup',
          extract: ({ property, args }) => ({
            operation: String(property),
            resource: typeof args[0] === 'string'
              ? args[0]
              : readLookupIdentifier(args[0])
          })
        })
      : undefined
  };
  const resolver: AuthFnMultiRegionEnvironmentResolver = {
    [multiRegionEnvironmentConfig]: resolvedConfig,
    resolve(request) {
      const url = new URL(request.url);
      if (resolvedConfig.routing?.mode === 'gateway') {
        const publicAuthority = resolvedConfig.routing.publicAuthority;
        if (!publicAuthority) {
          throw new AuthFnConfigError('Gateway-mode multi-region AuthFn requires publicAuthority');
        }
        const authority = normalizeAuthority(publicAuthority);
        const cellRegionId = resolvedConfig.routing.cell?.regionId;
        const selectedRegion = cellRegionId
          ? findConfiguredRegion(resolvedConfig, cellRegionId)
          : resolveRegionForRequest(resolvedConfig, request, {
              issuer: authority,
              baseUrl: authority
            });
        if (cellRegionId && resolvedConfig.regions?.length && !selectedRegion) {
          throw new AuthFnConfigError('Gateway cell region must be present in configured regions');
        }
        return {
          issuer: authority,
          baseUrl: authority,
          regionId: cellRegionId ?? selectedRegion?.regionId,
          cookie: resolvedConfig.routing.canonicalCookie,
          oauth: resolvedConfig.routing.canonicalOAuth
        };
      }
      const baseEnvironment: AuthFnEnvironment = {
        issuer: url.origin,
        baseUrl: url.origin
      };
      const region = resolveRegionForRequest(resolvedConfig, request, baseEnvironment);
      if (!region) {
        return baseEnvironment;
      }
      return {
        issuer: region.issuer ?? region.authority,
        baseUrl: region.baseUrl ?? region.authority,
        regionId: region.regionId,
        cookie: {
          ...(region.cookie ?? {}),
          ...(region.domain && !region.cookie?.domain ? { domain: region.domain } : {})
        },
        oauth: region.oauth
      };
    }
  };
  return resolver;
}

function assertRegionIdsWithinDatabaseLimit(config: MultiRegionPluginRuntimeConfig): void {
  const candidates = [
    config.defaultRegionId,
    config.routing?.mode === 'gateway' ? config.routing.cell?.regionId : undefined,
    ...(config.regions ?? []).map((region) => region.regionId)
  ];
  for (const regionId of candidates) {
    if (regionId && Array.from(regionId).length > AUTHFN_DATABASE_KEY_MAX_LENGTH) {
      throw new AuthFnConfigError(
        `AuthFn regionId must contain at most ${AUTHFN_DATABASE_KEY_MAX_LENGTH} characters`,
        { fieldName: 'regionId', maxLength: AUTHFN_DATABASE_KEY_MAX_LENGTH }
      );
    }
  }
}

export function getMultiRegionPluginConfig(
  config: Pick<AuthFnRuntimeConfig, 'plugins' | 'environment'>
): MultiRegionPluginRuntimeConfig | null {
  if (!config.plugins.some((plugin) => plugin.name === 'multiRegion')) {
    return null;
  }

  return readMultiRegionEnvironmentConfig(config.environment);
}

function readMultiRegionEnvironmentConfig(
  environment: AuthFnEnvironmentResolver | undefined
): MultiRegionPluginRuntimeConfig | null {
  return isMultiRegionEnvironmentResolver(environment)
    ? environment[multiRegionEnvironmentConfig]
    : null;
}

function isMultiRegionEnvironmentResolver(
  environment: AuthFnEnvironmentResolver | undefined
): environment is AuthFnMultiRegionEnvironmentResolver {
  return environment !== undefined
    && multiRegionEnvironmentConfig in environment;
}

export async function lookupRegionByIdentifier(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'stores' | 'namespace' | 'plugins'>,
  pluginConfig: MultiRegionPluginRuntimeConfig,
  input: {
    identifier: string;
    request?: Request;
    environment: AuthFnEnvironment;
    bypassCache?: boolean;
  }
): Promise<AuthFnRegionLookup | null> {
  const identifier = normalizeIdentifier(input.identifier);
  const cacheKey = createAuthFnCacheKey(config, 'region', identifier);
  if (!input.bypassCache) {
    const cached = await getCachedJson<CachedRegionLookup>(getAuthFnCacheStore(config), cacheKey);
    if (cached) {
      return cached.found ? cached.lookup : null;
    }
  }

  if (pluginConfig.lookupStore) {
    const record = await readLookupStoreRecord(pluginConfig.lookupStore, identifier);
    if (record) {
      const lookup = lookupFromRecord(record);
      await setCachedJson(getAuthFnCacheStore(config), {
        key: cacheKey,
        value: {
          found: true,
          lookup
        } satisfies CachedRegionLookup,
        ttlSeconds: AUTHFN_CACHE_TTL_SECONDS.regionHit
      });
      return lookup;
    }
  }

  const user = await findUserByPrimaryEmail(config, identifier);
  if (!user) {
    await setCachedJson(getAuthFnCacheStore(config), {
      key: cacheKey,
      value: {
        found: false
      } satisfies CachedRegionLookup,
      ttlSeconds: AUTHFN_CACHE_TTL_SECONDS.regionMiss
    });
    return null;
  }

  const profile = await findRegionProfileByUserId(config, user.id);
  if (!profile) {
    await setCachedJson(getAuthFnCacheStore(config), {
      key: cacheKey,
      value: {
        found: false
      } satisfies CachedRegionLookup,
      ttlSeconds: AUTHFN_CACHE_TTL_SECONDS.regionMiss
    });
    return null;
  }

  const lookup = {
    userId: user.id,
    regionId: profile.regionId,
    authority: profile.authority,
    domain: profile.domain ?? undefined
  };
  await setCachedJson(getAuthFnCacheStore(config), {
    key: cacheKey,
    value: {
      found: true,
      lookup
    } satisfies CachedRegionLookup,
    ttlSeconds: AUTHFN_CACHE_TTL_SECONDS.regionHit
  });
  return lookup;
}

export async function buildLookupResult(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'stores' | 'namespace' | 'plugins'>,
  pluginConfig: MultiRegionPluginRuntimeConfig,
  input: {
    identifier: string;
    request?: Request;
    environment: AuthFnEnvironment;
  }
): Promise<AuthFnRegionLookupResult> {
  const identifier = normalizeIdentifier(input.identifier);
  const lookup = await lookupRegionByIdentifier(config, pluginConfig, {
    ...input,
    identifier
  });
  if (!lookup) {
    return {
      identifier,
      regionId: input.environment.regionId ?? pluginConfig.defaultRegionId ?? 'unknown',
      authority: normalizeAuthority(input.environment.baseUrl),
      domain: undefined,
      continueLocally: true,
      redirectTo: undefined
    };
  }

  const currentRegionId = input.environment.regionId ?? pluginConfig.defaultRegionId;
  const currentAuthority = normalizeAuthority(input.environment.baseUrl);
  const targetAuthority = resolveLookupAuthorityForRequest(pluginConfig, lookup, input.request, input.environment);
  // The same rule region alignment applies: this server serves the account
  // by its configured region id, or by its authority.
  const continueLocally = lookup.regionId === input.environment.regionId || currentAuthority === targetAuthority;
  // Masked only for an account of this region that this server serves.
  const servedHere = continueLocally && lookup.regionId === currentRegionId;
  if (servedHere) {
    // An account in this region gets the same answer as an unknown
    // identifier, so the lookup does not tell callers it exists. (An account
    // of another region served from the same authority keeps its region.)
    return {
      identifier,
      // For the lookup event only: the route drops it from its answer.
      userId: lookup.userId,
      regionId: input.environment.regionId ?? pluginConfig.defaultRegionId ?? 'unknown',
      authority: currentAuthority,
      domain: undefined,
      continueLocally: true,
      redirectTo: undefined
    };
  }

  return {
    identifier,
    userId: lookup.userId,
    regionId: lookup.regionId,
    authority: targetAuthority,
    domain: lookup.domain,
    continueLocally,
    ownedElsewhere: true,
    redirectTo: continueLocally ? undefined : targetAuthority
  };
}

export async function ensureRegionAlignmentForUser(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'stores' | 'namespace' | 'plugins'>,
  pluginConfig: MultiRegionPluginRuntimeConfig,
  input: {
    userId: string;
    environment: AuthFnEnvironment;
    request?: Request;
  }
): Promise<{ regionId?: string }> {
  const user = await findUserById(config, input.userId);
  if (!user?.primaryEmail) {
    return {
      regionId: input.environment.regionId
    };
  }

  const lookup = await lookupRegionByIdentifier(config, pluginConfig, {
    identifier: user.primaryEmail,
    request: input.request,
    environment: input.environment,
    bypassCache: true
  });
  if (!lookup) {
    return {
      regionId: input.environment.regionId
    };
  }

  const currentAuthority = normalizeAuthority(input.environment.baseUrl);
  const targetAuthority = resolveLookupAuthorityForRequest(pluginConfig, lookup, input.request, input.environment);
  if (lookup.regionId !== input.environment.regionId && currentAuthority !== targetAuthority) {
    throw new AuthFnRegionMismatchError('Request must continue on a different region authority', {
      regionId: lookup.regionId,
      authority: targetAuthority,
      redirectTo: targetAuthority,
      continueLocally: false
    });
  }

  return {
    regionId: lookup.regionId
  };
}

export async function ensureRegionAlignmentForIdentifier(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'stores' | 'namespace' | 'plugins'>,
  pluginConfig: MultiRegionPluginRuntimeConfig,
  input: {
    identifier: string;
    environment: AuthFnEnvironment;
    request?: Request;
  }
): Promise<{ regionId?: string }> {
  const identifier = normalizeIdentifier(input.identifier);
  const lookup = await lookupRegionByIdentifier(config, pluginConfig, {
    identifier,
    request: input.request,
    environment: input.environment,
    bypassCache: true
  });
  if (!lookup) {
    return {
      regionId: input.environment.regionId
    };
  }

  const currentAuthority = normalizeAuthority(input.environment.baseUrl);
  const targetAuthority = resolveLookupAuthorityForRequest(pluginConfig, lookup, input.request, input.environment);
  if (lookup.regionId !== input.environment.regionId && currentAuthority !== targetAuthority) {
    throw new AuthFnRegionMismatchError('Request must continue on a different region authority', {
      identifier,
      regionId: lookup.regionId,
      authority: targetAuthority,
      redirectTo: targetAuthority,
      continueLocally: false
    });
  }

  return {
    regionId: lookup.regionId
  };
}

export async function registerUserRegion(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'stores' | 'namespace' | 'observability'>,
  pluginConfig: MultiRegionPluginRuntimeConfig,
  input: {
    user: Pick<AuthFnUserRecord, 'id' | 'primaryEmail'>;
    environment: AuthFnEnvironment;
    request?: Request;
    /**
     * Receives the claim's undo step, for `releaseRegisteredRegionLookup`.
     * Defaults to the running sign-up that created this user.
     */
    operationState?: Map<symbol, unknown>;
  }
): Promise<AuthFnRegionProfileRecord | null> {
  const userIdLength = Array.from(input.user.id).length;
  assertAuthFnDatabaseKeyLength(
    input.user.id,
    'userId',
    AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
  );
  const legacyUser = userIdLength > AUTHFN_DATABASE_KEY_MAX_LENGTH
    ? await findUserById(config, input.user.id)
    : null;
  const userId = legacyUser
    ? assertAuthFnDatabaseKeyLength(
        input.user.id,
        'userId',
        AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
      )
    : assertAuthFnDatabaseKeyLength(input.user.id, 'userId');
  const gatewayCellRegionId = pluginConfig.routing?.mode === 'gateway'
    ? pluginConfig.routing.cell?.regionId
    : undefined;
  const currentRegion = gatewayCellRegionId
    ? findConfiguredRegion(pluginConfig, gatewayCellRegionId)
      ?? deriveCurrentRegion(pluginConfig, input.request, input.environment)
    : deriveCurrentRegion(pluginConfig, input.request, input.environment);
  if (!currentRegion) {
    return null;
  }

  const now = new Date();
  const existing = await findRegionProfileByUserId(config, userId);
  const record: AuthFnRegionProfileRecord = {
    id: existing?.id ?? createIdentifier('region'),
    userId,
    regionId: assertAuthFnDatabaseKeyLength(currentRegion.regionId, 'regionId'),
    authority: currentRegion.authority,
    domain: currentRegion.domain ?? null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };

  let insertedLookup = false;
  let releaseLookup: (() => Promise<void>) | undefined;
  const operationState = input.operationState ?? runningSignUps.get(input.user.id);
  if (input.user.primaryEmail) {
    const identifier = normalizeIdentifier(input.user.primaryEmail);
    const cacheKey = createAuthFnCacheKey(config, 'region', identifier);
    const lookupRecord: AuthFnRegionLookupRecord = {
      identifier,
      userId,
      regionId: record.regionId,
      authority: record.authority,
      domain: record.domain ?? undefined,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    };

    const store = pluginConfig.lookupStore;
    if (store && pluginConfig.routing?.mode !== 'gateway') {
      let conflict: AuthFnRegionLookupRecord | undefined;
      if (operationState) {
        let undoClaim: (() => Promise<void>) | undefined;
        releaseLookup = async () => {
          if (!undoClaim) return;
          await undoClaim();
          await deleteCachedValue(getAuthFnCacheStore(config), cacheKey);
        };
        registeredReleases(operationState).add(releaseLookup);
        conflict = await claimRegionLookup(config, store, lookupRecord, (undo) => {
          undoClaim = undo;
        }).catch(async (error: unknown) => {
          operationState.set(REGION_CLAIM_FAILURE, error);
          // Drop the miss cached before the claim, so the next lookup asks the store.
          await deleteCachedValue(getAuthFnCacheStore(config), cacheKey);
          throw error;
        });
        if (!conflict) operationState.delete(REGION_CLAIM_FAILURE);
      } else {
        const migratedRecord = await readLookupStoreRecord(store, identifier);
        const result = migratedRecord
          ? { inserted: false, existing: serializeLookupRecord(migratedRecord) }
          : await store.setIfAbsent({
              key: regionLookupStoreKey(identifier),
              value: serializeLookupRecord(lookupRecord)
            });
        const existingRecord = parseLookupRecord(result.existing);
        insertedLookup = result.inserted;
        if (!result.inserted && existingRecord) {
          if (!recordsReferToSameRegionUser(existingRecord, lookupRecord)) {
            conflict = existingRecord;
          } else if (shouldRefreshExistingLookup(existingRecord, lookupRecord)) {
            await store.set({
              key: regionLookupStoreKey(identifier),
              value: serializeLookupRecord(lookupRecord)
            });
          }
        }
      }
      if (conflict) {
        const existing = lookupFromRecord(conflict);
        const mismatch = new AuthFnRegionMismatchError('Identifier is already registered in another region authority', {
          identifier,
          regionId: existing.regionId,
          authority: existing.authority,
          redirectTo: existing.authority,
          continueLocally: false
        });
        operationState?.set(REGION_CLAIM_FAILURE, mismatch);
        await setCachedJson(getAuthFnCacheStore(config), {
          key: cacheKey,
          value: {
            found: true,
            lookup: existing
          } satisfies CachedRegionLookup,
          ttlSeconds: AUTHFN_CACHE_TTL_SECONDS.regionHit
        });
        await emitAuthEvent(config, {
          type: 'authfn.region.lookup.conflict',
          requestId: eventRequestId(input.request),
          actorId: userId,
          userId,
          regionId: existing.regionId,
          outcome: 'conflict',
          metadata: {
            identifier,
            attemptedRegionId: record.regionId,
            attemptedAuthority: record.authority,
            authority: existing.authority
          }
        });
        throw mismatch;
      }
    }
  }

  try {
    if (existing) {
      await config.database.update<AuthFnRegionProfileRecord>({
        model: 'region_profiles',
        where: [{ field: 'id', operator: 'eq', value: existing.id }],
        data: {
          regionId: record.regionId,
          authority: record.authority,
          domain: record.domain,
          updatedAt: now
        },
        namespace: namespace(config)
      });
    } else {
      await config.database.create<AuthFnRegionProfileRecord>({
        model: 'region_profiles',
        data: record,
        namespace: namespace(config)
      });
    }
  } catch (error) {
    if (insertedLookup && input.user.primaryEmail) {
      const identifier = normalizeIdentifier(input.user.primaryEmail);
      await pluginConfig.lookupStore?.delete(regionLookupStoreKey(identifier));
      await getAuthFnCacheStore(config)?.delete(createAuthFnCacheKey(config, 'region', identifier));
    } else if (releaseLookup) {
      // Another registration of this user may have stored the profile that this
      // entry belongs to. A sign-up that rolls the user back still releases it.
      const committed = existing ? null : await findRegionProfileByUserId(config, userId).catch(() => null);
      if (committed?.regionId !== record.regionId) {
        // Keep the profile failure as the reported error.
        await releaseLookup().catch((releaseError: unknown) => emitAuthEvent(config, {
          type: 'authfn.region.lookup',
          requestId: eventRequestId(input.request),
          userId,
          regionId: record.regionId,
          outcome: 'release-failed',
          metadata: { errorCode: readErrorCode(releaseError) }
        }));
      }
    }
    throw error;
  }

  if (input.user.primaryEmail) {
    const identifier = normalizeIdentifier(input.user.primaryEmail);
    const cacheKey = createAuthFnCacheKey(config, 'region', identifier);
    const lookupRecord: AuthFnRegionLookupRecord = {
      identifier,
      userId: input.user.id,
      regionId: record.regionId,
      authority: record.authority,
      domain: record.domain ?? undefined,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    };
    if (pluginConfig.lookupStore && pluginConfig.routing?.mode === 'gateway') {
      // Gateway placement already settled ownership before execution. This is
      // a post-commit lookup projection only and never participates in routing.
      try {
        await pluginConfig.lookupStore.set({
          key: regionLookupStoreKey(identifier),
          value: serializeLookupRecord(lookupRecord)
        });
      } catch (error) {
        await emitAuthEvent(config, {
          type: 'authfn.region.lookup',
          requestId: eventRequestId(input.request),
          userId: input.user.id,
          regionId: record.regionId,
          outcome: 'projection-failed',
          metadata: {
            identifier,
            errorCode: readErrorCode(error)
          }
        });
      }
    }
    await setCachedJson(getAuthFnCacheStore(config), {
      key: cacheKey,
      value: {
        found: true,
        lookup: lookupFromRecord(lookupRecord)
      } satisfies CachedRegionLookup,
      ttlSeconds: AUTHFN_CACHE_TTL_SECONDS.regionHit
    });
  }

  return record;
}

/**
 * Lets `registerUserRegion` find the state of the sign-up that created
 * `userId`, also when a custom hook does not pass it on. Returns the function
 * that ends this.
 */
export function trackSignUpRegionLookups(userId: string, operationState: Map<symbol, unknown>): () => void {
  runningSignUps.set(userId, operationState);
  return () => {
    runningSignUps.delete(userId);
  };
}

/**
 * Undoes the direct directory claims that `registerUserRegion` recorded in
 * `operationState`, newest first, because undoing a claim can put the one it
 * replaced back. An entry that another sign-up owns is never touched. Every
 * undo runs, and then the first error is thrown.
 */
export async function releaseRegisteredRegionLookup(operationState: Map<symbol, unknown>): Promise<void> {
  const errors: unknown[] = [];
  for (const release of [...registeredReleases(operationState)].reverse()) {
    await release().catch((error: unknown) => errors.push(error));
  }
  if (errors.length > 0) throw errors[0];
}

/** Throws the error of this sign-up's last claim when that claim failed, also if a hook swallowed it. */
export function assertRegionLookupClaimed(operationState: Map<symbol, unknown>): void {
  if (operationState.has(REGION_CLAIM_FAILURE)) throw operationState.get(REGION_CLAIM_FAILURE);
}

function registeredReleases(operationState: Map<symbol, unknown>): Set<() => Promise<void>> {
  const registered = operationState.get(REGION_LOOKUP_RELEASES);
  if (registered instanceof Set) return registered as Set<() => Promise<void>>;
  const releases = new Set<() => Promise<void>>();
  operationState.set(REGION_LOOKUP_RELEASES, releases);
  return releases;
}

type RegionLookupStore = NonNullable<MultiRegionPluginRuntimeConfig['lookupStore']>;

/** Receives the step that undoes a claim's latest write, if it landed. */
type OnRegionClaimUndo = (undo: () => Promise<void>) => void;

/**
 * Claims the identifier for `record`. Returns the entry of another owner that
 * holds it, or nothing once the identifier is this user's. Throws when the
 * store shows neither.
 *
 * An entry is only ever changed by an atomic swap. A store without one keeps
 * every entry, so an entry there that does not name this user, but no other
 * owner either, makes the claim fail.
 */
async function claimRegionLookup(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  store: RegionLookupStore,
  record: AuthFnRegionLookupRecord,
  onUndo: OnRegionClaimUndo
): Promise<AuthFnRegionLookupRecord | undefined> {
  const key = regionLookupStoreKey(record.identifier);
  // The claim id makes this value unique, so finding it proves this very write.
  const value = JSON.stringify({ ...record, namespace: namespace(config), claimId: createIdentifier('claim') });

  let held: string | null;
  try {
    const known = await readLookupStoreRecord(store, record.identifier);
    // Only what the key holds now counts: `known` may have been released since.
    held = known ? await store.get(key) : null;
  } catch (cause) {
    if (cause instanceof AuthFnError) throw cause;
    throw new AuthFnRegionLookupUnavailableError({ cause });
  }
  for (let attempt = 0; attempt < REGION_CLAIM_ATTEMPTS; attempt += 1) {
    if (held !== null) {
      const existing = parseLookupRecord(held);
      if (!existing) throw new AuthFnRegionLookupUnavailableError();
      const sameOwner = recordsReferToSameRegionUser(existing, record);
      // A concurrent registration can undo its own claim. Replace it only
      // when the claim was made in this namespace at this authority.
      if (sameOwner && existing.userId
        && !(store.compareAndSet && matchesClaimScope(config, held, existing, record))) return undefined;
      if (!sameOwner && !await isAbandonedLookup(config, held, existing, record)) return existing;
      if (!store.compareAndSet) throw new AuthFnRegionLookupUnavailableError();
    }
    held = await writeRegionLookup(store, { key, expected: held, value }, onUndo);
    if (held === value) return undefined;
  }
  throw new AuthFnRegionLookupUnavailableError();
}

function matchesClaimScope(
  config: Pick<AuthFnRuntimeConfig, 'namespace'>,
  stored: string,
  existing: AuthFnRegionLookupRecord,
  record: AuthFnRegionLookupRecord
): boolean {
  const claim = JSON.parse(stored) as { namespace?: unknown; claimId?: unknown };
  return typeof claim.claimId === 'string'
    && claim.namespace === namespace(config)
    && normalizeAuthority(existing.authority) === normalizeAuthority(record.authority);
}

/**
 * Whether the entry was left by a sign-up of this same region that was rolled
 * back without undoing its claim: its user is not in this region's database,
 * where the new user already holds the email.
 */
async function isAbandonedLookup(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  stored: string,
  existing: AuthFnRegionLookupRecord,
  record: AuthFnRegionLookupRecord
): Promise<boolean> {
  if (!existing.userId
    || normalizeIdentifier(existing.identifier) !== record.identifier
    || existing.regionId !== record.regionId
    || !matchesClaimScope(config, stored, existing, record)) return false;
  const owner = await findUserById(config, existing.userId).catch((cause: unknown) => {
    throw new AuthFnRegionLookupUnavailableError({ cause });
  });
  return !owner;
}

/**
 * Writes `value` when the key still holds `expected` (null: holds nothing) and
 * returns what the key holds then.
 */
async function writeRegionLookup(
  store: RegionLookupStore,
  input: { key: string; expected: string | null; value: string },
  onUndo: OnRegionClaimUndo
): Promise<string> {
  const { key, expected, value } = input;
  const swap = store.compareAndSet?.bind(store);
  if (swap) {
    // Registered before the write, whose outcome may stay unknown. The value is
    // unique, so this swap can be repeated and only ever changes this write.
    // An entry of this user, or of no named user, gets its old value back.
    const previous = parseLookupRecord(expected);
    const restore = previous && (!previous.userId || previous.userId === parseLookupRecord(value)?.userId);
    onUndo(async () => {
      if (restore && expected) await swap({ key, expected: value, value: expected });
      else await expireRegionLookup(swap, key, value);
    });
  }

  let stored: string | null | undefined;
  let cause: unknown;
  try {
    if (expected === null) {
      const result = await store.setIfAbsent({ key, value });
      stored = result.inserted ? value : result.existing;
    } else if (swap) {
      const result = await swap({ key, expected, value });
      stored = result.updated ? value : result.existing;
    }
  } catch (error) {
    cause = error;
  }
  if (!stored) {
    // The store failed or did not name the holder, so read the key once more.
    stored = await store.get(key).catch((error: unknown) => {
      cause ??= error;
      return null;
    });
  }
  if (!stored) throw new AuthFnRegionLookupUnavailableError({ cause });
  return stored;
}

/**
 * Expires the entry only while the key still holds `current`. A store that
 * ignores TTL keeps the named claim, which older regions never refresh over.
 */
async function expireRegionLookup(
  swap: NonNullable<RegionLookupStore['compareAndSet']>,
  key: string,
  current: string
): Promise<{ updated: boolean; existing?: string }> {
  // In the past, so that a region whose clock is behind sees it expired too.
  const result = await swap({ key, expected: current, value: current, ttlSeconds: -60 });
  if (result.updated) {
    // Some stores keep a value whose lifetime is not positive. Where the first
    // swap expired the entry, this one finds nothing to change.
    await swap({ key, expected: current, value: current, ttlSeconds: 0.001 }).catch(() => undefined);
  }
  return result;
}

function recordsReferToSameRegionUser(
  existing: AuthFnRegionLookupRecord,
  expected: AuthFnRegionLookupRecord
): boolean {
  return normalizeIdentifier(existing.identifier) === expected.identifier
    && existing.regionId === expected.regionId
    && (!existing.userId || existing.userId === expected.userId);
}

function resolveLookupAuthorityForRequest(
  pluginConfig: MultiRegionPluginRuntimeConfig,
  lookup: AuthFnRegionLookup,
  request: Request | undefined,
  runtime: AuthFnEnvironment
): string {
  const productPeer = request
    ? findRegionPeerForRequest(pluginConfig, lookup.regionId, request, runtime)
    : undefined;
  return normalizeAuthority(productPeer?.baseUrl ?? productPeer?.authority ?? lookup.authority);
}

function findRegionPeerForRequest(
  pluginConfig: MultiRegionPluginRuntimeConfig,
  targetRegionId: string,
  request: Request,
  runtime: AuthFnEnvironment
): AuthFnMultiRegionRegionConfig | undefined {
  const currentRegion = resolveRegionForRequest(pluginConfig, request, runtime);
  if (!currentRegion) {
    return findConfiguredRegion(pluginConfig, targetRegionId);
  }

  const currentDomain = normalizeOptionalString(currentRegion.domain ?? currentRegion.cookie?.domain);
  const sameProduct = (pluginConfig.regions ?? []).find((candidate) => {
    const candidateDomain = normalizeOptionalString(candidate.domain ?? candidate.cookie?.domain);
    return candidate.regionId === targetRegionId
      && currentDomain
      && candidateDomain === currentDomain;
  });

  return sameProduct ?? findConfiguredRegion(pluginConfig, targetRegionId);
}

function shouldRefreshExistingLookup(
  existing: AuthFnRegionLookupRecord,
  expected: AuthFnRegionLookupRecord
): boolean {
  return !existing.userId && Boolean(expected.userId);
}

export async function unregisterRegionLookupForIdentifier(
  config: Pick<AuthFnRuntimeConfig, 'stores' | 'namespace'>,
  pluginConfig: MultiRegionPluginRuntimeConfig,
  identifier: string
): Promise<void> {
  const normalized = normalizeIdentifier(identifier);
  await pluginConfig.lookupStore?.delete(regionLookupStoreKey(normalized));
  // Keep the legacy bare-key namespace from resurrecting a lookup after the
  // prefixed record is removed during a rolling migration.
  await pluginConfig.lookupStore?.delete(normalized);
  await getAuthFnCacheStore(config)?.delete(createAuthFnCacheKey(config, 'region', normalized));
}

export async function findRegionProfileByUserId(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  userId: string
): Promise<AuthFnRegionProfileRecord | null> {
  return config.database.findOne<AuthFnRegionProfileRecord>({
    model: 'region_profiles',
    where: [{ field: 'userId', operator: 'eq', value: userId }],
    namespace: namespace(config)
  });
}

export function resolveRegionForRequest(
  pluginConfig: MultiRegionPluginRuntimeConfig,
  request: Request,
  runtime: AuthFnEnvironment
): AuthFnMultiRegionRegionConfig | null {
  const host = new URL(request.url).hostname.toLowerCase();
  const regionByHost = (pluginConfig.regions ?? []).find((candidate) =>
    collectRegionHosts(candidate).some((entry) => hostMatches(host, entry))
  );
  if (regionByHost) {
    return regionByHost;
  }

  if (runtime.regionId) {
    const regionById = findConfiguredRegion(pluginConfig, runtime.regionId);
    if (regionById) {
      return regionById;
    }
  }

  if (pluginConfig.defaultRegionId) {
    return findConfiguredRegion(pluginConfig, pluginConfig.defaultRegionId) ?? null;
  }

  return null;
}

function deriveCurrentRegion(
  pluginConfig: MultiRegionPluginRuntimeConfig,
  request: Request | undefined,
  runtime: AuthFnEnvironment
): AuthFnRegionLookup | null {
  const configured = request ? resolveRegionForRequest(pluginConfig, request, runtime) : undefined;
  const regionId = configured?.regionId ?? runtime.regionId;
  const authority = normalizeOptionalString(configured?.authority ?? runtime.baseUrl);
  if (!regionId || !authority) {
    return null;
  }

  return {
    regionId,
    authority: normalizeAuthority(authority),
    domain: normalizeOptionalString(configured?.domain)
  };
}

function findConfiguredRegion(
  pluginConfig: MultiRegionPluginRuntimeConfig,
  regionId: string
): AuthFnMultiRegionRegionConfig | undefined {
  return (pluginConfig.regions ?? []).find((region) => region.regionId === regionId);
}

function collectRegionHosts(region: AuthFnMultiRegionRegionConfig): string[] {
  const authorityHost = safeHostname(region.authority);
  return [
    ...(region.hosts ?? []),
    ...(authorityHost ? [authorityHost] : [])
  ]
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

function hostMatches(host: string, candidate: string): boolean {
  return host === candidate || host.endsWith(`.${candidate.replace(/^\./, '')}`);
}

function safeHostname(authority: string): string | null {
  try {
    return new URL(authority).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function normalizeIdentifier(identifier: string): string {
  const normalized = identifier.trim().toLowerCase();
  if (!normalized || !normalized.includes('@')) {
    throw new AuthFnValidationError('A valid identifier is required', {
      field: 'identifier'
    });
  }
  return normalized;
}

function normalizeAuthority(authority: string): string {
  try {
    return new URL(authority).origin;
  } catch {
    throw new AuthFnValidationError('A valid region authority is required', {
      authority
    });
  }
}

function readErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return error instanceof Error ? error.name : 'UNKNOWN';
}

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

type CachedRegionLookup =
  | {
      found: true;
      lookup: AuthFnRegionLookup;
    }
  | {
      found: false;
    };

function lookupFromRecord(record: AuthFnRegionLookupRecord): AuthFnRegionLookup {
  return {
    userId: record.userId,
    regionId: record.regionId,
    authority: normalizeAuthority(record.authority),
    domain: normalizeOptionalString(record.domain)
  };
}

function regionLookupStoreKey(identifier: string): string {
  return `authfn:region:${identifier}`;
}

async function readLookupStoreRecord(
  lookupStore: NonNullable<MultiRegionPluginRuntimeConfig['lookupStore']>,
  identifier: string
): Promise<AuthFnRegionLookupRecord | null> {
  const currentKey = regionLookupStoreKey(identifier);
  const current = parseLookupRecord(await lookupStore.get(currentKey));
  if (current) return current;

  // Releases before the generic conditional-KV contract used the normalized
  // identifier itself as the key. Read that location once and lazily claim the
  // prefixed key so existing users remain routable throughout rollout.
  const legacy = parseLookupRecord(await lookupStore.get(identifier));
  if (!legacy) return null;

  const migration = await lookupStore.setIfAbsent({
    key: currentKey,
    value: serializeLookupRecord(legacy)
  });
  return migration.inserted
    ? legacy
    : parseLookupRecord(migration.existing) ?? legacy;
}

function serializeLookupRecord(record: AuthFnRegionLookupRecord): string {
  return JSON.stringify(record);
}

function parseLookupRecord(value: string | undefined | null): AuthFnRegionLookupRecord | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<AuthFnRegionLookupRecord>;
    return typeof parsed.identifier === 'string'
      && typeof parsed.regionId === 'string'
      && typeof parsed.authority === 'string'
      && typeof parsed.createdAt === 'string'
      && typeof parsed.updatedAt === 'string'
      ? {
          identifier: parsed.identifier,
          userId: normalizeOptionalString(parsed.userId),
          regionId: parsed.regionId,
          authority: parsed.authority,
          domain: normalizeOptionalString(parsed.domain),
          createdAt: parsed.createdAt,
          updatedAt: parsed.updatedAt
        }
      : null;
  } catch {
    return null;
  }
}

function namespace(config: Pick<AuthFnRuntimeConfig, 'namespace'>): string {
  return config.namespace ?? 'authfn';
}

function createIdentifier(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function readLookupIdentifier(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const identifier = (value as { identifier?: unknown }).identifier;
  return typeof identifier === 'string' ? identifier : undefined;
}
