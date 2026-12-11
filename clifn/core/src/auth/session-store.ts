import { hkdfSync, randomUUID } from "node:crypto";
import { createCredentialStore, MissingProfileError, type CredentialProfile } from "../credentials.js";
import type { StoreAppPathsOptions } from "../store-options.js";
import {
  CliAuthError, isBearer, isOpaqueCredential, isScopes, monotonicMilliseconds, requireObject, type OAuthClient,
  type OAuthCredentials, type OAuthTokens,
} from "./oauth.js";
import { joinNativeValue, nativeKey, nativeShardKey, nativeShardKeys, splitNativeValue } from "./native-value.js";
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
  /** Its native shards are being written: the cleanup retry deletes them unless the value is complete. */
  writing?: true;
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

/** Whether a value stays in the private file: a file value that fits the shard limit was put there
 * because the keychain was unavailable, while an oversized one says nothing about the keychain. */
function keepsFile(profile?: CredentialProfile): boolean {
  return profile?.backend === fileBackend && !!splitNativeValue(Buffer.from(profile.key, "base64url").toString("utf8"));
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
        (entry.writing === undefined || entry.writing === true) &&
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

/** The system keychain adapter. Exported for tests only; the package exports map does not include it. */
export async function systemKeychain(): Promise<CliAuthKeychain | undefined> {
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
  let reportedOversize = false;

  /** The native entries of a value, or undefined when it exceeds the shard limit and goes to the file. */
  function nativeEntries(value: string): string[] | undefined {
    const entries = splitNativeValue(value);
    if (!entries && !reportedOversize) {
      reportedOversize = true;
      process.stderr.write("The OAuth session is too large for the system keychain; it is stored in the private credential file.\n");
    }
    return entries;
  }

  /** Write every entry of a value, the header first, so cleanup can find the shards of a partial write. */
  async function writeNative(backend: CliAuthKeychain, key: string, entries: string[]): Promise<void> {
    for (const [index, entry] of entries.entries()) await backend.set(service, nativeShardKey(key, index), entry);
  }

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

  async function deleteShard(key: string): Promise<boolean> {
    try {
      await useKeychain((backend) => backend.delete(service, key));
      return true;
    } catch {
      return keychainEntryMissing(key);
    }
  }

  /** Delete a value's later shards, then its first entry. A failure keeps the key for a later retry. */
  async function deleteKeychainEntry(key: string): Promise<boolean> {
    for (const shard of nativeShardKeys(key).reverse()) {
      if (!await deleteShard(shard)) return false;
    }
    return true;
  }

  /** Settle a staged write that stopped between shards: keep a complete value for revocation, or
   * delete the partial one so the entry reads as missing. Returns whether it is settled. */
  async function settleWrite(key: string): Promise<boolean> {
    try {
      if (await readNative(key) !== undefined) return true;
    } catch {
      return false;
    }
    return deleteKeychainEntry(key);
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
    let settled = false;
    let unsettled = false;
    for (const entry of state.pending.filter(({ writing, profile }) => writing && profile.backend === keychainBackend)) {
      if (await settleWrite(entry.profile.key)) {
        delete entry.writing;
        settled = true;
      } else unsettled = true;
    }
    if (settled || retiredKeys.length < state.retiredKeys.length) {
      try {
        await writeState({ ...state, retiredKeys });
      } catch {
        // If recording progress fails, the old list is safe to retry.
        reportCleanup(cleanupWarning());
        return;
      }
    }
    if (retiredKeys.length || unsettled) reportCleanup(cleanupWarning());
  }

  async function readValue<T>(profile: CredentialProfile, parse: (value: string) => T): Promise<T | undefined> {
    if (profile.backend === fileBackend) return parse(Buffer.from(profile.key, "base64url").toString("utf8"));
    const value = await readNative(profile.key);
    if (value === undefined) return;
    try {
      return parse(value);
    } catch {
      // As before sharding, a native value that does not parse reads as an unreadable keychain entry.
      throw new KeychainAccessError();
    }
  }

  /** A native value, or undefined when it is missing. A missing shard, a wrong count or a changed
   * value reads as a missing entry, never as part of a value. */
  function readNative(key: string): Promise<string | undefined> {
    return useKeychain(async (backend) => {
      const [first, ...rest] = nativeShardKeys(key);
      const entries = [await backend.get(service, first)];
      if (entries[0] === null) return undefined;
      for (const shard of rest) entries.push(await backend.get(service, shard));
      return joinNativeValue(entries);
    });
  }

  /** A value that stays in the private file. An oversized one is still reported when a keychain is available. */
  async function keptFileProfile(value: string): Promise<CredentialProfile> {
    if (await resolveKeychain()) nativeEntries(value);
    return fileProfile(value);
  }

  /** Store a value under a fresh native key, journaled for cleanup until the caller's state write
   * switches to it, or in the private file when the keychain cannot hold it. A key whose write
   * failed stays in the state's retired keys. */
  async function freshProfile(state: StoredProfile, value: string): Promise<CredentialProfile> {
    const backend = await resolveKeychain();
    const entries = backend && nativeEntries(value);
    const key = entries && nativeKey(randomUUID(), entries.length);
    if (backend && entries && key && await keychainEntryMissing(key)) {
      const journal = readState();
      journal.retiredKeys.push(key);
      await writeState(journal);
      try {
        await writeNative(backend, key, entries);
        return { backend: keychainBackend, key };
      } catch {
        // The cleanup retry deletes the shards written so far.
        state.retiredKeys.push(key);
      }
    }
    return fileProfile(value);
  }

  function stagedGrant(state: StoredProfile, id: string): StagedGrant {
    const entry = state.pending.find((candidate) => candidate.id === id);
    if (!entry) throw storeError();
    return entry;
  }

  /** Write an entry's value under a fresh key, then commit the state that switches to it. */
  async function writeEntry(state: StoredProfile, entry: StagedGrant, value: CleanupGrant): Promise<void> {
    const encoded = JSON.stringify(value);
    const profile = keepsFile(entry.profile) ? await keptFileProfile(encoded) : await freshProfile(state, encoded);
    // The previous value stays readable until the new one commits.
    retire(state, entry.profile);
    // The new value is complete; a partial previous write is deleted with its retired key.
    entry.profile = profile;
    delete entry.writing;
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
    const useFile = preserveBackend && keepsFile(state.active);
    const available = await resolveKeychain();
    const entries = available && nativeEntries(value);
    const backend = useFile ? undefined : available;
    const id = randomUUID();
    const bearer = retained ?? payloadIdentity(grant);
    const flags = { ...retained && { retained: true as const }, ...bearer && { bearer } };
    const key = entries && nativeKey(id, entries.length);
    if (backend && entries && key && await keychainEntryMissing(key)) {
      // The journal records the grant before its value; a value written in several steps is marked until complete.
      const entry: StagedGrant = {
        id, profile: { backend: keychainBackend, key }, ...flags, ...entries.length > 1 && { writing: true as const },
      };
      state.pending.push(entry);
      await writeState(state);
      try {
        await writeNative(backend, key, entries);
        if (!entry.writing) return id;
        delete entry.writing;
        // If this write fails, the cleanup retry finds the value complete and keeps it.
        await writeState(state).catch(() => undefined);
        return id;
      } catch {
        retire(state, entry.profile);
        entry.profile = fileProfile(value);
        delete entry.writing;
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
    /** Replace the session: a keychain session is written under a fresh key before the pointer
     * switches to it, and the cleanup retry deletes the previous key. The new session is stored
     * before the old pointer is dropped, so in particular a completed rotation cannot be replayed. */
    async update(profile: CredentialProfile, session: Session): Promise<CredentialProfile> {
      const value = JSON.stringify(session);
      const state = readState();
      const next = keepsFile(profile) ? await keptFileProfile(value) : await freshProfile(state, value);
      retire(state, state.active);
      await writeState({ ...state, active: next });
      return next;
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
