import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCredentialStore, MissingProfileError, type CredentialProfile } from "../credentials.js";
import type { StoreAppPathsOptions } from "../store-options.js";
import { CliAuthError, isBearer, isOpaqueCredential, isScopes, requireObject, type OAuthClient, type OAuthTokens } from "./oauth.js";

const profileName = "clifn-oauth";
const fileBackend = "clifn-oauth-file-v1";
const keychainBackend = "clifn-oauth-keychain-v1";
const lockWaitMs = 60_000;

export interface CliAuthKeychain {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, value: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
}

export interface Session extends OAuthClient, OAuthTokens {
  account: string | null;
  refreshPending?: true;
}

function storeError(): CliAuthError {
  return new CliAuthError("credential_store_error", "Could not read or write the CLI OAuth credentials.");
}

function storedSession(value: string): Session {
  try {
    const data = requireObject(JSON.parse(value));
    const { issuer, clientId, resource, accessToken, refreshToken, refreshAfter, scopes, account, refreshPending } = data;
    if (typeof issuer === "string" && typeof clientId === "string" &&
        (resource === undefined || typeof resource === "string") && isBearer(accessToken) &&
        (refreshToken === undefined || isOpaqueCredential(refreshToken)) &&
        typeof refreshAfter === "number" && Number.isFinite(refreshAfter) &&
        isScopes(scopes) && (account === null || typeof account === "string") &&
        (refreshPending === undefined || refreshPending === true)) {
      return { issuer, clientId, resource, accessToken, refreshToken, refreshAfter, scopes, account, refreshPending };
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

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function retryWhileLocked<T>(operation: () => T, isBusy: (error: unknown) => boolean): Promise<T> {
  const deadline = performance.now() + lockWaitMs;
  while (true) {
    try {
      return operation();
    } catch (error) {
      if (!isBusy(error)) throw storeError();
      if (performance.now() >= deadline) {
        throw new CliAuthError("credential_store_busy", "Another process holds the CLI credential lock.");
      }
      await delay(50);
    }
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

  // CLI-13 protects individual file mutations. This lock protects an entire
  // OAuth transaction, including its keychain and remote grant operations.
  // A process killed while holding this lock leaves it in place. Reclaiming it
  // on a timer could let two processes spend the same rotating credential.
  async function lock<T>(operation: () => Promise<T>): Promise<T> {
    const path = `${credentials.path}.oauth.lock`;
    const fd = await retryWhileLocked(() => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      return openSync(path, "wx", 0o600);
    }, (error) => hasCode(error, "EEXIST"));
    try {
      return await operation();
    } finally {
      try {
        closeSync(fd);
        unlinkSync(path);
      } catch {
        throw storeError();
      }
    }
  }

  async function write(profile?: CredentialProfile): Promise<void> {
    await retryWhileLocked(() => {
      if (profile) credentials.setProfile(profileName, profile);
      else credentials.removeProfile(profileName);
    }, (error) => error instanceof Error && error.message === "CLIFN_CREDENTIAL_STORE_BUSY" &&
      hasCode(error.cause, "EEXIST"));
  }

  function readProfile(): CredentialProfile | undefined {
    try {
      const profile = credentials.getProfile(profileName);
      if (profile.backend === fileBackend || profile.backend === keychainBackend) return profile;
    } catch (error) {
      if (error instanceof MissingProfileError) return;
    }
    throw storeError();
  }

  async function useKeychain<T>(operation: (backend: CliAuthKeychain) => Promise<T>): Promise<T> {
    try {
      const backend = await resolveKeychain();
      if (backend) return await operation(backend);
    } catch {
      // Native error descriptions can include credential data.
    }
    throw new CliAuthError("keychain_error", "Could not access the CLI OAuth credential in the system keychain.");
  }

  return {
    lock,
    async load() {
      const profile = readProfile();
      if (!profile) return;
      const value = profile.backend === fileBackend ? profile.key :
        await useKeychain((backend) => backend.get(service, profile.key));
      if (value === null) {
        await write();
        return;
      }
      return { profile, session: storedSession(value) };
    },
    async replace(session: Session) {
      const previous = readProfile();
      const value = JSON.stringify(session);
      const backend = await resolveKeychain();
      let profile = { backend: fileBackend, key: value };
      if (backend) {
        const key = randomUUID();
        try {
          await backend.set(service, key, value);
          profile = { backend: keychainBackend, key };
        } catch {
          await backend.delete(service, key).catch(() => undefined);
        }
      }
      try {
        await write(profile);
      } catch (error) {
        if (backend && profile.backend === keychainBackend) await backend.delete(service, profile.key).catch(() => undefined);
        throw error;
      }
      if (backend && previous?.backend === keychainBackend) await backend.delete(service, previous.key).catch(() => undefined);
    },
    async update(profile: CredentialProfile, session: Session) {
      const value = JSON.stringify(session);
      if (profile.backend === fileBackend) await write({ backend: fileBackend, key: value });
      else await useKeychain((backend) => backend.set(service, profile.key, value));
    },
    async clear(profile: CredentialProfile) {
      if (profile.backend === keychainBackend) await useKeychain((backend) => backend.delete(service, profile.key));
      await write();
    },
  };
}
