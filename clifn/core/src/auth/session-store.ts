import { hkdfSync, randomUUID } from "node:crypto";
import { createCredentialStore, MissingProfileError, type CredentialProfile } from "../credentials.js";
import type { StoreAppPathsOptions } from "../store-options.js";
import {
  CliAuthError, isBearer, isOpaqueCredential, isScopes, monotonicMilliseconds, requireObject, type OAuthClient,
  type OAuthCredentials, type OAuthTokens,
} from "./oauth.js";
import { hasCode, retryWhileLocked, storeError, withSessionLock } from "./session-lock.js";

const profileName = "clifn-oauth";
const fileBackend = "clifn-oauth-file-base64-v1";
const keychainBackend = "clifn-oauth-keychain-v1";
const cleanupBackend = "clifn-oauth-keychain-cleanup-v1";

interface StoredProfile {
  active?: CredentialProfile;
  retiredKeys: string[];
  pending: StagedGrant[];
}

interface StagedGrant {
  id: string;
  profile: CredentialProfile;
  wasActive?: true;
  /** A superseded bearer of the installed grant, revoked only at logout or once the grant ends. */
  retained?: true;
  /** Its non-secret identity, kept while the entry exists so no decision depends on a native read. */
  bearer?: RetainedBearer;
}

export interface RetainedBearer {
  issuer: string;
  clientId: string;
  hash: string;
  length: number;
  expiryTick?: number;
  /** For a staged exchange, the identity of its refresh token, so a grant that ends can find it. */
  grant?: string;
}

const hashPattern = /^[A-Za-z0-9_-]{43}$/u;

/** A non-secret identity of a high-entropy bearer, derived with HKDF-SHA256 (RFC 5869). Bearers are
 * issuer-generated random values, not passwords, and output screening derives one per text window. */
export function tokenHash(token: string): string {
  return Buffer.from(hkdfSync("sha256", token, "", "clifn-oauth-bearer-identity", 32)).toString("base64url");
}

function isRetainedBearer(value: unknown): value is RetainedBearer {
  const { issuer, clientId, hash, length, expiryTick, grant } = requireObject(value);
  return typeof issuer === "string" && typeof clientId === "string" && typeof hash === "string" && hashPattern.test(hash) &&
    Number.isSafeInteger(length) && Number(length) > 0 && (expiryTick === undefined || Number.isSafeInteger(expiryTick)) &&
    (grant === undefined || (typeof grant === "string" && hashPattern.test(grant)));
}

export interface CliAuthKeychain {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, value: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
}

export interface CleanupBearer {
  issuer: string;
  clientId: string;
  accessToken: string;
  accessExpiryTick?: number;
}

export interface CleanupGrant extends Pick<OAuthClient, "issuer" | "clientId">, Partial<OAuthCredentials> {
  accessExpiryTick?: number;
  cleanupBearers?: CleanupBearer[];
}

export interface Session extends OAuthClient, OAuthTokens {
  account: string | null;
  previousAccessTokenHash?: string;
  refreshPending?: true;
  cleanupBearers?: CleanupBearer[];
}

export type ReportCleanup = (warning: CliAuthError) => void;

function fileProfile(value: string): CredentialProfile {
  return { backend: fileBackend, key: Buffer.from(value, "utf8").toString("base64url") };
}

function isActiveProfile(value: unknown): value is CredentialProfile & {
  backend: typeof fileBackend | typeof keychainBackend;
} {
  return value !== null && typeof value === "object" && "backend" in value && "key" in value &&
    (value.backend === fileBackend || value.backend === keychainBackend) && typeof value.key === "string";
}

