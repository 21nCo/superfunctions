import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliAuth, type CliAuthKeychain, type CliAuthOptions } from "../src/auth/index.js";
import { joinNativeValue, maxNativeShards, nativeKeyCount, nativeShardKey, nativeShardLength } from "../src/auth/native-value.js";
import { createSessionStore, KeychainAccessError } from "../src/auth/session-store.js";
import { createCredentialStore, type CredentialProfile } from "../src/credentials.js";
import { clientId, resource, startAuthProvider } from "./fixtures/auth-provider.js";
import { fileKeychain, windowsBlobBytes } from "./fixtures/file-keychain.mjs";

const fixture = fileURLToPath(new URL("./fixtures/file-keychain.mjs", import.meta.url));
// Low-entropy JWT-sized tokens; the repeated pattern also marks any token text in output.
const pattern = "abcdefg";
const largeToken = (name: string, length: number) => `test-${name}-`.padEnd(length, pattern);
const largeAccessToken = largeToken("large-access-token", 1500);
const largeRefreshToken = largeToken("large-refresh-token", 1500);
const rotatedAccessToken = largeToken("rotated-access-token", 2600);
const tokenText = pattern.repeat(3);
const tooLargeWarning = "The OAuth session is too large for the system keychain; it is stored in the private credential file.\n";

/** An in-memory native backend that refuses a value larger than one Windows credential. */
function memoryKeychain() {
  const entries = new Map<string, string>();
  const id = (service: string, account: string) => `${service}\n${account}`;
  const keychain: CliAuthKeychain = {
    get: async (service, account) => entries.get(id(service, account)) ?? null,
    async set(service, account, value) {
      if (Buffer.byteLength(value, "utf16le") > windowsBlobBytes) throw new Error("test-credential-too-large");
      entries.set(id(service, account), value);
    },
    delete: async (service, account) => { entries.delete(id(service, account)); },
  };
  const accounts = () => [...entries.keys()].map((key) => key.split("\n")[1]);
  return { entries, keychain, accounts, id };
}

/** The system keychain through the same module CLI-18 uses, recording each account it writes. */
async function systemKeychain() {
  const { AsyncEntry } = await import("@napi-rs/keyring");
  const entry = (service: string, account: string) => new AsyncEntry(service, account, { linux: { store: "secret-service" } });
  const written = new Set<string>();
  const keychain: CliAuthKeychain = {
    get: (service, account) => entry(service, account).getPassword(),
    async set(service, account, value) {
      written.add(account);
      await entry(service, account).setPassword(value);
    },
    delete: async (service, account) => { await entry(service, account).deletePassword(); },
  };
  return { keychain, written };
}

const backends = process.env.CLIFN_REQUIRE_SYSTEM_KEYCHAIN === "1" ? ["memory", "system"] as const : ["memory"] as const;

