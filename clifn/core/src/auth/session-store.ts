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
  /** The non-secret identity of the access token the entry holds; for a retained record, its key. */
  bearer?: RetainedBearer;
}

export interface RetainedBearer {
  issuer: string;
  clientId: string;
  hash: string;
  length: number;
  expiryTick?: number;
}

const hashPattern = /^[A-Za-z0-9_-]{43}$/u;

/** A non-secret identity of a high-entropy bearer, derived with HKDF-SHA256 (RFC 5869). Bearers are
 * issuer-generated random values, not passwords, and output screening derives one per text window. */
export function tokenHash(token: string): string {
  return Buffer.from(hkdfSync("sha256", token, "", "clifn-oauth-bearer-identity", 32)).toString("base64url");
}

function isRetainedBearer(value: unknown): value is RetainedBearer {
  const { issuer, clientId, hash, length, expiryTick } = requireObject(value);
  return typeof issuer === "string" && typeof clientId === "string" && typeof hash === "string" && hashPattern.test(hash) &&
    Number.isSafeInteger(length) && Number(length) > 0 && (expiryTick === undefined || Number.isSafeInteger(expiryTick));
}

/** A bearer's non-secret journal identity. */
export function bearerIdentity({ issuer, clientId, accessToken, accessExpiryTick }: CleanupBearer): RetainedBearer {
  return { issuer, clientId, hash: tokenHash(accessToken), length: accessToken.length, expiryTick: accessExpiryTick };
}

/** The identity of a bearer the value holds, keeping the current one while the value still holds it. */
function payloadIdentity(value: CleanupGrant, current?: RetainedBearer): RetainedBearer | undefined {
  const { accessToken } = value;
  const held = [...accessToken ? [{ ...value, accessToken }] : [], ...value.cleanupBearers ?? []].map(bearerIdentity);
  return held.find((bearer) => sameIdentity(bearer, current)) ?? held[0];
}

function sameIdentity(a?: RetainedBearer, b?: RetainedBearer): boolean {
  return !!a && !!b && a.issuer === b.issuer && a.clientId === b.clientId && a.hash === b.hash;
}

/** The later of two deadlines, where an unknown deadline lasts until logout. */
function laterTick(a?: number, b?: number): number | undefined {
  return a === undefined || b === undefined ? undefined : Math.max(a, b);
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

  /** Overwrite an entry's value, then commit the state with it. */
  async function writeEntry(state: StoredProfile, entry: StagedGrant, value: CleanupGrant): Promise<void> {
    const encoded = JSON.stringify(value);
    try {
      if (entry.profile.backend !== keychainBackend) throw storeError();
      await useKeychain((backend) => backend.set(service, entry.profile.key, encoded));
    } catch {
      // A private file copy supersedes the native entry only after it commits.
      retire(state, entry.profile);
      entry.profile = fileProfile(encoded);
    }
    await writeState(state);
  }

  async function saveStaged(id: string, value?: CleanupGrant): Promise<void> {
    const state = readState();
    const entry = stagedGrant(state, id);
    if (!value) {
      retire(state, entry.profile);
      state.pending = state.pending.filter((candidate) => candidate !== entry);
      return writeState(state);
    }
    // A cleanup entry's identity always describes its current payload; a record keeps its key.
    if (!entry.retained) {
      entry.bearer = payloadIdentity(value, entry.bearer);
      if (!entry.bearer) delete entry.bearer;
    }
    await writeEntry(state, entry, value);
  }

  async function stageGrant(grant: CleanupGrant, preserveBackend: boolean, retained?: RetainedBearer): Promise<string> {
    const state = readState();
    const value = JSON.stringify(grant);
    const useFile = preserveBackend && state.active?.backend === fileBackend;
    const backend = useFile ? undefined : await resolveKeychain();
    const id = randomUUID();
    const bearer = retained ?? payloadIdentity(grant);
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
    /** Journal a grant for cleanup, with the identity of the access token it holds. */
    stage(grant: CleanupGrant, { preserveBackend = false } = {}) {
      return stageGrant(grant, preserveBackend);
    },
    /** Upsert the one record of a retained bearer, keyed by issuer, client and token hash: one
     * state write keeps the later deadline (unknown: until logout) and the value is rewritten with
     * the same bearer. An expired bearer needs no record. */
    async retain(bearer: CleanupBearer, { preserveBackend = false } = {}) {
      const state = readState();
      // A journaled copy of the bearer, such as an interrupted reissue, may outlive this deadline.
      const key = state.pending.reduce((saved, { bearer: copy }) => sameIdentity(copy, saved)
        ? { ...saved, expiryTick: laterTick(saved.expiryTick, copy?.expiryTick) } : saved, bearerIdentity(bearer));
      if (key.expiryTick !== undefined && key.expiryTick <= monotonicMilliseconds()) return;
      const record = state.pending.find((entry) => entry.retained && sameIdentity(entry.bearer, key));
      const { issuer, clientId, accessToken } = bearer;
      const value = { issuer, clientId, cleanupBearers: [{ issuer, clientId, accessToken, accessExpiryTick: key.expiryTick }] };
      if (!record) {
        await stageGrant(value, preserveBackend, key);
        return;
      }
      record.bearer = key;
      await writeEntry(state, record, value);
    },
    /** One write installs the grant and updates retained records: each takes the later deadline of
     * any journaled copy of its bearer, expired ones are pruned, and release turns the replaced
     * grant's records into ordinary cleanup. */
    async install(id: string, { retainPrevious = false, release = false, signal }: {
      retainPrevious?: boolean;
      release?: boolean;
      signal?: AbortSignal;
    } = {}) {
      const state = readState();
      const entry = stagedGrant(state, id);
      const previous = retainPrevious && state.active ? retiredGrant(state.active) : undefined;
      const now = monotonicMilliseconds();
      for (const record of state.pending) {
        if (!record.retained || !record.bearer) continue;
        for (const { bearer } of state.pending.filter((other) => other !== record && sameIdentity(other.bearer, record.bearer))) {
          record.bearer = { ...record.bearer, expiryTick: laterTick(record.bearer.expiryTick, bearer?.expiryTick) };
        }
      }
      state.pending = state.pending.filter((candidate) => {
        const tick = candidate.bearer?.expiryTick;
        // Released records are swept, not pruned, since a failed exchange may have renewed them.
        if (!release && candidate.retained && tick !== undefined && tick <= now) retire(state, candidate.profile);
        else if (candidate !== entry) return true;
        return false;
      });
      if (release) for (const candidate of state.pending) delete candidate.retained;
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
