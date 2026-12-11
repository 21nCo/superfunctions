import { createAuthFnClient } from './client.js';
import type {
  AuthFnCachedRegion,
  AuthFnClient,
  AuthFnEmailAuthFlow,
  AuthFnErrorEnvelope,
  AuthFnRegionStorage,
  AuthFnRegionalClient,
  AuthFnSocialHandoffClient,
  AuthFnRegionalEmailAuthPreparation,
  AuthFnRegionalClientOptions
} from './types.js';

const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_STORAGE_KEY = 'authfn:user-region-map';

export function createAuthFnRegionalClient(
  options: AuthFnRegionalClientOptions
): AuthFnRegionalClient & AuthFnSocialHandoffClient {
  const storage = options.storage ?? createLocalStorageRegionStorage();
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const clients = new Map<string, AuthFnClient & AuthFnSocialHandoffClient>();
  let currentRegionId = options.defaultRegionId;

  const clientFor = (regionId: string): AuthFnClient & AuthFnSocialHandoffClient => {
    const existing = clients.get(regionId);
    if (existing) {
      return existing;
    }

    const client = createAuthFnClient({
      ...(options.clientOptions ?? {}),
      baseUrl: options.resolveBaseUrl(regionId)
    });
    clients.set(regionId, client);
    return client;
  };

  const resolveRegion = async (input: {
    identifier: string;
    forceRefresh?: boolean;
  }): Promise<AuthFnCachedRegion | null> => {
    const identifier = normalizeIdentifier(input.identifier);
    if (!input.forceRefresh) {
      const cached = await storage.get(identifier);
      // Earlier clients cached a region named 'unknown' (a server with no
      // region configured); look such an entry up again.
      const ambiguous = cached?.regionId === 'unknown' && options.unknownIsARegion !== true;
      if (cached && cached.expiresAt > Date.now() && !ambiguous) {
        return cached;
      }
    }

    // The same lookup, mismatch retry and caching as preparation, so both
    // route the identifier the same way. The route it decided on is used
    // directly, so a storage that keeps nothing (no localStorage, a TTL of
    // 0) does not change the answer; the cache serves later requests.
    const { route } = await lookupCurrentRegionFrom(identifier);
    return route;
  };

  const regionIdForIdentifier = async (identifier: string): Promise<string> => {
    const region = await resolveRegion({ identifier });
    return region?.regionId ?? options.defaultRegionId;
  };

  const lookupCurrentRegion = async (identifierInput: string) =>
    (await lookupCurrentRegionFrom(identifierInput)).lookup;

  /** Looks an identifier up, and reports which region gave the answer. */
  const lookupCurrentRegionFrom = async (identifierInput: string) => {
    const identifier = normalizeIdentifier(identifierInput);
    const lookupRegionId = currentRegionId;
    const lookup = await clientFor(lookupRegionId).lookupRegion({ identifier });
    if (!lookup.ok) {
      const mismatch = regionFromMismatch(identifier, lookup, cacheTtlMs);
      if (mismatch) {
        // Only the route the retry settles on is cached, so an overlapping
        // request cannot pick up the mismatch destination in between. A retry
        // that fails to complete (even after its headers arrived) leaves the
        // mismatch destination as the route.
        let retry: Awaited<ReturnType<AuthFnClient['lookupRegion']>>;
        try {
          retry = await clientFor(mismatch.regionId).lookupRegion({ identifier });
        } catch {
          await saveRegion(storage, cacheTtlMs, options, mismatch, lookupRegionId);
          return { lookup, answeredBy: lookupRegionId, route: mismatch, viaMismatch: true };
        }
        if (retry.ok && !isLookupAnswer(retry.data)) {
          // A success envelope without a lookup answer (no data, or an empty
          // body such as a 204) counts as a failed retry.
          await saveRegion(storage, cacheTtlMs, options, mismatch, lookupRegionId);
          return { lookup, answeredBy: lookupRegionId, route: mismatch, viaMismatch: true };
        }
        const retryRegionId = retry.ok ? concreteRegionId(retry.data, mismatch.regionId, options) : undefined;
        if (retry.ok && retryRegionId) {
          const route = {
            identifier,
            regionId: retryRegionId,
            authority: retry.data.authority,
            domain: retry.data.domain,
            cachedAt: Date.now(),
            expiresAt: Date.now() + cacheTtlMs
          };
          await saveRegion(storage, cacheTtlMs, options, route, lookupRegionId);
          return { lookup: retry, answeredBy: mismatch.regionId, route, viaMismatch: true };
        }
        if (retry.ok) {
          // The retry named no region (a gateway answer, say): nothing is
          // cached and an earlier route is dropped, but this operation still
          // goes where the mismatch pointed.
          await storage.delete(identifier);
          return { lookup: retry, answeredBy: mismatch.regionId, route: mismatch, viaMismatch: true };
        }
        // The retry failed: the mismatch destination stands.
        await saveRegion(storage, cacheTtlMs, options, mismatch, lookupRegionId);
        return { lookup: retry, answeredBy: mismatch.regionId, route: mismatch, viaMismatch: true };
      }
      await storage.delete(identifier);
      return { lookup, answeredBy: lookupRegionId, route: null, viaMismatch: false };
    }

    const regionId = concreteRegionId(lookup.data, lookupRegionId, options);
    if (!regionId) {
      // No region named ('unknown', or a gateway answer): nothing to cache,
      // and a route cached earlier is dropped.
      await storage.delete(identifier);
      return { lookup, answeredBy: lookupRegionId, route: null, viaMismatch: false };
    }
    const route = {
      identifier,
      regionId,
      authority: lookup.data.authority,
      domain: lookup.data.domain,
      cachedAt: Date.now(),
      expiresAt: Date.now() + cacheTtlMs
    };
    await saveRegion(storage, cacheTtlMs, options, route, lookupRegionId);
    return { lookup, answeredBy: lookupRegionId, route, viaMismatch: false };
  };

  const prepareEmailAuth = async (input: {
    email: string;
    flow: AuthFnEmailAuthFlow;
    preferredRegionId?: string;
  }) => {
    if (input.preferredRegionId) {
      currentRegionId = input.preferredRegionId;
    }

    const selectedRegionId = currentRegionId;
    const identifier = normalizeIdentifier(input.email);
    const { lookup, route, viaMismatch } = await lookupCurrentRegionFrom(identifier);
    if (!lookup.ok) {
      return lookup;
    }

    // Current servers answer a local account like an unknown one and flag an
    // account owned by another region (`ownedElsewhere`, even when both
    // regions share an authority); a local account is reported by sign-up
    // itself. Earlier servers name the user instead.
    // A region mismatch on the lookup also means another region owns it.
    const existingAccount = viaMismatch
      || lookup.data.continueLocally === false
      || lookup.data.ownedElsewhere === true
      || (typeof lookup.data.userId === 'string' && lookup.data.userId !== '');
    if (input.flow === 'sign-up' && existingAccount) {
      return accountExistsError(identifier, lookup.data, lookup.requestId);
    }

    // An unresolved answer sends sign-in and reset to the default region,
    // as the operations themselves do, so the preparation reports and
    // selects that region; sign-up stays where it was asked.
    const preparedRegionId = route?.regionId
      ?? (input.flow === 'sign-up' ? selectedRegionId : options.defaultRegionId);
    if (input.flow !== 'sign-up') {
      currentRegionId = preparedRegionId;
    }

    return successEmailPreparation({
      identifier,
      flow: input.flow,
      selectedRegionId,
      regionId: preparedRegionId,
      // The authority and domain belong to the region the route names; an
      // unresolved answer reports neither, so they cannot disagree with it.
      authority: route?.authority,
      domain: route?.domain,
      userId: lookup.data.userId,
      existingAccount,
      continueLocally: lookup.data.continueLocally,
      redirectTo: lookup.data.redirectTo
    }, lookup.requestId);
  };

  const assertCanSignUp = async (email: string): Promise<AuthFnErrorEnvelope | null> => {
    const prepared = await prepareEmailAuth({
      email,
      flow: 'sign-up'
    });
    return prepared.ok ? null : prepared;
  };

  const runWithRegionRetry = async <T extends { ok: true } | AuthFnErrorEnvelope>(
    identifier: string,
    operation: (client: AuthFnClient) => Promise<T>
  ): Promise<T> => {
    let regionId = await regionIdForIdentifier(identifier);
    let response = await operation(clientFor(regionId));
    const nextRegion = regionFromMismatch(normalizeIdentifier(identifier), response, cacheTtlMs);
    if (!nextRegion || response.ok) {
      currentRegionId = regionId;
      return response;
    }

    await saveRegion(storage, cacheTtlMs, options, nextRegion, regionId);
    regionId = nextRegion.regionId;
    currentRegionId = regionId;
    return operation(clientFor(regionId));
  };

  const regionalClient: AuthFnRegionalClient & AuthFnSocialHandoffClient = {
    createTransportAuth: (input) =>
      createAuthFnClient(options.clientOptions ?? {}).createTransportAuth(input),
    getSession: (input) => clientFor(currentRegionId).getSession(input),
    getAccountDetails: () => clientFor(currentRegionId).getAccountDetails(),
    deleteAccount: () => clientFor(currentRegionId).deleteAccount(),
    signUpWithPassword: async (input) => {
      const signUpError = await assertCanSignUp(input.email);
      if (signUpError) {
        return signUpError;
      }
      const response = await clientFor(currentRegionId).signUpWithPassword(input);
      const mismatch = regionFromMismatch(normalizeIdentifier(input.email), response, cacheTtlMs);
      if (mismatch) {
        await saveRegion(storage, cacheTtlMs, options, mismatch, currentRegionId);
      }
      return response;
    },
    signInWithPassword: (input) =>
      runWithRegionRetry(input.email, (client) => client.signInWithPassword(input)),
    signOut: (input) => clientFor(currentRegionId).signOut(input),
    listSessions: () => clientFor(currentRegionId).listSessions(),
    revokeSession: (input) => clientFor(currentRegionId).revokeSession(input),
    sendOtp: async (input) => {
      if (input.purpose === 'sign-up') {
        const signUpError = await assertCanSignUp(input.email);
        if (signUpError) {
          return signUpError;
        }
        return clientFor(currentRegionId).sendOtp(input);
      }
      const regionId = await regionIdForIdentifier(input.email);
      currentRegionId = regionId;
      return clientFor(regionId).sendOtp(input);
    },
    startPasswordReset: (input) =>
      runWithRegionRetry(input.email, (client) => client.startPasswordReset(input)),
    verifyOtp: async (input) => {
      if (input.purpose !== 'sign-up') {
        return runWithRegionRetry(input.email, (client) => client.verifyOtp(input));
      }
      const signUpError = await assertCanSignUp(input.email);
      if (signUpError) {
        return signUpError;
      }
      const response = await clientFor(currentRegionId).verifyOtp(input);
      const mismatch = regionFromMismatch(normalizeIdentifier(input.email), response, cacheTtlMs);
      if (mismatch) {
        await saveRegion(storage, cacheTtlMs, options, mismatch, currentRegionId);
      }
      return response;
    },
    completePasswordReset: async (input) => {
      const regionId = await regionIdForIdentifier(input.email);
      currentRegionId = regionId;
      return clientFor(regionId).completePasswordReset(input);
    },
    startSocialSignIn: (input) => clientFor(currentRegionId).startSocialSignIn(input),
    disconnectSocialAccount: (input) => clientFor(currentRegionId).disconnectSocialAccount(input),
    exchangeSocialHandoff: (input) => clientFor(currentRegionId).exchangeSocialHandoff(input),
    startNativeHandoff: () => clientFor(currentRegionId).startNativeHandoff(),
    startWebHandoff: (input) => clientFor(currentRegionId).startWebHandoff(input),
    createApiKey: (input) => clientFor(currentRegionId).createApiKey(input),
    listApiKeys: () => clientFor(currentRegionId).listApiKeys(),
    revokeApiKey: (input) => clientFor(currentRegionId).revokeApiKey(input),
    enableTwoFactor: () => clientFor(currentRegionId).enableTwoFactor(),
    confirmTwoFactor: (input) => clientFor(currentRegionId).confirmTwoFactor(input),
    completeTwoFactorChallenge: (input) => clientFor(currentRegionId).completeTwoFactorChallenge(input),
    disableTwoFactor: (input) => clientFor(currentRegionId).disableTwoFactor(input),
    lookupRegion: (input) => lookupCurrentRegion(input.identifier),
    getEnvironment: () => clientFor(currentRegionId).getEnvironment(),
    prepareEmailAuth,
    resolveRegion,
    clearRegion: async (input) => {
      await storage.delete(normalizeIdentifier(input.identifier));
    },
    getCurrentRegionId: () => currentRegionId,
    setCurrentRegionId: (regionId) => {
      currentRegionId = regionId;
    }
  };

  return regionalClient;
}

