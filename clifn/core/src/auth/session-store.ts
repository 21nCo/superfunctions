import { randomUUID } from "node:crypto";
import { createCredentialStore, MissingProfileError, type CredentialProfile } from "../credentials.js";
import type { StoreAppPathsOptions } from "../store-options.js";
import { CliAuthError, isBearer, isOpaqueCredential, isScopes, requireObject, type OAuthClient, type OAuthTokens } from "./oauth.js";
import { hasCode, retryWhileLocked, storeError, withSessionLock } from "./session-lock.js";

const profileName = "clifn-oauth";
const fileBackend = "clifn-oauth-file-base64-v1";
const keychainBackend = "clifn-oauth-keychain-v1";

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

export type ReportCleanup = (warning?: CliAuthError) => void;

function fileProfile(value: string): CredentialProfile {
  return { backend: fileBackend, key: Buffer.from(value, "utf8").toString("base64url") };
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

  async function write(profile?: CredentialProfile): Promise<void> {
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
  }

  function readProfile(): CredentialProfile | undefined {
    let profile: CredentialProfile;
    try {
      profile = credentials.getProfile(profileName);
    } catch (error) {
      if (error instanceof MissingProfileError) return;
      throw storeError();
    }
    if (profile.backend === fileBackend || profile.backend === keychainBackend) return profile;
    throw new CliAuthError("credential_profile_conflict", 'The "clifn-oauth" profile is reserved for CLI OAuth.');
  }

  function isCurrentProfile(profile: CredentialProfile): boolean {
    try {
      const current = readProfile();
      return current?.backend === profile.backend && current.key === profile.key;
    } catch {
      return false;
    }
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

  async function deleteKeychainEntry(profile?: CredentialProfile, unconfirmedWrite = false): Promise<CliAuthError | undefined> {
    if (profile?.backend !== keychainBackend) return;
    try {
      await useKeychain((backend) => backend.delete(service, profile.key));
    } catch {
      if (unconfirmedWrite) {
        const value = await useKeychain((backend) => backend.get(service, profile.key)).catch(() => null);
        if (value === null) return;
      }
      return new CliAuthError("keychain_cleanup_incomplete", `The native keychain entry under ${service} may still hold OAuth credentials.`);
    }
  }

  return {
    // CLI-13 locks individual file mutations. OAuth also serializes the
    // complete transaction, including keychain and remote grant operations.
    lock: <T>(operation: () => Promise<T>) => withSessionLock(`${credentials.path}.oauth.lock`, operation),
    checkProfile() { readProfile(); },
    async load() {
      const profile = readProfile();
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
    async replace(session: Session, reportCleanup: ReportCleanup, { forceFile = false, preserveBackend = false } = {}) {
      const previous = readProfile();
      const value = JSON.stringify(session);
      const useFile = forceFile || (preserveBackend && previous?.backend === fileBackend);
      const backend = useFile ? undefined : await resolveKeychain();
      let profile = fileProfile(value);
      if (backend) {
        const key = randomUUID();
        const pointer = { backend: keychainBackend, key };
        try {
          await backend.set(service, key, value);
          profile = pointer;
        } catch {
          reportCleanup(await deleteKeychainEntry(pointer, true));
        }
      }
      try {
        await write(profile);
      } catch (error) {
        // A file-lock release can fail after the atomic pointer write has committed.
        if (!isCurrentProfile(profile)) {
          reportCleanup(await deleteKeychainEntry(profile));
          throw error;
        }
      }
      reportCleanup(await deleteKeychainEntry(previous));
    },
    async update(profile: CredentialProfile, session: Session, reportCleanup: ReportCleanup): Promise<CredentialProfile> {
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
      await write(fallback);
      reportCleanup(await deleteKeychainEntry(profile));
      return fallback;
    },
    async clear() {
      const profile = readProfile();
      if (!profile) return;
      await write();
      return deleteKeychainEntry(profile);
    },
  };
}