function readCleanupProfile(key: string): StoredProfile {
  try {
    const { active, retiredKeys, pending = [] } = requireObject(JSON.parse(Buffer.from(key, "base64url").toString("utf8")));
    if (active !== undefined && !isActiveProfile(active)) throw storeError();
    if (!Array.isArray(pending) || !pending.every((value): value is StagedGrant => {
      const entry = requireObject(value);
      return typeof entry.id === "string" && isActiveProfile(entry.profile) &&
        (entry.wasActive === undefined || entry.wasActive === true) && (entry.bearer === undefined || isRetainedBearer(entry.bearer)) &&
        (entry.retained === undefined || (entry.retained === true && entry.bearer !== undefined));
    }) || new Set(pending.map(({ id }) => id)).size !== pending.length) throw storeError();
    const liveKeys = [active, ...pending.map(({ profile }) => profile)]
      .filter((profile) => profile?.backend === keychainBackend).map((profile) => profile?.key);
    if (new Set(liveKeys).size === liveKeys.length && Array.isArray(retiredKeys) && retiredKeys.every((entry): entry is string =>
      typeof entry === "string" && entry.length > 0 &&
      !liveKeys.includes(entry))) {
      return { active, retiredKeys: [...new Set(retiredKeys)], pending };
    }
  } catch {
    // Do not expose corrupt profile data in parse errors.
  }
  throw storeError();
}

export class KeychainAccessError extends CliAuthError {
  constructor(readonly entryMissing = false) {
    super("keychain_error", "Could not access the CLI OAuth credential in the system keychain.");
  }
}

function isCleanupBearers(value: unknown): value is CleanupBearer[] {
  return Array.isArray(value) && value.every((bearer) => {
    const entry = requireObject(bearer);
    return typeof entry.issuer === "string" && typeof entry.clientId === "string" && isBearer(entry.accessToken) &&
      (entry.accessExpiryTick === undefined || Number.isSafeInteger(entry.accessExpiryTick));
  });
}

function storedGrant(value: string): CleanupGrant {
  try {
    const {
      issuer, clientId, accessToken, accessExpiryTick, refreshToken, cleanupBearers, refreshPending, pendingAccessToken,
    } = requireObject(JSON.parse(value));
    if (typeof issuer === "string" && typeof clientId === "string" &&
        (accessToken === undefined || isBearer(accessToken)) &&
        (accessExpiryTick === undefined || Number.isSafeInteger(accessExpiryTick)) &&
        (refreshToken === undefined || isOpaqueCredential(refreshToken)) &&
        (pendingAccessToken === undefined || (refreshPending === true && isBearer(pendingAccessToken))) &&
        (cleanupBearers === undefined || isCleanupBearers(cleanupBearers))) {
      const retained = pendingAccessToken === undefined
        ? cleanupBearers
        : [...(cleanupBearers ?? []), { issuer, clientId, accessToken: pendingAccessToken }];
      return { issuer, clientId, accessToken, accessExpiryTick: accessExpiryTick as number | undefined, refreshToken, cleanupBearers: retained };
    }
  } catch {
    throw storeError();
  }
  throw storeError();
}

function retiredGrant(profile: CredentialProfile): StagedGrant {
  return { id: randomUUID(), profile, wasActive: true };
}

function storedSession(value: string): Session {
  try {
    const data = requireObject(JSON.parse(value));
    const {
      issuer, clientId, resource, accessToken, refreshToken, refreshAfter, accessExpiryTick, scopes, account,
      previousAccessTokenHash, refreshPending, pendingAccessToken, cleanupBearers,
    } = data;
    if (typeof issuer === "string" && typeof clientId === "string" &&
        (resource === undefined || typeof resource === "string") && isBearer(accessToken) &&
        (refreshToken === undefined || isOpaqueCredential(refreshToken)) &&
        typeof refreshAfter === "number" && Number.isFinite(refreshAfter) &&
        (accessExpiryTick === undefined || (typeof accessExpiryTick === "number" && Number.isSafeInteger(accessExpiryTick))) &&
        isScopes(scopes) && (account === null || typeof account === "string") &&
        (previousAccessTokenHash === undefined ||
          (typeof previousAccessTokenHash === "string" && hashPattern.test(previousAccessTokenHash))) &&
        (refreshPending === undefined || refreshPending === true) &&
        (pendingAccessToken === undefined || (refreshPending === true && isBearer(pendingAccessToken))) &&
        (cleanupBearers === undefined || isCleanupBearers(cleanupBearers))) {
      const retained = pendingAccessToken === undefined
        ? cleanupBearers
        : [...(cleanupBearers ?? []), { issuer, clientId, accessToken: pendingAccessToken }];
      return {
        issuer, clientId, resource, accessToken, refreshToken, refreshAfter, accessExpiryTick, scopes, account,
        previousAccessTokenHash, refreshPending, cleanupBearers: retained,
      };
    }
  } catch {
    // A corrupt JSON parser error can include the stored token.
  }
  throw storeError();
}