function createLocalStorageRegionStorage(): AuthFnRegionStorage {
  return {
    async get(identifier) {
      const map = readStorageMap();
      return map[identifier] ?? null;
    },
    async set(identifier, value) {
      const map = readStorageMap();
      map[identifier] = value;
      writeStorageMap(map);
    },
    async delete(identifier) {
      const map = readStorageMap();
      delete map[identifier];
      writeStorageMap(map);
    }
  };
}

function readStorageMap(): Record<string, AuthFnCachedRegion> {
  const localStorageLike = globalThis.localStorage as Storage | undefined;
  if (!localStorageLike) {
    return {};
  }

  try {
    const raw = localStorageLike.getItem(DEFAULT_STORAGE_KEY);
    return raw ? JSON.parse(raw) as Record<string, AuthFnCachedRegion> : {};
  } catch {
    return {};
  }
}

function writeStorageMap(value: Record<string, AuthFnCachedRegion>): void {
  const localStorageLike = globalThis.localStorage as Storage | undefined;
  if (!localStorageLike) {
    return;
  }

  try {
    localStorageLike.setItem(DEFAULT_STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Local storage can be unavailable in private or restricted browser contexts.
  }
}

/**
 * The region a lookup routes to, or undefined for none. Gateway answers carry
 * no region, and a server without a configured region answers 'unknown' for
 * its own region; an answer that sends the caller elsewhere (another region
 * or authority) is honoured whatever the region is called, and so is the
 * region that was asked (`queriedRegionId`), even one configured as 'unknown'.
 */
function concreteRegionId(lookup: {
  regionId?: string;
  continueLocally?: boolean;
  ownedElsewhere?: boolean;
  userId?: string;
}, queriedRegionId: string | undefined, options: Pick<AuthFnRegionalClientOptions, 'unknownIsARegion'>): string | undefined {
  const regionId = lookup.regionId;
  if (typeof regionId !== 'string' || regionId === '') {
    return undefined;
  }
  if (regionId === queriedRegionId || options.unknownIsARegion === true) {
    return regionId;
  }
  // Earlier servers name the user only for a known account, whose region is
  // then a real one.
  const namesUser = typeof lookup.userId === 'string' && lookup.userId !== '';
  if (regionId === 'unknown' && lookup.continueLocally !== false && lookup.ownedElsewhere !== true && !namesUser) {
    return undefined;
  }
  return regionId;
}

/**
 * Whether a lookup answer has the fields every server sends: `authority` and
 * `continueLocally` (gateway answers carry no `regionId`).
 */
function isLookupAnswer(data: unknown): boolean {
  return data !== null
    && typeof data === 'object'
    && typeof (data as { authority?: unknown }).authority === 'string'
    && typeof (data as { continueLocally?: unknown }).continueLocally === 'boolean';
}

async function saveRegion(
  storage: AuthFnRegionStorage,
  cacheTtlMs: number,
  options: AuthFnRegionalClientOptions,
  region: AuthFnCachedRegion,
  fromRegionId?: string
): Promise<void> {
  const value = {
    ...region,
    cachedAt: Date.now(),
    expiresAt: Date.now() + cacheTtlMs
  };
  await storage.set(region.identifier, value);
  options.onRegionChanged?.({
    identifier: region.identifier,
    fromRegionId,
    toRegionId: region.regionId,
    authority: region.authority
  });
}

function regionFromMismatch(
  identifier: string,
  response: unknown,
  cacheTtlMs: number
): AuthFnCachedRegion | null {
  if (!response || typeof response !== 'object') {
    return null;
  }

  const envelope = response as AuthFnErrorEnvelope;
  if (envelope.ok !== false || envelope.error.code !== 'AUTHFN_REGION_MISMATCH') {
    return null;
  }

  const details = envelope.error.details ?? {};
  const regionId = typeof details.regionId === 'string' ? details.regionId : undefined;
  const authority = typeof details.authority === 'string'
    ? details.authority
    : typeof details.redirectTo === 'string'
      ? details.redirectTo
      : undefined;
  if (!regionId || !authority) {
    return null;
  }

  return {
    identifier,
    regionId,
    authority,
    domain: typeof details.domain === 'string' ? details.domain : undefined,
    cachedAt: Date.now(),
    expiresAt: Date.now() + cacheTtlMs
  };
}

function successEmailPreparation(
  data: AuthFnRegionalEmailAuthPreparation,
  requestId = 'authfn-regional-client'
) {
  return {
    ok: true as const,
    data,
    requestId
  };
}

function accountExistsError(
  identifier: string,
  lookup: {
    userId?: string;
    regionId: string;
    authority: string;
    domain?: string;
    continueLocally: boolean;
    redirectTo?: string;
  },
  requestId: string
): AuthFnErrorEnvelope {
  return {
    ok: false,
    error: {
      code: 'AUTHFN_ACCOUNT_ALREADY_EXISTS',
      message: 'Account already exists. Please sign in instead.',
      retryable: false,
      details: {
        identifier,
        userId: lookup.userId,
        regionId: lookup.regionId,
        authority: lookup.authority,
        domain: lookup.domain,
        redirectTo: lookup.redirectTo ?? lookup.authority,
        continueLocally: lookup.continueLocally
      }
    },
    requestId
  };
}

function normalizeIdentifier(identifier: string): string {
  return identifier.trim().toLowerCase();
}
