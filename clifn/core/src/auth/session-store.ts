import { randomUUID } from "node:crypto";
import { createCredentialStore, MissingProfileError, type CredentialProfile } from "../credentials.js";
import type { StoreAppPathsOptions } from "../store-options.js";
import { CliAuthError, isBearer, isOpaqueCredential, isScopes, requireObject, type OAuthClient, type OAuthTokens } from "./oauth.js";
import { hasCode, retryWhileLocked, storeError, withSessionLock } from "./session-lock.js";

const profileName = "clifn-oauth";
const fileBackend = "clifn-oauth-file-base64-v1";
const keychainBackend = "clifn-oauth-keychain-v1";
const cleanupBackend = "clifn-oauth-keychain-cleanup-v1";

interface StoredProfile {
  active?: CredentialProfile;
  retiredKeys: string[];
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
    const { active, retiredKeys } = requireObject(JSON.parse(Buffer.from(key, "base64url").toString("utf8")));
    if (active !== undefined && !isActiveProfile(active)) throw storeError();
    if (Array.isArray(retiredKeys) && retiredKeys.every((entry): entry is string =>
      typeof entry === "string" && entry.length > 0 &&
      (active?.backend !== keychainBackend || active.key !== entry))) {
      return { active, retiredKeys: [...new Set(retiredKeys)] };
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

function storedSession(value: string): Session {
  try {
    const data = requireObject(JSON.parse(value));
    const {
      issuer, clientId, resource, accessToken, refreshToken, refreshAfter, scopes, account,
      previousAccessTokenHash, refreshPending, pendingAccessToken, cleanupBearers,
    } = data;
    if (typeof issuer === "string" && typeof clientId === "string" &&
        (resource === undefined || typeof resource === "string") && isBearer(accessToken) &&
        (refreshToken === undefined || isOpaqueCredential(refreshToken)) &&
        typeof refreshAfter === "number" && Number.isFinite(refreshAfter) &&
        isScopes(scopes) && (account === null || typeof account === "string") &&
        (previousAccessTokenHash === undefined ||
          (typeof previousAccessTokenHash === "string" && /^[A-Za-z0-9_-]{43}$/u.test(previousAccessTokenHash))) &&
        (refreshPending === undefined || refreshPending === true) &&
        (pendingAccessToken === undefined || (refreshPending === true && isBearer(pendingAccessToken))) &&
        (cleanupBearers === undefined || (Array.isArray(cleanupBearers) && cleanupBearers.every((bearer) => {
          const entry = requireObject(bearer);
          return typeof entry.issuer === "string" && typeof entry.clientId === "string" && isBearer(entry.accessToken);
        })))) {
      const retained = pendingAccessToken === undefined
        ? cleanupBearers
        : [...(cleanupBearers ?? []), { issuer, clientId, accessToken: pendingAccessToken }];
      return {
        issuer, clientId, resource, accessToken, refreshToken, refreshAfter, scopes, account,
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

  async function writeState({ active, retiredKeys }: StoredProfile): Promise<void> {
    const profile = retiredKeys.length ? {
      backend: cleanupBackend,
      key: Buffer.from(JSON.stringify({ active, retiredKeys }), "utf8").toString("base64url"),
    } : active;
    try {
      await retryWhileLocked(`${credentials.path}.lock`, () => {
        try {
          if (profile) credentials.setProfile(profileName, profile);
          else credentials.removeProfile(profileName);
          return true;
        } catch (error) {
          if (!(error instanceof Error && error.message === "CLIFN_CREDENTIAL_STORE_BUSY" &&
            hasCode(error.cause, "EEXIST"))) throw error;
        }
      });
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
    if (!profile || isActiveProfile(profile)) return { active: profile, retiredKeys: [] };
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

  async function switchActive(previous: StoredProfile, active?: CredentialProfile): Promise<void> {
    const retiredKeys = new Set(previous.retiredKeys);
    if (previous.active?.backend === keychainBackend) retiredKeys.add(previous.active.key);
    if (active?.backend === keychainBackend) retiredKeys.delete(active.key);
    await writeState({ active, retiredKeys: [...retiredKeys] });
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
        await writeState({ active: state.active, retiredKeys });
      } catch {
        // If recording progress fails, the old list is safe to retry.
        reportCleanup(cleanupWarning());
        return;
      }
    }
    if (retiredKeys.length) reportCleanup(cleanupWarning());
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
      if (profile.backend === fileBackend) {
        return { profile, session: storedSession(Buffer.from(profile.key, "base64url").toString("utf8")) };
      }
      const session = await useKeychain(async (backend) => {
        const value = await backend.get(service, profile.key);
        return value === null ? undefined : storedSession(value);
      });
      // Keep the pointer until login or logout can report incomplete revocation.
      if (!session) throw new KeychainAccessError(true);
      return { profile, session };
    },
    async replace(session: Session, { forceFile = false, preserveBackend = false } = {}) {
      const previous = readState();
      const value = JSON.stringify(session);
      const useFile = forceFile || (preserveBackend && previous.active?.backend === fileBackend);
      const backend = useFile ? undefined : await resolveKeychain();
      let profile = fileProfile(value);
      const key = randomUUID();
      if (backend && await keychainEntryMissing(key)) {
        // Journal the candidate before calling the keychain. A failed set or
        // an interrupted pointer switch can leave the candidate in the keychain.
        previous.retiredKeys.push(key);
        await writeState(previous);
        try {
          await backend.set(service, key, value);
          profile = { backend: keychainBackend, key };
        } catch {
          // Keep the candidate in the retirement list and install the file session.
        }
      }
      await switchActive(previous, profile);
    },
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
      await switchActive(readState(), fallback);
      return fallback;
    },
    async clear() {
      const state = readState();
      if (state.active) await switchActive(state);
    },
  };
}