describe("OAuth sessions larger than one native credential value", () => {
  let provider: Awaited<ReturnType<typeof startAuthProvider>>;
  let homedir: string;
  let options: CliAuthOptions;

  beforeEach(async () => {
    provider = await startAuthProvider();
    provider.state.firstAccessToken = largeAccessToken;
    provider.state.firstRefreshToken = largeRefreshToken;
    homedir = mkdtempSync(join(tmpdir(), "clifn-native-value-"));
    options = {
      appName: clientId,
      paths: { homedir, env: {} },
      keychain: false,
      openBrowser: async (url) => { expect((await fetch(await provider.callbackFor(url))).status).toBe(200); },
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await provider.close();
    rmSync(homedir, { recursive: true, force: true });
  });

  const credentials = (appName = clientId) => createCredentialStore({ appName, homedir, env: {} });
  const store = (keychain: CliAuthKeychain, appName = clientId) => createSessionStore(appName, options.paths, keychain);

  async function login(overrides: Partial<CliAuthOptions>) {
    const auth = createCliAuth({ ...options, ...overrides });
    await auth.login({ issuer: provider.issuer, clientId, resource, scopes: ["memotron:read"], flow: "browser" });
    return auth;
  }

  /** The OAuth journal: the active profile, staged grants and keys awaiting cleanup. */
  function journal(appName = clientId): { active?: CredentialProfile; pending: { profile: CredentialProfile }[]; retiredKeys: string[] } {
    const profile = credentials(appName).getProfile("clifn-oauth");
    if (profile.backend !== "clifn-oauth-keychain-cleanup-v1") return { active: profile, pending: [], retiredKeys: [] };
    return JSON.parse(Buffer.from(profile.key, "base64url").toString("utf8"));
  }

  /** Every shard of the journal's native values, with nothing awaiting cleanup. */
  function liveShards() {
    const { active, pending, retiredKeys } = journal();
    expect(retiredKeys).toEqual([]);
    return [active, ...pending.map(({ profile }) => profile)].filter((profile) => profile?.backend === "clifn-oauth-keychain-v1")
      .flatMap((profile) => Array.from({ length: nativeKeyCount(profile!.key) }, (_, index) => nativeShardKey(profile!.key, index)))
      .sort();
  }

  /** The active session is sharded in the keychain, the file holds no token text, and it loads as stored. */
  async function expectShardedSession(keychain: CliAuthKeychain, accessToken: string, appName = clientId) {
    const file = credentials(appName);
    const { backend, key } = journal(appName).active!;
    expect(backend).toBe("clifn-oauth-keychain-v1");
    expect(readFileSync(file.path, "utf8")).not.toContain(tokenText);
    const service = `clifn:${appName}`;
    const entries = await Promise.all(Array.from({ length: nativeKeyCount(key) }, (_, index) =>
      keychain.get(service, nativeShardKey(key, index))));
    for (const entry of entries) expect(Buffer.byteLength(entry ?? "", "utf16le")).toBeLessThanOrEqual(windowsBlobBytes);
    const value = joinNativeValue(entries)!;
    expect(Buffer.byteLength(value, "utf8")).toBeGreaterThan(windowsBlobBytes);
    expect(entries.length).toBe(Math.ceil(value.length / nativeShardLength));
    const loaded = await store(keychain, appName).load();
    expect(loaded?.session).toEqual(JSON.parse(value));
    expect(loaded?.session).toMatchObject({ accessToken });
    return key;
  }

  it.each(backends)("keeps the session in the %s keychain through login, refresh and logout", async (kind) => {
    const appName = kind === "system" ? `test-clifn-${randomUUID()}` : clientId;
    const memory = memoryKeychain();
    const { keychain, written } = kind === "system" ? await systemKeychain() : { ...memory, written: undefined };
    const service = `clifn:${appName}`;
    const auth = await login({ appName, keychain });
    try {
      const signedIn = await expectShardedSession(keychain, largeAccessToken, appName);
      await expect(createCliAuth({ ...options, appName, keychain }).getAccessToken()).resolves.toBe(largeAccessToken);

      provider.state.refreshResponseOverrides = { access_token: rotatedAccessToken };
      await expect(auth.getAccessToken({ rejectedToken: largeAccessToken })).resolves.toBe(rotatedAccessToken);
      const refreshed = await expectShardedSession(keychain, rotatedAccessToken, appName);
      expect(refreshed).not.toBe(signedIn);
      for (let index = 0; index < nativeKeyCount(signedIn); index++) {
        await expect(keychain.get(service, nativeShardKey(signedIn, index))).resolves.toBeNull();
      }
    } finally {
      await auth.logout();
    }
    expect(credentials(appName).listProfiles()).toEqual([]);
    if (written) {
      for (const account of written) await expect(keychain.get(service, account)).resolves.toBeNull();
    } else expect(memory.entries.size).toBe(0);
  });

  it.each([1, 2])("keeps the previous session readable when a write stops after %i of 3 shards", async (completed) => {
    const { keychain, accounts } = memoryKeychain();
    await login({ keychain });
    const signedIn = await expectShardedSession(keychain, largeAccessToken);
    let writes = 0;
    let stopped!: () => void;
    const stop = new Promise<void>((resolve) => { stopped = resolve; });
    const interrupted = store({
      ...keychain,
      set(service, account, value) {
        if (++writes <= completed) return keychain.set(service, account, value);
        stopped();
        return new Promise<void>(() => undefined);
      },
    });
    const { profile, session } = (await interrupted.load())!;
    void interrupted.update(profile, { ...session, accessToken: rotatedAccessToken });
    await stop;
    expect(accounts()).toHaveLength(3 + completed);

    await expect(store(keychain).load()).resolves.toMatchObject({ session: { accessToken: largeAccessToken } });
    // The next locked operation's cleanup retry deletes the unswitched key's shards.
    await expect(createCliAuth({ ...options, keychain }).getAccessToken()).resolves.toBe(largeAccessToken);
    expect(accounts().sort()).toEqual(liveShards());
    expect(liveShards()).toEqual([0, 1, 2].map((index) => nativeShardKey(signedIn, index)).sort());
  });

  it.each([
    ["a missing shard", (value: string, index: number) => index === 1 ? undefined : value],
    ["a wrong shard count", (value: string, index: number) => index === 0 ? value.replace("clifn-native:1:3:", "clifn-native:1:2:") : value],
    ["a hash mismatch", (value: string, index: number) => index === 2 ? `${value.slice(0, -1)}0` : value],
  ])("reads a session with %s as an unreadable keychain entry", async (_, corrupt) => {
    const { entries, keychain, id } = memoryKeychain();
    await login({ keychain });
    const key = await expectShardedSession(keychain, largeAccessToken);
    for (let index = 0; index < 3; index++) {
      const account = id(`clifn:${clientId}`, nativeShardKey(key, index));
      const value = corrupt(entries.get(account)!, index);
      if (value === undefined) entries.delete(account);
      else entries.set(account, value);
    }
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    const error = await store(keychain).load().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(KeychainAccessError);
    expect(error).toMatchObject({ code: "keychain_error", entryMissing: true });
    const served = await createCliAuth({ ...options, keychain }).getAccessToken().catch((reason: unknown) => reason);
    expect(served).toMatchObject({ code: "keychain_error" });
    const output = [...stderr.mock.calls, ...stdout.mock.calls].map(([chunk]) => String(chunk));
    for (const text of [String(served), String((served as Error).stack), ...output]) expect(text).not.toContain(tokenText);
  });

  it(`stores a session over ${maxNativeShards} shards in the private file with one stderr warning`, async () => {
    const hugeAccessToken = largeToken("huge-access-token", maxNativeShards * nativeShardLength);
    provider.state.firstAccessToken = hugeAccessToken;
    const { keychain, entries } = memoryKeychain();
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const auth = await login({ keychain });
    await expect(auth.getAccessToken()).resolves.toBe(hugeAccessToken);
    provider.state.refreshResponseOverrides = { access_token: largeToken("huge-rotated-token", hugeAccessToken.length) };
    await expect(auth.getAccessToken({ rejectedToken: hugeAccessToken })).resolves.toMatch(/^test-huge-rotated-token-/u);

    const file = credentials();
    expect(journal().active?.backend).toBe("clifn-oauth-file-base64-v1");
    if (process.platform !== "win32") expect(statSync(file.path).mode & 0o777).toBe(0o600);
    expect(entries.size).toBe(0);
    const messages = stderr.mock.calls.map(([chunk]) => String(chunk));
    expect(messages.filter((message) => message === tooLargeWarning)).toHaveLength(1);
    for (const message of messages) expect(message).not.toContain(tokenText);
    expect(stdout).not.toHaveBeenCalled();
    await auth.logout();
    expect(file.listProfiles()).toEqual([]);
  });

  it("reads a single header-less entry written by CLI-18", async () => {
    provider.state.firstAccessToken = "test-access-token-0";
    provider.state.firstRefreshToken = "test-refresh-token-0";
    const { entries, keychain, id } = memoryKeychain();
    const auth = await login({ keychain });
    const { key } = credentials().getProfile("clifn-oauth");
    const account = id(`clifn:${clientId}`, key);
    const legacy = joinNativeValue([entries.get(account)])!;
    expect(legacy.startsWith("{")).toBe(true);
    entries.set(account, legacy);

    await expect(store(keychain).load()).resolves.toMatchObject({ session: JSON.parse(legacy) });
    await expect(createCliAuth({ ...options, keychain }).getAccessToken()).resolves.toBe("test-access-token-0");
    await auth.logout();
    expect(entries.size).toBe(0);
  });

  it("lets two processes refresh a sharded session at once and leaves one session with no orphaned shards", async () => {
    const keychain = fileKeychain(join(homedir, "native"));
    await login({ keychain });
    provider.state.refreshResponseOverrides = { access_token: rotatedAccessToken };
    const children = [0, 1].map(() => fork(fixture, [homedir, join(homedir, "native"), largeAccessToken], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      timeout: 9000,
    }));
    let output = "";
    for (const child of children) {
      child.stdout?.on("data", (chunk) => { output += chunk; });
      child.stderr?.on("data", (chunk) => { output += chunk; });
    }
    // Hold the rotation until both processes run, so the second waits on the OAuth lock.
    const ready = Promise.all(children.map((child) => once(child, "message")));
    provider.state.beforeRefreshResponse = () => ready.then(() => delay(200));
    const exits = await Promise.all(children.map((child) => once(child, "close")));

    expect(exits).toEqual([[0, null], [0, null]]);
    expect(provider.state.refreshRequests).toBe(1);
    expect(output).not.toContain(tokenText);
    await expectShardedSession(keychain, rotatedAccessToken);
    expect(keychain.accounts().sort()).toEqual(liveShards());
  }, 15_000);
});