async function systemKeychain(): Promise<CliAuthKeychain | undefined> {
  if (!["darwin", "linux", "win32"].includes(process.platform)) return;
  try {
    const { AsyncEntry } = await import("@napi-rs/keyring");
    const entry = (service: string, account: string) => new AsyncEntry(service, account, {
      linux: { store: "secret-service" },
    });
    return {
      get: (service, account) => entry(service, account).getPassword(),
      set: (service, account, value) => entry(service, account).setPassword(value),
      delete: async (service, account) => { await entry(service, account).deletePassword(); },
    };
  } catch {
    return undefined;
  }
}

export function createSessionStore(
  appName: string,
  paths?: StoreAppPathsOptions,
  keychain?: CliAuthKeychain | false,
) {
  const credentials = createCredentialStore({ appName, env: paths?.env, homedir: paths?.homedir });
  const service = `clifn:${appName}`;
  let native: Promise<CliAuthKeychain | undefined> | undefined;
  const resolveKeychain = () => native ??= keychain === undefined ? systemKeychain() : Promise.resolve(keychain || undefined);
  const cleanupWarning = () => new CliAuthError(
    "keychain_cleanup_incomplete", `The native keychain entry under ${service} may still hold OAuth credentials.`,
  );

  async function writeState({ active, retiredKeys, pending }: StoredProfile, signal?: AbortSignal): Promise<void> {
    const profile = retiredKeys.length || pending.length ? {
      backend: cleanupBackend,
      key: Buffer.from(JSON.stringify({ active, retiredKeys, pending }), "utf8").toString("base64url"),
    } : active;
    try {
      const written = await retryWhileLocked(`${credentials.path}.lock`, () => {
        if (signal?.aborted) return false;
        try {
          if (profile) credentials.setProfile(profileName, profile);
          else credentials.removeProfile(profileName);
          return true;
        } catch (error) {
          if (!(error instanceof Error && error.message === "CLIFN_CREDENTIAL_STORE_BUSY" &&
            hasCode(error.cause, "EEXIST"))) throw error;
        }
      });
      if (!written) throw new CliAuthError("cancelled", "OAuth login cancelled.");
    } catch (error) {
      // File-lock release can fail after an atomic write has committed.
      if (!isCurrentProfile(profile)) throw error;
    }
  }

  function readProfile(): CredentialProfile | undefined {
    try {
      return credentials.getProfile(profileName);
    } catch (error) {
      if (error instanceof MissingProfileError) return;
      throw storeError();
    }
  }

  function readState(): StoredProfile {
    const profile = readProfile();
    if (!profile || isActiveProfile(profile)) return { active: profile, retiredKeys: [], pending: [] };
    if (profile.backend === cleanupBackend) return readCleanupProfile(profile.key);
    throw new CliAuthError("credential_profile_conflict", 'The "clifn-oauth" profile is reserved for CLI OAuth.');
  }

  function isCurrentProfile(profile?: CredentialProfile): boolean {
    try {
      const current = readProfile();
      return current?.backend === profile?.backend && current?.key === profile?.key;
    } catch {
      return false;
    }
  }

  function retire(state: StoredProfile, profile?: CredentialProfile): void {
    if (profile?.backend === keychainBackend) state.retiredKeys.push(profile.key);
  }

  async function useKeychain<T>(operation: (backend: CliAuthKeychain) => Promise<T>): Promise<T> {
    try {
      const backend = await resolveKeychain();
      if (backend) return await operation(backend);
    } catch {
      // Native error descriptions can include credential data.
    }
    throw new KeychainAccessError();
  }

  function keychainEntryMissing(key: string): Promise<boolean> {
    return useKeychain(async (backend) => (await backend.get(service, key)) === null).catch(() => false);
  }

  async function deleteKeychainEntry(key: string): Promise<boolean> {
    try {
      await useKeychain((backend) => backend.delete(service, key));
      return true;
    } catch {
      return keychainEntryMissing(key);
    }
  }

  async function retryKeychainCleanup(reportCleanup: ReportCleanup): Promise<void> {
    let state: StoredProfile;
    try {
      state = readState();
    } catch {
      // Do not replace the result of the auth operation with a cleanup read error.
      return;
    }
    const retiredKeys: string[] = [];
    for (const key of state.retiredKeys) {
      if (!await deleteKeychainEntry(key)) retiredKeys.push(key);
    }
    if (retiredKeys.length < state.retiredKeys.length) {
      try {
        await writeState({ ...state, retiredKeys });
      } catch {
        // If recording progress fails, the old list is safe to retry.
        reportCleanup(cleanupWarning());
        return;
      }
    }
    if (retiredKeys.length) reportCleanup(cleanupWarning());
  }

  async function readValue<T>(profile: CredentialProfile, parse: (value: string) => T): Promise<T | undefined> {
    if (profile.backend === fileBackend) return parse(Buffer.from(profile.key, "base64url").toString("utf8"));
    return useKeychain(async (backend) => {
      const value = await backend.get(service, profile.key);
      return value === null ? undefined : parse(value);
    });
  }

  function stagedGrant(state: StoredProfile, id: string): StagedGrant {
    const entry = state.pending.find((candidate) => candidate.id === id);
    if (!entry) throw storeError();
    return entry;
  }

  async function saveStaged(id: string, value?: CleanupGrant): Promise<void> {
    const state = readState();
    const entry = stagedGrant(state, id);
    if (value) {
      const encoded = JSON.stringify(value);
      if (entry.profile.backend === keychainBackend) {
        try {
          await useKeychain((backend) => backend.set(service, entry.profile.key, encoded));
          return;
        } catch {
          // A private file copy supersedes the native entry only after it commits.
        }
      }
      retire(state, entry.profile);
      entry.profile = fileProfile(encoded);
    } else {
      retire(state, entry.profile);
      state.pending = state.pending.filter((candidate) => candidate !== entry);
    }
    await writeState(state);
  }

  return {
    // CLI-13 locks individual file mutations. OAuth also serializes the
    // complete transaction, including keychain and remote grant operations.
    lock: <T>(operation: () => Promise<T>, reportCleanup: ReportCleanup) =>
      withSessionLock(`${credentials.path}.oauth.lock`, async () => {
        try {
          return await operation();
        } finally {
          await retryKeychainCleanup(reportCleanup);
        }
      }),
    checkProfile() { readState(); },
    async load() {
      const { active: profile } = readState();
      if (!profile) return;
      const session = await readValue(profile, storedSession);
      // Keep the pointer until login or logout can report incomplete revocation.
      if (!session) throw new KeychainAccessError(true);
      return { profile, session };
    },
    /** bearer journals the grant's access-token identity; retained also marks it as a retained bearer. */
    async stage(grant: CleanupGrant, { preserveBackend = false, retained, bearer = retained }: {
      preserveBackend?: boolean; retained?: RetainedBearer; bearer?: RetainedBearer;
    } = {}) {
      const state = readState();
      const value = JSON.stringify(grant);
      const useFile = preserveBackend && state.active?.backend === fileBackend;
      const backend = useFile ? undefined : await resolveKeychain();
      const id = randomUUID();
      const flags = { ...retained && { retained: true as const }, ...bearer && { bearer } };
      if (backend && await keychainEntryMissing(id)) {
        const entry: StagedGrant = { id, profile: { backend: keychainBackend, key: id }, ...flags };
        state.pending.push(entry);
        await writeState(state);
        try {
          await backend.set(service, id, value);
          return id;
        } catch {
          retire(state, entry.profile);
          entry.profile = fileProfile(value);
        }
      } else {
        state.pending.push({ id, profile: fileProfile(value), ...flags });
      }
      await writeState(state);
      return id;
    },
    /** One write installs the grant and updates retained bearers: expired records are pruned and
     * release turns the replaced grant's records into ordinary cleanup. A rotation moves staged
     * exchanges of the grant to its new refresh token identity. */
    async install(id: string, { retainPrevious = false, release = false, rotation, signal }: {
      retainPrevious?: boolean;
      release?: boolean;
      rotation?: { from: string; to: string };
      signal?: AbortSignal;
    } = {}) {
      const state = readState();
      const entry = stagedGrant(state, id);
      const previous = retainPrevious && state.active ? retiredGrant(state.active) : undefined;
      const now = monotonicMilliseconds();
      // Another entry holding the bearer may carry a later deadline: a sweep records it before
      // dropping that copy, so keep this record until then.
      const copied = ({ id, bearer }: StagedGrant) => state.pending.some((other) => other.id !== id && other.id !== entry.id &&
        !other.retained && other.bearer?.hash === bearer?.hash && other.bearer?.issuer === bearer?.issuer &&
        other.bearer?.clientId === bearer?.clientId);
      state.pending = state.pending.filter((candidate) => {
        const tick = candidate.bearer?.expiryTick;
        // Released records are swept, not pruned, since a failed exchange may have renewed them.
        if (!release && candidate.retained && tick !== undefined && tick <= now && !copied(candidate)) retire(state, candidate.profile);
        else if (candidate !== entry) return true;
        return false;
      });
      for (const candidate of state.pending) {
        if (release) delete candidate.retained;
        if (rotation && candidate.bearer?.grant === rotation.from) candidate.bearer.grant = rotation.to;
      }
      if (previous) state.pending.push(previous);
      else retire(state, state.active);
      state.active = entry.profile;
      await writeState(state, signal);
      return previous?.id;
    },
    async stageActive() {
      const state = readState();
      if (!state.active) return;
      const grant = retiredGrant(state.active);
      await writeState({ ...state, active: undefined, pending: [grant, ...state.pending] });
      return grant.id;
    },
    pendingIds(kind: "all" | "cleanup" = "all") {
      return readState().pending.filter(({ retained }) => kind === "all" || !retained).map(({ id }) => id);
    },
    /** Identities of the installed grant's retained bearers, or with all: true of every journaled bearer. */
    retainedBearers({ all = false } = {}) {
      return readState().pending.flatMap(({ id, retained, bearer }) => bearer && (all || retained) ? [{ id, ...bearer }] : []);
    },
    /** One write drops retained records that a committed later record replaces. */
    async dropRecords(ids: readonly string[]) {
      const state = readState();
      const superseded = state.pending.filter(({ id, retained }) => retained && ids.includes(id));
      if (!superseded.length) return;
      for (const { profile } of superseded) retire(state, profile);
      state.pending = state.pending.filter((candidate) => !superseded.includes(candidate));
      await writeState(state);
    },
    /** The grant has ended: one write turns its retained bearers into ordinary cleanup. */
    async releaseRetained() {
      const state = readState();
      if (!state.pending.some(({ retained }) => retained)) return;
      for (const entry of state.pending) delete entry.retained;
      await writeState(state);
    },
    readStaged(id: string) {
      const entry = stagedGrant(readState(), id);
      return readValue(entry.profile, storedGrant);
    },
    saveStaged,
    async update(profile: CredentialProfile, session: Session): Promise<CredentialProfile> {
      const value = JSON.stringify(session);
      if (profile.backend === keychainBackend) {
        try {
          await useKeychain((backend) => backend.set(service, profile.key, value));
          return profile;
        } catch {
          // Store the session before dropping its keychain pointer. In
          // particular, a completed rotation cannot be replayed.
        }
      }
      const fallback = fileProfile(value);
      const state = readState();
      retire(state, state.active);
      await writeState({ ...state, active: fallback });
      return fallback;
    },
    async clear({ pending = false } = {}) {
      const state = readState();
      if (!state.active && (!pending || !state.pending.length)) return;
      retire(state, state.active);
      if (pending) for (const { profile } of state.pending) retire(state, profile);
      await writeState({ ...state, active: undefined, pending: pending ? [] : state.pending });
    },
  };
}
