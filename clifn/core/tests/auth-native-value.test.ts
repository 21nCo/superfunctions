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
import { joinNativeValue, nativeShardKeys } from "../src/auth/native-value.js";
import { createSessionStore, KeychainAccessError, systemKeychain } from "../src/auth/session-store.js";
import { createCredentialStore, type CredentialProfile } from "../src/credentials.js";
import { captureOutput, memoryKeychain } from "./fixtures/auth-harness.js";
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
// The issue's limits, kept apart from the implementation's constants.
const shardLength = 1200;
const shardLimit = 16;
const tooLargeWarning = "The OAuth session is too large for the system keychain; it is stored in the private credential file.\n";

/** The production system keychain adapter, recording each account it writes. */
async function recordedSystemKeychain() {
  const native = await systemKeychain();
  if (!native) throw new Error("The system keychain is required.");
  const written = new Set<string>();
  const keychain: CliAuthKeychain = {
    ...native,
    async set(service, account, value) {
      written.add(account);
      await native.set(service, account, value);
    },
  };
  return { keychain, written };
}

const backends = process.env.CLIFN_REQUIRE_SYSTEM_KEYCHAIN === "1" ? ["memory", "system"] as const : ["memory"] as const;

interface Journal {
  active?: CredentialProfile;
  pending: { id: string; profile: CredentialProfile; writing?: true }[];
  retiredKeys: string[];
}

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
  const limitedKeychain = () => memoryKeychain({ windowsLimit: true });

  async function login(overrides: Partial<CliAuthOptions>) {
    const auth = createCliAuth({ ...options, ...overrides });
    await auth.login({ issuer: provider.issuer, clientId, resource, scopes: ["memotron:read"], flow: "browser" });
    return auth;
  }

  /** The OAuth journal: the active profile, staged grants and keys awaiting cleanup. */
  function journal(appName = clientId): Journal {
    const profile = credentials(appName).getProfile("clifn-oauth");
    if (profile.backend !== "clifn-oauth-keychain-cleanup-v1") return { active: profile, pending: [], retiredKeys: [] };
    return JSON.parse(Buffer.from(profile.key, "base64url").toString("utf8"));
  }

  /** Every keychain entry belongs to a value the journal holds, with no cleanup or write outstanding. */
  function expectNoOrphans(accounts: string[]) {
    const { active, pending, retiredKeys } = journal();
    expect(retiredKeys).toEqual([]);
    expect(pending.filter(({ writing }) => writing)).toEqual([]);
    const live = [active, ...pending.map(({ profile }) => profile)]
      .flatMap((profile) => profile?.backend === "clifn-oauth-keychain-v1" ? nativeShardKeys(profile.key) : []);
    expect(live).toEqual(expect.arrayContaining(accounts));
  }

  /** The active session is sharded in the keychain, the file holds no token text, and it loads as stored. */
  async function expectShardedSession(keychain: CliAuthKeychain, accessToken: string, appName = clientId) {
    const file = credentials(appName);
    const { backend, key } = journal(appName).active!;
    expect(backend).toBe("clifn-oauth-keychain-v1");
    expect(readFileSync(file.path, "utf8")).not.toContain(tokenText);
    const service = `clifn:${appName}`;
    const entries = await Promise.all(nativeShardKeys(key).map((shard) => keychain.get(service, shard)));
    for (const entry of entries) expect(Buffer.byteLength(entry ?? "", "utf16le")).toBeLessThanOrEqual(windowsBlobBytes);
    const value = joinNativeValue(entries)!;
    expect(Buffer.byteLength(value, "utf8")).toBeGreaterThan(windowsBlobBytes);
    expect(entries.length).toBe(Math.ceil(value.length / shardLength));
    const loaded = await store(keychain, appName).load();
    expect(loaded?.session).toEqual(JSON.parse(value));
    expect(loaded?.session).toMatchObject({ accessToken });
    return key;
  }

  it.each(backends)("keeps the session in the %s keychain through login, refresh and logout", async (kind) => {
    const appName = kind === "system" ? `test-clifn-${randomUUID()}` : clientId;
    const memory = limitedKeychain();
    const { keychain, written } = kind === "system" ? await recordedSystemKeychain() : { ...memory, written: undefined };
    const service = `clifn:${appName}`;
    const auth = await login({ appName, keychain });
    try {
      const signedIn = await expectShardedSession(keychain, largeAccessToken, appName);
      await expect(createCliAuth({ ...options, appName, keychain }).getAccessToken()).resolves.toBe(largeAccessToken);

      provider.state.refreshResponseOverrides = { access_token: rotatedAccessToken };
      await expect(auth.getAccessToken({ rejectedToken: largeAccessToken })).resolves.toBe(rotatedAccessToken);
      const refreshed = await expectShardedSession(keychain, rotatedAccessToken, appName);
      expect(refreshed).not.toBe(signedIn);
      for (const shard of nativeShardKeys(signedIn)) await expect(keychain.get(service, shard)).resolves.toBeNull();
    } finally {
      await auth.logout();
    }
    expect(credentials(appName).listProfiles()).toEqual([]);
    if (written) {
      for (const account of written) await expect(keychain.get(service, account)).resolves.toBeNull();
    } else expect(memory.entries.size).toBe(0);
  });

  it.each([
    ["update", "stops", 1],
    ["update", "stops", 2],
    ["update", "fails", 2],
    ["stage", "stops", 1],
    ["stage", "stops", 3],
  ] as const)("recovers when a native %s write %s after %i shards", async (operation, outcome, completed) => {
    const { keychain, accounts } = limitedKeychain();
    await login({ keychain });
    await expectShardedSession(keychain, largeAccessToken);
    let writes = 0;
    let stopped!: () => void;
    const stop = new Promise<void>((resolve) => { stopped = resolve; });
    const interrupted = store({
      ...keychain,
      set(service, account, value) {
        if (++writes <= completed) return keychain.set(service, account, value);
        stopped();
        // A write that never settles models a process that ends between shards.
        return outcome === "stops" ? new Promise<void>(() => undefined) : Promise.reject(new Error("test-keychain-write-failure"));
      },
    });
    const { profile, session } = (await interrupted.load())!;
    const write = operation === "update"
      ? interrupted.update(profile, { ...session, accessToken: rotatedAccessToken })
      : interrupted.stage({ issuer: session.issuer, clientId, accessToken: rotatedAccessToken, refreshToken: largeRefreshToken });
    await stop;
    if (outcome === "fails") await write;
    expect(accounts()).toHaveLength(3 + completed);
    // A failed write keeps the new session in the private file; a stopped one leaves the previous session.
    const served = outcome === "fails" ? rotatedAccessToken : largeAccessToken;
    await expect(store(keychain).load()).resolves.toMatchObject({ session: { accessToken: served } });

    // The next locked operation's cleanup retry deletes the incomplete write's shards.
    await expect(createCliAuth({ ...options, keychain }).getAccessToken()).resolves.toBe(served);
    expectNoOrphans(accounts());
    expect(accounts()).toHaveLength(outcome === "fails" ? 0 : 3);
    if (operation === "stage") expect(journal().pending).toHaveLength(1);
  });

  it.each([
    ["a missing shard", (value: string, index: number) => index === 1 ? undefined : value],
    ["a wrong shard count", (value: string, index: number) => index === 0 ? value.replace("clifn-native:1:3:", "clifn-native:1:2:") : value],
    ["a hash mismatch", (value: string, index: number) => index === 2 ? `${value.slice(0, -1)}0` : value],
  ])("reads a session with %s as an unreadable keychain entry", async (_, corrupt) => {
    const { entries, keychain, id } = limitedKeychain();
    await login({ keychain });
    const key = await expectShardedSession(keychain, largeAccessToken);
    for (const [index, shard] of nativeShardKeys(key).entries()) {
      const account = id(`clifn:${clientId}`, shard);
      const value = corrupt(entries.get(account)!, index);
      if (value === undefined) entries.delete(account);
      else entries.set(account, value);
    }
    const { stdout, stderr } = captureOutput();

    const error = await store(keychain).load().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(KeychainAccessError);
    expect(error).toMatchObject({ code: "keychain_error", entryMissing: true });
    const served = await createCliAuth({ ...options, keychain }).getAccessToken().catch((reason: unknown) => reason);
    expect(served).toMatchObject({ code: "keychain_error" });
    const output = [...stderr.mock.calls, ...stdout.mock.calls].map(([chunk]) => String(chunk));
    for (const text of [String(served), String((served as Error).stack), ...output]) expect(text).not.toContain(tokenText);
  });

  it("reads a header-less native session or staged grant that does not parse as an unreadable keychain entry", async () => {
    provider.state.firstAccessToken = "test-access-token-0";
    provider.state.firstRefreshToken = "test-refresh-token-0";
    const { entries, keychain, id } = limitedKeychain();
    await login({ keychain });
    const sessions = store(keychain);
    const staged = await sessions.stage({ issuer: provider.issuer, clientId, accessToken: "test-access-token-0" });
    const malformed = `{"accessToken":"${tokenText}`;
    for (const { key } of [journal().active!, ...journal().pending.map(({ profile }) => profile)]) {
      expect(nativeShardKeys(key)).toEqual([key]);
      entries.set(id(`clifn:${clientId}`, key), malformed);
    }

    for (const read of [sessions.load(), sessions.readStaged(staged)]) {
      const error = await read.catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(KeychainAccessError);
      expect(error).toMatchObject({ code: "keychain_error", entryMissing: false });
      expect(String((error as Error).stack)).not.toContain(tokenText);
    }
    // Re-login takes the unreadable-keychain recovery instead of stopping at a store error.
    await expect(login({ keychain })).resolves.toBeDefined();
    await expect(store(keychain).load()).resolves.toMatchObject({ session: { accessToken: "test-login-access-token-1" } });
  });

  it("clears the write marker when a staged value is replaced by a file value", async () => {
    const { keychain } = limitedKeychain();
    await login({ keychain });
    const sessions = store(keychain);
    const grant = { issuer: provider.issuer, clientId, accessToken: largeAccessToken };
    const staged = await sessions.stage(grant);
    // A process stopped before it recorded the completed write.
    const state = journal();
    state.pending.find((entry) => entry.id === staged)!.writing = true;
    credentials().setProfile("clifn-oauth", {
      backend: "clifn-oauth-keychain-cleanup-v1", key: Buffer.from(JSON.stringify(state), "utf8").toString("base64url"),
    });
    keychain.set.mockRejectedValueOnce(new Error("test-keychain-write-failure"));
    await sessions.saveStaged(staged, { ...grant, accessToken: rotatedAccessToken });
    const entry = journal().pending.find((candidate) => candidate.id === staged)!;
    expect(entry.profile.backend).toBe("clifn-oauth-file-base64-v1");
    expect(entry.writing).toBeUndefined();

    keychain.get.mockClear();
    keychain.delete.mockClear();
    await sessions.lock(async () => undefined, () => undefined);
    const accounts = [...keychain.get.mock.calls, ...keychain.delete.mock.calls].map(([, account]) => account);
    expect(accounts).not.toContain(entry.profile.key);
    await expect(sessions.readStaged(staged)).resolves.toMatchObject({ accessToken: rotatedAccessToken });
  });

  it(`stores a session over ${shardLimit} shards in the private file with one stderr warning`, async () => {
    const hugeAccessToken = largeToken("huge-access-token", shardLimit * shardLength);
    provider.state.firstAccessToken = hugeAccessToken;
    const { keychain, entries } = limitedKeychain();
    const { stderr, expectNoStdout } = captureOutput();
    const auth = await login({ keychain });
    await expect(auth.getAccessToken()).resolves.toBe(hugeAccessToken);
    const file = credentials();
    expect(journal().active?.backend).toBe("clifn-oauth-file-base64-v1");
    if (process.platform !== "win32") expect(statSync(file.path).mode & 0o777).toBe(0o600);
    expect(entries.size).toBe(0);

    // A replacement that fits goes back to the keychain; the oversized refresh marker does not pin it to the file.
    await expect(auth.getAccessToken({ rejectedToken: hugeAccessToken })).resolves.toBe("test-access-token-1");
    expect(journal().active?.backend).toBe("clifn-oauth-keychain-v1");
    const messages = stderr.mock.calls.map(([chunk]) => String(chunk));
    expect(messages.filter((message) => message === tooLargeWarning)).toHaveLength(1);
    for (const message of messages) expect(message).not.toContain(tokenText);
    expectNoStdout();
    await auth.logout();
    expect(file.listProfiles()).toEqual([]);
    expect(entries.size).toBe(0);
  });

  it("returns a value that fits to the keychain after an oversized refresh marker or staged value", async () => {
    const { keychain } = limitedKeychain();
    await login({ keychain });
    captureOutput();
    const sessions = store(keychain);
    const { profile, session } = (await sessions.load())!;
    // Exactly 16 full shards, so the refresh marker no longer fits.
    const padding = shardLimit * shardLength - JSON.stringify(session).length;
    const filled = { ...session, accessToken: `${session.accessToken}${"x".repeat(padding)}` };
    expect(JSON.stringify(filled)).toHaveLength(shardLimit * shardLength);
    const stored = await sessions.update(profile, filled);
    expect(stored.backend).toBe("clifn-oauth-keychain-v1");
    const marker = await sessions.update(stored, { ...filled, refreshPending: true });
    expect(marker.backend).toBe("clifn-oauth-file-base64-v1");
    // A retryable refresh response restores the session that fits.
    const restored = await sessions.update(marker, filled);
    expect(restored.backend).toBe("clifn-oauth-keychain-v1");
    await expect(sessions.load()).resolves.toMatchObject({ session: { accessToken: filled.accessToken } });

    const grant = { issuer: session.issuer, clientId, accessToken: `${filled.accessToken}${"x".repeat(shardLength)}`, refreshToken: largeRefreshToken };
    const id = await sessions.stage(grant);
    expect(journal().pending.find((entry) => entry.id === id)?.profile.backend).toBe("clifn-oauth-file-base64-v1");
    await sessions.saveStaged(id, { ...grant, accessToken: undefined });
    expect(journal().pending.find((entry) => entry.id === id)?.profile.backend).toBe("clifn-oauth-keychain-v1");
  });

  // The legacy-file case has taken 6.8 s on Windows CI (#832).
  for (const [description, failOnce, timeout] of [
    ["written without a keychain, as 0.13.0 did on Windows", false, process.platform === "win32" ? 10_000 : undefined],
    ["left by a one-shot keychain write failure", true, undefined],
  ] as const) {
    it(`moves a fitting file-backed session ${description} to the keychain on the next refresh`, async () => {
      const { keychain, accounts } = limitedKeychain();
      if (failOnce) keychain.set.mockRejectedValueOnce(new Error("test-keychain-write-failure"));
      await login({ keychain: failOnce ? keychain : false });
      expect(journal().active?.backend).toBe("clifn-oauth-file-base64-v1");
      expect(accounts()).toEqual([]);
      const { stderr } = captureOutput();
      provider.state.refreshResponseOverrides = { access_token: rotatedAccessToken };
      const auth = createCliAuth({ ...options, keychain });
      await expect(auth.getAccessToken({ rejectedToken: largeAccessToken })).resolves.toBe(rotatedAccessToken);
      // The refresh installs its staged grant as the session, so the grant was staged in the keychain.
      await expectShardedSession(keychain, rotatedAccessToken);
      expect(journal().pending.map(({ profile }) => profile.backend)).not.toContain("clifn-oauth-file-base64-v1");
      expectNoOrphans(accounts());
      expect(stderr).not.toHaveBeenCalled();
      await auth.logout();
      expect(credentials().listProfiles()).toEqual([]);
      expect(accounts()).toEqual([]);
    }, timeout);
  }

  it("writes the next staged value and session update to the keychain after a one-shot write failure", async () => {
    const { keychain } = limitedKeychain();
    await login({ keychain });
    const sessions = store(keychain);
    const grant = { issuer: provider.issuer, clientId, accessToken: largeAccessToken };
    keychain.set.mockRejectedValueOnce(new Error("test-keychain-write-failure"));
    const id = await sessions.stage(grant, { preserveBackend: true });
    const staged = () => journal().pending.find((entry) => entry.id === id)!.profile.backend;
    expect(staged()).toBe("clifn-oauth-file-base64-v1");
    await sessions.saveStaged(id, { ...grant, accessToken: rotatedAccessToken });
    expect(staged()).toBe("clifn-oauth-keychain-v1");
    await expect(sessions.readStaged(id)).resolves.toMatchObject({ accessToken: rotatedAccessToken });

    const { profile, session } = (await sessions.load())!;
    keychain.set.mockRejectedValueOnce(new Error("test-keychain-write-failure"));
    const fallback = await sessions.update(profile, { ...session, refreshPending: true });
    expect(fallback.backend).toBe("clifn-oauth-file-base64-v1");
    const restored = await sessions.update(fallback, session);
    expect(restored.backend).toBe("clifn-oauth-keychain-v1");
    await expect(sessions.load()).resolves.toMatchObject({ profile: restored, session: { accessToken: session.accessToken } });
  });

  it("warns once when an oversized replacement stays with a file-backed session", async () => {
    const { keychain } = limitedKeychain();
    keychain.set.mockRejectedValueOnce(new Error("test-keychain-write-failure"));
    await login({ keychain });
    expect(journal().active?.backend).toBe("clifn-oauth-file-base64-v1");
    const { stderr } = captureOutput();
    const sessions = store(keychain);
    const { profile, session } = (await sessions.load())!;
    const oversized = { ...session, accessToken: largeToken("huge-access-token", shardLimit * shardLength) };
    const stored = await sessions.update(profile, oversized);
    expect(stored.backend).toBe("clifn-oauth-file-base64-v1");
    expect(stderr.mock.calls.map(([chunk]) => String(chunk))).toEqual([tooLargeWarning]);
    await sessions.update(stored, { ...oversized, refreshPending: true });
    expect(stderr).toHaveBeenCalledTimes(1);
  });

  it("reads a header-less CLI-18 entry longer than one shard", async () => {
    const { entries, keychain, id } = memoryKeychain();
    await login({ keychain });
    const { session } = (await store(keychain).load())!;
    const legacyKey = "00000000-0000-4000-8000-000000000001";
    const legacy = JSON.stringify(session);
    expect(legacy.length).toBeGreaterThan(shardLength);
    entries.set(id(`clifn:${clientId}`, legacyKey), legacy);
    credentials().setProfile("clifn-oauth", { backend: "clifn-oauth-keychain-v1", key: legacyKey });
    await expect(store(keychain).load()).resolves.toMatchObject({ session: JSON.parse(legacy) });
    await expect(createCliAuth({ ...options, keychain }).getAccessToken()).resolves.toBe(largeAccessToken);
  });

  it("keeps a session that fits one entry in the CLI-18 format", async () => {
    provider.state.firstAccessToken = "test-access-token-0";
    provider.state.firstRefreshToken = "test-refresh-token-0";
    const { entries, keychain, id } = limitedKeychain();
    const auth = await login({ keychain });
    const { key } = journal().active!;
    const stored = entries.get(id(`clifn:${clientId}`, key))!;
    // An @clifn/core 0.13.0 process sharing the profile parses the entry as JSON.
    expect(nativeShardKeys(key)).toEqual([key]);
    await expect(store(keychain).load()).resolves.toMatchObject({ session: JSON.parse(stored) });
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
    const key = await expectShardedSession(keychain, rotatedAccessToken);
    expectNoOrphans(keychain.accounts());
    expect(keychain.accounts()).toEqual(expect.arrayContaining(nativeShardKeys(key)));
  }, 15_000);
});
