import { execFile, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliAuth, loopbackPath, type CliAuth, type CliAuthOptions, type CliLoginOptions } from "../src/auth/index.js";
import { tokenHash } from "../src/auth/session-store.js";
import * as credentialModule from "../src/credentials.js";
import {
  clientId, initialAccessToken, initialRefreshToken, resource, startAuthProvider, userCode,
} from "./fixtures/auth-provider.js";

const cli = fileURLToPath(new URL("./fixtures/auth-cli.mjs", import.meta.url));
const runCli = promisify(execFile);
const { createCredentialStore } = credentialModule;
const scopes = ["memotron:read", "memotron:write"];
const replacementAccessToken = "test-login-access-token-1";
const replacementRefreshToken = "test-login-refresh-token-1";
const rotatedAccessToken = "test-access-token-1";
const rotatedRefreshToken = "test-refresh-token-1";
const spacedRefreshToken = [initialRefreshToken, "suffix"].join(" ");

function memoryKeychain() {
  const entries = new Map<string, string>();
  const keychain = {
    get: vi.fn(async (service: string, account: string) => entries.get(`${service}/${account}`) ?? null),
    set: vi.fn(async (service: string, account: string, value: string) => {
      entries.set(`${service}/${account}`, value);
    }),
    delete: vi.fn(async (service: string, account: string) => {
      entries.delete(`${service}/${account}`);
    }),
  };
  return { entries, keychain };
}

async function submitCallback(callback: URL) {
  return (await fetch(callback)).status;
}

function captureOutput() {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  return { stderr, expectNoStdout: () => expect(stdout).not.toHaveBeenCalled() };
}

describe("CLI OAuth authentication", () => {
  let provider: Awaited<ReturnType<typeof startAuthProvider>>;
  let homedir: string;
  let paths: NonNullable<CliAuthOptions["paths"]>;
  let options: CliAuthOptions;
  let login: CliLoginOptions;
  let defaultBrowserCallback: Promise<number> | undefined;

  beforeEach(async () => {
    defaultBrowserCallback = undefined;
    provider = await startAuthProvider();
    homedir = mkdtempSync(join(tmpdir(), "clifn-auth-"));
    paths = { homedir, env: {} };
    options = {
      appName: clientId,
      paths,
      keychain: false,
      promptDevice: () => undefined,
      openBrowser: async (url) => {
        defaultBrowserCallback = provider.callbackFor(url).then(submitCallback);
        await defaultBrowserCallback;
      },
    };
    login = { issuer: provider.issuer, clientId, resource, scopes, flow: "browser" };
  });

  afterEach(async () => {
    try {
      if (defaultBrowserCallback) expect(await defaultBrowserCallback).toBe(200);
    } finally {
      vi.restoreAllMocks();
      await provider.close();
      rmSync(homedir, { recursive: true, force: true });
    }
  });

  const credentials = () => createCredentialStore({ appName: options.appName, ...paths });

  async function loggedInAuth(overrides?: Partial<CliAuthOptions>) {
    const auth = createCliAuth({ ...options, ...overrides });
    await auth.login(login);
    return auth;
  }

  function loggedInAccessOnlyAuth(overrides?: Partial<CliAuthOptions>) {
    provider.state.accessOnly = true;
    return loggedInAuth(overrides);
  }

  async function loggedInWithKeychain() {
    const memory = memoryKeychain();
    const onRevocationWarning = vi.fn();
    const auth = await loggedInAuth({ onRevocationWarning, keychain: memory.keychain });
    return { ...memory, auth, onRevocationWarning };
  }

  async function unavailableKeychainAuth(failure: "disabled" | "locked" | "missing") {
    const { entries, keychain } = await loggedInWithKeychain();
    if (failure === "disabled") return { auth: createCliAuth(options), keychain };
    if (failure === "locked") keychain.get.mockRejectedValue(new Error("test-keychain-locked"));
    else entries.clear();
    return { auth: createCliAuth({ ...options, keychain }), keychain };
  }

  function deviceLogin(overrides?: Partial<CliAuthOptions>, signal?: AbortSignal) {
    const auth = createCliAuth({ ...options, ...overrides });
    return auth.login({ ...login, flow: "device", signal });
  }

  async function expectLoggedOutAndRevoked(auth: CliAuth, ...tokens: string[]) {
    await auth.logout();
    for (const token of tokens) expect(await provider.tokenStatus(token)).toBe(401);
  }

  async function expectLoggedOutAndCleared(auth: CliAuth, ...tokens: string[]) {
    await expectLoggedOutAndRevoked(auth, ...tokens);
    expect(credentials().listProfiles()).toEqual([]);
  }

  /** The issuer rejects the grant's refresh token, so the rejected bearer needs a new login. */
  async function expectExpiredGrantRequiresLogin(auth: CliAuth, rejectedToken: string) {
    provider.state.refreshError = "expired";
    await expect(auth.getAccessToken({ rejectedToken })).rejects.toMatchObject({ code: "login_required" });
  }

  /** Let the next login reissue the initial bearer on the installed grant. */
  function reissueSameGrant() {
    provider.state.reuseLoginRefreshToken = true;
    provider.state.loginResponseOverrides = { access_token: initialAccessToken };
  }

  async function expectReplacementLogin(auth: CliAuth, reader = auth) {
    await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
    await expect(reader.getAccessToken()).resolves.toBe(replacementAccessToken);
  }

  async function expectReplacementRevokesPrior(auth: CliAuth, ...prior: string[]) {
    await expectReplacementLogin(auth);
    for (const token of prior) expect(await provider.tokenStatus(token)).toBe(401);
    await expectLoggedOutAndRevoked(auth, replacementAccessToken);
    expect(credentials().listProfiles()).toEqual([]);
  }

  async function replaceWithSharedRefreshToken(auth: CliAuth) {
    provider.state.independentRevocation = true;
    provider.state.reuseLoginRefreshToken = true;
    await expectReplacementLogin(auth);
  }

  async function expectRefreshRequiresLogin() {
    await expect(createCliAuth(options).getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    expect(provider.state.refreshRequests).toBe(1);
  }

  async function expectLoginRequiredWithLiveBearer(auth: CliAuth) {
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
  }

  function issuedExchange(operation: "login" | "refresh") {
    const renewing = operation === "refresh";
    return {
      renewing,
      newBearer: renewing ? rotatedAccessToken : replacementAccessToken,
      newRefresh: renewing ? rotatedRefreshToken : replacementRefreshToken,
      start(auth: CliAuth, loginOverrides?: Partial<CliLoginOptions>) {
        return renewing
          ? auth.getAccessToken({ rejectedToken: initialAccessToken })
          : auth.login({ ...login, ...loginOverrides });
      },
    };
  }

  /** A bearer issued in the installed grant (shared) stays live for logout: revoking it can revoke the grant. */
  async function expectIssuedGrantRevoked(
    { newBearer, newRefresh }: { newBearer: string; newRefresh: string },
    { refreshActive = false, shared = false } = {},
  ) {
    expect(await provider.tokenStatus(newBearer)).toBe(shared ? 204 : 401);
    expect(provider.hasActiveRefreshToken(newRefresh)).toBe(refreshActive);
  }

  async function expectPriorSessionKept(reader: CliAuth, renewing: boolean, refreshActive = !renewing) {
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(refreshActive);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
    if (renewing) {
      await expect(reader.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    } else {
      await expect(reader.getAccessToken()).resolves.toBe(initialAccessToken);
    }
  }

  function expectLocalProfileRemovedWithoutRevocation() {
    expect(credentials().listProfiles()).toEqual([]);
    expect(provider.state.revocations).toEqual([]);
  }

  function expectNativeAndLocalStoresEmpty(entries: ReadonlyMap<string, string>) {
    expect(entries.size).toBe(0);
    expect(credentials().listProfiles()).toEqual([]);
  }

  function createAuthWithStore(file: ReturnType<typeof credentials>, overrides: Partial<CliAuthOptions>) {
    const factory = vi.spyOn(credentialModule, "createCredentialStore").mockReturnValueOnce(file);
    try {
      return createCliAuth({ ...options, ...overrides });
    } finally {
      factory.mockRestore();
    }
  }

  function failProfileWrite(
    operation: "setProfile" | "removeProfile",
    calls: number | number[],
    { afterCommit = false, keychain = options.keychain, onRevocationWarning, resolveAccount }: Pick<
      CliAuthOptions, "keychain" | "onRevocationWarning" | "resolveAccount"
    > & {
      afterCommit?: boolean;
    } = {},
  ) {
    const file = credentials();
    const failures = Array.isArray(calls) ? calls : [calls];
    let writes = 0;
    vi.spyOn(file, operation).mockImplementation((name, profile?: Parameters<typeof file.setProfile>[1]) => {
      const failing = failures.includes(++writes);
      if (failing && !afterCommit) throw new Error("test-credential-write-failure");
      const fresh = credentials();
      if (profile) fresh.setProfile(name, profile);
      else fresh.removeProfile(name);
      if (failing) throw new Error("test-credential-unlock-failure");
    });
    return createAuthWithStore(file, { keychain, onRevocationWarning, resolveAccount });
  }

  async function expectRenewalClearsSession(auth: CliAuth) {
    const renewal = auth.getAccessToken({ rejectedToken: initialAccessToken });
    await expect(renewal).rejects.toMatchObject({ code: "login_required" });
    expect(credentials().listProfiles()).toEqual([]);
  }

  function expectPrivateFile(path: string) {
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  }

  function readFileSession() {
    const { key } = credentials().getProfile("clifn-oauth");
    return JSON.parse(Buffer.from(key, "base64url").toString("utf8"));
  }

  function retainedBearers(): string[] {
    const { pending } = readFileSession() as { pending: { retained?: true; profile: { key: string } }[] };
    return pending.filter(({ retained }) => retained).flatMap(({ profile }) =>
      JSON.parse(Buffer.from(profile.key, "base64url").toString("utf8")).cleanupBearers
        .map((entry: { accessToken: string }) => entry.accessToken));
  }

  function snapshotCredentials(entries?: Map<string, string>) {
    const file = credentials();
    const profile = file.listProfiles().includes("clifn-oauth") ? file.getProfile("clifn-oauth") : undefined;
    const native = entries && [...entries];
    return () => {
      if (profile) file.setProfile("clifn-oauth", profile);
      else file.removeProfile("clifn-oauth");
      if (native && entries) {
        entries.clear();
        for (const [key, value] of native) entries.set(key, value);
      }
    };
  }

  async function expectUninstalledGrant(
    result: Promise<unknown>,
    code: string,
    revocations: readonly string[] = [initialRefreshToken, initialAccessToken],
  ) {
    await expect(result).rejects.toMatchObject({ code });
    expect(credentials().listProfiles()).toEqual([]);
    expect(provider.state.revocations).toEqual(revocations);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
  }

  function failKeychainDelete(keychain: ReturnType<typeof memoryKeychain>["keychain"]) {
    keychain.delete.mockRejectedValueOnce(new Error(initialAccessToken));
  }

  function expectKeychainCleanupWarning(onRevocationWarning: ReturnType<typeof vi.fn>) {
    expect(onRevocationWarning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      code: "keychain_cleanup_incomplete",
      message: `The native keychain entry under clifn:${clientId} may still hold OAuth credentials.`,
    }));
  }

  function expectRevocationWarning(onRevocationWarning: ReturnType<typeof vi.fn>, code = "revocation_unavailable") {
    expect(onRevocationWarning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code }));
  }

  /** Rotate the initial bearer, then fail revocation of the current one while clearing an expired refresh grant. */
  async function stageFailedRefreshRevocation(auth: CliAuth) {
    const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
    provider.state.refreshError = "expired";
    provider.state.failRevocation = current;
    await expect(auth.getAccessToken({ rejectedToken: current })).rejects.toMatchObject({ code: "login_required" });
    return current;
  }

  function holdRefreshResponse() {
    let acknowledge!: () => void;
    let release!: () => void;
    const refreshing = new Promise<void>((resolve) => { acknowledge = resolve; });
    const response = new Promise<void>((resolve) => { release = resolve; });
    provider.state.beforeRefreshResponse = () => {
      acknowledge();
      return response;
    };
    return { refreshing, release };
  }

  function startRefresh() {
    const child = fork(cli, ["refresh", homedir, provider.issuer], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      timeout: 7000,
    });
    const exited = once(child, "close");
    return { child, exited };
  }

  async function beforeExit(operation: Promise<unknown>, exited: Promise<unknown>): Promise<void> {
    await Promise.race([
      operation,
      exited.then(() => { throw new Error("CLI exited before reaching the test checkpoint"); }),
    ]);
  }

  it("polls device authorization at the advertised interval, backs off, and keeps JSON stdout limited to account and scopes", async () => {
    provider.state.pollErrors.push("authorization_pending", "slow_down");
    const { stdout, stderr } = await runCli(process.execPath, [cli, "login", homedir, provider.issuer], { timeout: 14_000 });
    expect(JSON.parse(stdout)).toEqual({ account: "test-account", scopes: ["memotron:read"] });
    expect(stderr).toBe(`Open ${provider.issuer}/verify and enter the code ${userCode}.\n`);
    const [first, second, third] = provider.state.polls;
    expect(second - first).toBeGreaterThanOrEqual(990);
    expect(third - second).toBeGreaterThanOrEqual(5990);
    expect(await createCliAuth(options).getAccessToken()).toBe(initialAccessToken);
  }, 16_000);

  it("reports an outstanding native cleanup warning only once across device polls", async () => {
    const { auth, keychain, onRevocationWarning } = await loggedInWithKeychain();
    keychain.delete.mockRejectedValue(new Error("test-keychain-delete-failure"));
    await expect(auth.logout({ revoke: false })).rejects.toMatchObject({ code: "keychain_cleanup_incomplete" });
    provider.state.pollErrors.push(...Array<string>(3).fill("authorization_pending"));
    const { expectNoStdout } = captureOutput();

    await expect(deviceLogin({ keychain, onRevocationWarning })).resolves.toMatchObject({ scopes: ["memotron:read"] });
    expect(provider.state.polls).toHaveLength(4);
    expectKeychainCleanupWarning(onRevocationWarning);
    expectNoStdout();
  }, 10_000);

  it("stops polling on device denial and keeps provider descriptions out of errors", async () => {
    provider.state.pollErrors.push("access_denied");
    await expect(deviceLogin()).rejects.toMatchObject({
      code: "access_denied", message: "OAuth request failed (access_denied).",
    });
    expect(provider.state.polls).toHaveLength(1);
    expect(credentials().listProfiles()).toEqual([]);
  });

  it("lets the device code expire when the next permitted poll would be too late", async () => {
    provider.state.deviceLifetime = 1;
    await expect(deviceLogin()).rejects.toMatchObject({ code: "expired_token" });
    expect(provider.state.polls).toHaveLength(0);
  });

  it("aborts an in-flight device poll when the caller cancels", async () => {
    const abort = new AbortController();
    const fetcher: typeof fetch = (url, init) => {
      if (String(url) === `${provider.issuer}/token`) abort.abort();
      return fetch(url, init);
    };
    await expect(deviceLogin({ fetch: fetcher }, abort.signal)).rejects.toMatchObject({ code: "cancelled" });
    expect(abort.signal.aborted).toBe(true);
    expect(credentials().listProfiles()).toEqual([]);
  });

  it("rejects a credential endpoint that downgrades an HTTPS issuer to plaintext", async () => {
    const issuer = "https://oauth.example.test";
    const fetcher = vi.fn(async () => Response.json({
      issuer,
      token_endpoint: "http://127.0.0.1:8000/token",
      revocation_endpoint: `${issuer}/revoke`,
    }));
    const auth = createCliAuth({ ...options, fetch: fetcher });
    await expect(auth.login({ ...login, issuer })).rejects.toMatchObject({ code: "invalid_url" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("exchanges the S256-bound authorization code after rejecting callbacks with the wrong state or issuer", async () => {
    async function submitCallbacks(url: string) {
      const callback = await provider.callbackFor(url);
      const statuses: number[] = [];
      for (const [name, value] of [["state", "test-wrong-state"], ["iss", "https://wrong.example.test"]]) {
        const incorrect = new URL(callback);
        incorrect.searchParams.set(name, value);
        statuses.push(await submitCallback(incorrect));
      }
      statuses.push(await submitCallback(callback));
      return { callback, statuses };
    }

    let submission!: ReturnType<typeof submitCallbacks>;
    const auth = createCliAuth({
      ...options,
      openBrowser: async (url) => {
        submission = submitCallbacks(url);
        await submission;
      },
    });
    expect(await auth.login(login)).toEqual({ account: null, scopes: ["memotron:read"] });
    const { callback, statuses } = await submission;
    expect(callback.hostname).toBe("127.0.0.1");
    expect(callback.pathname).toBe(loopbackPath);
    expect(statuses).toEqual([400, 400, 200]);
    expect(provider.state.codeExchanges).toBe(1);
    await expect(fetch(callback)).rejects.toThrow();
  });

  it("closes the loopback listener on cancellation before exchanging a code", async () => {
    const abort = new AbortController();
    let callback!: string;
    const auth = createCliAuth({
      ...options,
      openBrowser: (url) => {
        callback = new URL(url).searchParams.get("redirect_uri")!;
        abort.abort();
      },
    });
    await expect(auth.login({ ...login, signal: abort.signal })).rejects.toMatchObject({ code: "cancelled" });
    await expect(fetch(callback)).rejects.toThrow();
    expect(provider.state.codeExchanges).toBe(0);
  });

  it("prints a manual sign-in URL and accepts its callback after the browser launcher fails", async () => {
    const { stderr } = captureOutput();
    const openBrowser = vi.fn(async (_url: string) => { throw new Error("test-launcher-unavailable"); });
    const auth = createCliAuth({ ...options, openBrowser });
    const signedIn = auth.login({ ...login, signal: AbortSignal.timeout(3000) });
    void signedIn.catch(() => undefined);

    await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledOnce());
    const [[url]] = openBrowser.mock.calls;
    expect(stderr).toHaveBeenCalledWith(`Open ${url} to sign in.\n`);
    expect(await submitCallback(await provider.callbackFor(url))).toBe(200);
    await expect(signedIn).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
  });

  it.each([
    ["device", "equal to the access token", initialAccessToken],
    ["device", "containing the refresh token", `memotron:${initialRefreshToken}:read`],
    ["browser", "equal to the refresh token", initialRefreshToken],
    ["browser", "containing the access token", `memotron:${initialAccessToken}:read`],
    ["browser", "equal to a refresh token containing a space", spacedRefreshToken, spacedRefreshToken],
  ] as const)("rejects a %s login scope %s and revokes the uninstalled grant", async (flow, _case, scope, refreshToken = initialRefreshToken) => {
    provider.state.firstRefreshToken = refreshToken;
    provider.state.responseScope = `memotron:read ${scope}`;
    const { entries, keychain } = memoryKeychain();
    const auth = createCliAuth({ ...options, keychain });
    const { expectNoStdout } = captureOutput();
    await expectUninstalledGrant(auth.login({ ...login, flow }), "invalid_response", [refreshToken, initialAccessToken]);
    expect(entries.size).toBe(0);
    expectNoStdout();
  });

  it.each([initialAccessToken, initialRefreshToken])(
    "rejects an account containing %s and revokes the uninstalled grant",
    async (token) => {
      const auth = createCliAuth({ ...options, resolveAccount: async () => `account:${token}:test` });
      await expectUninstalledGrant(auth.login(login), "account_lookup_failed");
    },
  );

  it.each([
    ["scope", "invalid_response"],
    ["account", "account_lookup_failed"],
  ] as const)("rejects a replacement login %s containing a prior credential", async (field, code) => {
    provider.state.independentRevocation = true;
    const reader = await loggedInAuth();
    const { expectNoStdout } = captureOutput();
    const onRevocationWarning = vi.fn();
    if (field === "scope") provider.state.responseScope = `memotron:${initialAccessToken}:read`;
    const auth = createCliAuth({
      ...options, onRevocationWarning,
      resolveAccount: field === "account" ? async () => `account:${initialRefreshToken}:test` : undefined,
    });
    const exchange = issuedExchange("login");

    await expect(exchange.start(auth)).rejects.toMatchObject({ code });
    await expectIssuedGrantRevoked(exchange);
    await expectPriorSessionKept(reader, false);
    expect(onRevocationWarning).not.toHaveBeenCalled();
    expectNoStdout();
  });

  it.each([
    ["missing expires_in", { expires_in: undefined }],
    ["string expires_in", { expires_in: "60" }],
    ["non-Bearer type", { token_type: "Other" }],
    ["malformed access token", { access_token: "test invalid bearer" }, [initialRefreshToken]],
    ["malformed refresh token", { refresh_token: "" }, [initialAccessToken]],
  ] as const)("revokes recognizable credentials after a login with %s", async (_case, overrides, revocations) => {
    provider.state.loginResponseOverrides = overrides;
    await expectUninstalledGrant(createCliAuth(options).login(login), "invalid_response", revocations);
  });

  it.each([
    ["device", "invalid_response"],
    ["browser", "invalid_response"],
    ["browser", "account_lookup_failed"],
    ["browser", "credential_store_error"],
  ] as const)("warns of failed revocation after %s login returns %s", async (flow, code) => {
    provider.state.independentRevocation = true;
    provider.state.failRevocation = true;
    if (code === "invalid_response") provider.state.loginResponseOverrides = { expires_in: undefined };
    const onRevocationWarning = vi.fn();
    const { stderr, expectNoStdout } = captureOutput();
    const auth = code === "credential_store_error"
      ? failProfileWrite("setProfile", 1)
      : createCliAuth({
        ...options,
        onRevocationWarning,
        resolveAccount: code === "account_lookup_failed" ? async () => { throw new Error(); } : undefined,
      });

    await expect(auth.login({ ...login, flow })).rejects.toMatchObject({ code });
    expect(credentials().listProfiles()).toEqual(["clifn-oauth"]);
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    expect(provider.state.revocationAttempts).toEqual([initialRefreshToken, initialAccessToken]);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(true);
    const warning = "The issuer could not revoke all credentials from the unsuccessful OAuth login.";
    if (code === "credential_store_error") {
      expect(stderr).toHaveBeenCalledWith(`${warning}\n`);
    } else {
      expect(onRevocationWarning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        code: "revocation_unavailable", message: warning,
      }));
    }
    expectNoStdout();
    provider.state.failRevocation = false;
    await expectLoggedOutAndRevoked(auth, initialAccessToken);
  });

  it.each(["callback", "stderr"] as const)("falls back without a cleanup warning when the attempted key is confirmed absent on %s", async (reporter) => {
    const file = credentials();
    file.setProfile("existing", { backend: "https://example.test", key: "test-existing-profile" });
    const unavailable = vi.fn(async () => { throw new Error("test-keychain-unavailable"); });
    const onRevocationWarning = vi.fn();
    const { stderr } = captureOutput();
    const account = String.raw`CORP\alice; # = "example"`;
    provider.state.firstRefreshToken = String.raw`test-refresh-\;#="example"`;
    const auth = createCliAuth({
      ...options, keychain: { get: async () => null, set: unavailable, delete: unavailable },
      onRevocationWarning: reporter === "callback" ? onRevocationWarning : undefined,
      resolveAccount: async () => account,
    });
    expect(await auth.login(login)).toEqual({ account, scopes: ["memotron:read"] });
    expect(onRevocationWarning).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining("may still hold OAuth credentials"));
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
    expect(unavailable).toHaveBeenCalledWith(`clifn:${clientId}`, expect.any(String), expect.any(String));
    expect(readFileSession()).toMatchObject({
      account, refreshToken: provider.state.firstRefreshToken,
    });
    expectPrivateFile(file.path);
    expect(file.getProfile("existing").key).toBe("test-existing-profile");
    await expect(createCliAuth(options).getAccessToken({ rejectedToken: initialAccessToken })).resolves.toBe("test-access-token-1");
    await auth.logout();
    expect(file.listProfiles()).toEqual(["existing"]);
  });

  it("uses the private file without recording native cleanup when the keychain cannot be reached", async () => {
    const unavailable = vi.fn(async () => { throw new Error("test-keychain-unavailable"); });
    const mutate = vi.fn(unavailable);
    const onRevocationWarning = vi.fn();
    const { stderr, expectNoStdout } = captureOutput();
    const auth = await loggedInAuth({
      keychain: { get: unavailable, set: mutate, delete: mutate }, onRevocationWarning,
    });
    for (let reads = 0; reads < 2; reads++) {
      await expect(auth.getAccessToken()).resolves.toBe(initialAccessToken);
    }
    await expectReplacementLogin(auth);

    const file = credentials();
    expect(file.getProfile("clifn-oauth").backend).toBe("clifn-oauth-file-base64-v1");
    expectPrivateFile(file.path);
    await expectLoggedOutAndRevoked(auth, replacementAccessToken);
    expect(file.listProfiles()).toEqual([]);
    expect(mutate).not.toHaveBeenCalled();
    expect(onRevocationWarning).not.toHaveBeenCalled();
    for (const [message] of stderr.mock.calls) expect(message).toMatch(/^Open .+ to sign in\.\n$/u);
    expectNoStdout();
  });

  it("preserves a legacy profile under the reserved name and stops login before contacting the issuer", async () => {
    const file = credentials();
    const legacy = { backend: "https://example.test", key: "test-user-profile" };
    file.setProfile("clifn-oauth", legacy);
    const fetcher = vi.fn(fetch);
    const auth = createCliAuth({ ...options, fetch: fetcher });
    const operations = [() => auth.login(login), () => auth.getAccessToken(), () => auth.logout()];
    for (const operation of operations) {
      await expect(operation()).rejects.toMatchObject({ code: "credential_profile_conflict" });
    }
    expect(file.getProfile("clifn-oauth")).toEqual(legacy);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps tokens off disk when the keychain is available and revokes both credentials before clearing them", async () => {
    const { auth, entries } = await loggedInWithKeychain();
    const file = readFileSync(credentials().path, "utf8");
    expect(file).not.toContain(initialAccessToken);
    expect(file).not.toContain(initialRefreshToken);
    expect(await auth.getAccessToken()).toBe(initialAccessToken);

    provider.state.failRevocation = true;
    await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unavailable" });
    expect(entries.size).toBe(1);
    provider.state.failRevocation = false;
    await auth.logout();
    await expectLoggedOutAndRevoked(auth, initialAccessToken);
    expect(provider.state.revocations).toEqual([initialRefreshToken, initialAccessToken]);
    expectNativeAndLocalStoresEmpty(entries);
  });

  it.each([true, false])("retries cleanup after a keychain delete fails on logout with revoke=%s", async (revoke) => {
    const { auth, entries, keychain } = await loggedInWithKeychain();
    failKeychainDelete(keychain);

    const logout = revoke ? auth.logout() : auth.logout({ revoke: false });
    await expect(logout).rejects.toMatchObject({
      code: "keychain_cleanup_incomplete",
      message: expect.stringContaining(`clifn:${clientId}`),
    });
    await expect(logout).rejects.not.toThrow(initialAccessToken);
    expect(credentials().listProfiles()).toEqual(["clifn-oauth"]);
    expect(entries.size).toBe(1);
    expect(provider.state.revocations).toEqual(revoke ? [initialRefreshToken, initialAccessToken] : []);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(revoke ? 401 : 204);
    const next = createCliAuth({ ...options, keychain, onRevocationWarning: vi.fn() });
    failKeychainDelete(keychain);
    await expect(next.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    expect(entries.size).toBe(1);
    await next.logout({ revoke });
    expectNativeAndLocalStoresEmpty(entries);
    expect(provider.state.revocations).toEqual(revoke ? [initialRefreshToken, initialAccessToken] : []);
  });

  it("warns when re-login leaves the superseded keychain entry behind", async () => {
    const { auth, entries, keychain, onRevocationWarning } = await loggedInWithKeychain();
    const file = credentials();
    const previous = file.getProfile("clifn-oauth");
    const { expectNoStdout } = captureOutput();
    failKeychainDelete(keychain);

    await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
    expectKeychainCleanupWarning(onRevocationWarning);
    expectNoStdout();
    expect(file.getProfile("clifn-oauth").key).not.toBe(previous.key);
    expect(entries.size).toBe(2);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
    await createCliAuth({ ...options, keychain }).logout();
    expectNativeAndLocalStoresEmpty(entries);
  });

  it("warns when re-login falls back to the file and cannot delete the attempted keychain write", async () => {
    const { auth, entries, keychain, onRevocationWarning } = await loggedInWithKeychain();
    // Some backends can report a failure after writing the credential.
    const save = keychain.set.getMockImplementation()!;
    const get = keychain.get.getMockImplementation()!;
    keychain.set.mockImplementation(async (service, account, value) => {
      await save(service, account, value);
      keychain.get.mockImplementation((service, key) => key === account
        ? Promise.reject(new Error("test-keychain-read-failure")) : get(service, key));
      throw new Error("test-keychain-write-failure");
    });
    failKeychainDelete(keychain);

    await expectReplacementLogin(auth, createCliAuth(options));
    expectKeychainCleanupWarning(onRevocationWarning);
    expectPrivateFile(credentials().path);
    expect(entries.size).toBe(1);
    keychain.get.mockImplementation(get);
    await expectLoggedOutAndRevoked(createCliAuth({ ...options, keychain }), initialAccessToken, replacementAccessToken);
    expect(entries.size).toBe(0);
  });

  describe.each(["disabled", "locked", "missing"] as const)("with a %s keychain session", (failure) => {
    it("serves only the replacement and retries revocation when the previous grant becomes readable", async () => {
      provider.state.independentRevocation = true;
      const { auth, keychain } = await unavailableKeychainAuth(failure);
      const { stderr, expectNoStdout } = captureOutput();
      await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "keychain_error" });

      const missing = failure === "missing";
      await expectReplacementLogin(auth);
      const file = credentials();
      expect(keychain.set).toHaveBeenCalledTimes(missing ? 2 : 1);
      if (missing) {
        expect(keychain.set).toHaveBeenLastCalledWith(
          `clifn:${clientId}`, file.getProfile("clifn-oauth").key, expect.stringContaining(replacementAccessToken),
        );
        expect(readFileSync(file.path, "utf8")).not.toContain(replacementAccessToken);
      } else {
        expectPrivateFile(file.path);
      }
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);

      keychain.get.mockReset();
      const restored = createCliAuth({ ...options, keychain });
      if (failure === "disabled") {
        await restored.login(login);
        await expect(restored.getAccessToken()).resolves.toBe("test-login-access-token-2");
      } else {
        await expectLoggedOutAndRevoked(restored, replacementAccessToken);
      }
      expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(missing);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(missing ? 204 : 401);
      expect(stderr).toHaveBeenCalledWith(missing
        ? "The previous keychain session could not be read. Its OAuth grant may remain active.\n"
        : "The issuer could not revoke all OAuth credentials. A bearer may stay valid until it expires.\n");
      expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining("may still hold OAuth credentials"));
      expectNoStdout();
    });
  });

  it("clears a pending unreadable grant on local-only logout without contacting the issuer", async () => {
    const { auth, keychain } = await unavailableKeychainAuth("locked");
    const { key } = credentials().getProfile("clifn-oauth");
    captureOutput();
    await expectReplacementLogin(auth);
    keychain.delete.mockClear();

    await auth.logout({ revoke: false });
    expect(keychain.delete).toHaveBeenCalledExactlyOnceWith(`clifn:${clientId}`, key);
    expectLocalProfileRemovedWithoutRevocation();
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(true);
  });

  it("revokes a retired keychain session and its superseded bearer after unlock", async () => {
    const { auth, keychain, entries } = await loggedInWithKeychain();
    await replaceWithSharedRefreshToken(auth);

    provider.state.reuseLoginRefreshToken = false;
    keychain.get.mockRejectedValue(new Error("test-keychain-locked"));
    await auth.login(login);
    const newestBearer = "test-login-access-token-2";
    await expect(auth.getAccessToken()).resolves.toBe(newestBearer);
    keychain.get.mockReset();

    await expectLoggedOutAndRevoked(auth, initialAccessToken, replacementAccessToken, newestBearer);
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(false);
    expectNativeAndLocalStoresEmpty(entries);
  });

  it("clears the local pointer and reports incomplete revocation for a missing keychain entry", async () => {
    const { auth } = await unavailableKeychainAuth("missing");
    await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unavailable" });
    expectLocalProfileRemovedWithoutRevocation();
    await expect(auth.logout()).resolves.toBeUndefined();
  });

  it.each(["login", "logout"] as const)("revokes the grant read before a native entry vanishes during %s", async (operation) => {
    provider.state.independentRevocation = true;
    const { auth, keychain, entries, onRevocationWarning } = await loggedInWithKeychain();
    keychain.get.mockImplementation(async (service, account) => {
      const key = `${service}/${account}`;
      const value = entries.get(key) ?? null;
      if (value?.includes(initialAccessToken)) entries.delete(key);
      return value;
    });

    if (operation === "login") await expectReplacementLogin(auth);
    else await auth.logout();
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(false);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
    expect(onRevocationWarning).not.toHaveBeenCalled();
    await auth.logout();
    expectNativeAndLocalStoresEmpty(entries);
  });

  it("reports incomplete revocation if a previously installed native entry vanishes before retry", async () => {
    const { auth, keychain, entries } = await loggedInWithKeychain();
    keychain.get.mockRejectedValue(new Error("test-keychain-locked"));
    await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unavailable" });
    entries.clear();
    keychain.get.mockReset();

    await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unavailable" });
    expectLocalProfileRemovedWithoutRevocation();
    await expect(auth.logout()).resolves.toBeUndefined();
  });

  it.each([
    ["login", "cancelled", "unique"],
    ["login", "account_lookup_failed", "unique"],
    ["login", "invalid_response", "unique"],
    ["login", "credential_store_error", "unique"],
    ["refresh", "credential_store_error", "unique"],
    ["refresh", "invalid_response", "unique"],
    ["login", "account_lookup_failed", "shared"],
    ["refresh", "invalid_response", "retry"],
  ] as const)("revokes a vanished native %s candidate after %s (%s)", async (operation, code, variant) => {
    provider.state.independentRevocation = true;
    const { auth: reader, keychain, entries, onRevocationWarning } = await loggedInWithKeychain();
    const { renewing, newBearer, newRefresh, start } = issuedExchange(operation);
    const abort = new AbortController();
    let candidateVanished = false;
    keychain.set.mockImplementation(async (service, account, value) => {
      const key = `${service}/${account}`;
      entries.set(key, value);
      if (candidateVanished || !value.includes(newBearer)) return;
      candidateVanished = entries.delete(key);
      if (code === "cancelled") abort.abort();
    });
    provider.state.reuseLoginRefreshToken = variant === "shared";
    if (variant === "retry") provider.state.failRevocation = newRefresh;
    if (code === "invalid_response") {
      const overrides = { expires_in: undefined };
      if (renewing) provider.state.refreshResponseOverrides = overrides;
      else provider.state.loginResponseOverrides = overrides;
    }
    const auth = code === "credential_store_error"
      // A refresh first moves the session to a fresh key: a journal write, then the pointer switch.
      ? failProfileWrite("setProfile", renewing ? 4 : 2, { keychain, onRevocationWarning })
      : createCliAuth({
        ...options, keychain, onRevocationWarning,
        resolveAccount: code === "account_lookup_failed" ? async () => { throw new Error(); } : undefined,
      });
    const { expectNoStdout } = captureOutput();

    await expect(start(auth, { signal: abort.signal })).rejects.toMatchObject({ code });
    expect(candidateVanished).toBe(true);
    await expectIssuedGrantRevoked({ newBearer, newRefresh }, { refreshActive: variant === "retry", shared: variant === "shared" });
    await expectPriorSessionKept(reader, renewing);

    if (variant === "retry") {
      expectRevocationWarning(onRevocationWarning);
      expect(entries.size).toBe(2);
      provider.state.failRevocation = false;
    } else {
      expect(onRevocationWarning).not.toHaveBeenCalled();
      // A shared bearer is kept in its keyed record.
      expect(entries.size).toBe(variant === "shared" ? 2 : 1);
      expect(credentials().getProfile("clifn-oauth").backend).toBe(`clifn-oauth-keychain${variant === "shared" ? "-cleanup" : ""}-v1`);
    }
    await reader.logout();
    expect(provider.hasActiveRefreshToken(newRefresh)).toBe(false);
    expect(await provider.tokenStatus(newBearer)).toBe(401);
    expectNativeAndLocalStoresEmpty(entries);
    expectNoStdout();
  });

  it.each(["login", "refresh"] as const)("revokes the issued %s grant when the journal cannot be read at install", async (operation) => {
    provider.state.independentRevocation = true;
    const { auth: reader, keychain, onRevocationWarning } = await loggedInWithKeychain();
    const { expectNoStdout } = captureOutput();
    const { renewing, newBearer, newRefresh, start } = issuedExchange(operation);
    let staged = false;
    const save = keychain.set.getMockImplementation()!;
    keychain.set.mockImplementation(async (service, account, value) => {
      await save(service, account, value);
      if (value.includes(newBearer)) staged = true;
    });
    const file = credentials();
    const read = file.getProfile.bind(file);
    let readsAfterStage = 0;
    const readsBeforeInstall = renewing ? 0 : 1; // Login reads the prior session after staging.
    vi.spyOn(file, "getProfile").mockImplementation((name) => {
      if (staged && readsAfterStage++ >= readsBeforeInstall) throw new Error("test-journal-read-failure");
      return read(name);
    });
    const auth = createAuthWithStore(file, { keychain, onRevocationWarning });

    await expect(start(auth)).rejects.toMatchObject({ code: "credential_store_error" });
    await expectIssuedGrantRevoked({ newBearer, newRefresh });
    await expectPriorSessionKept(reader, renewing);
    expect(onRevocationWarning).not.toHaveBeenCalled();
    expectNoStdout();
    await reader.logout();
  });

  it.each([
    { name: "staged file grant", backend: "file", candidate: "staged" },
    { name: "unstaged file grant with shared refresh", backend: "file", candidate: "unstaged", shared: true },
    { name: "staged native grant with shared refresh", backend: "native", candidate: "staged", shared: true },
    { name: "unstaged native grant", backend: "native", candidate: "unstaged" },
    { name: "keychain locked before and after exchange", backend: "native", candidate: "staged", lockedBeforeExchange: true },
    { name: "keychain locked with recovered staging writes", backend: "native", candidate: "unstaged", lockedBeforeExchange: true },
    { name: "staged native grant with retry", backend: "native", candidate: "staged", retryRevocation: true },
    { name: "unstaged native grant with retry", backend: "native", candidate: "unstaged", retryRevocation: true },
  ])("cleans up after losing access to the prior session: $name", async ({
    backend, candidate, shared = false, lockedBeforeExchange = false, retryRevocation = false,
  }) => {
    provider.state.independentRevocation = true;
    const native = backend === "native" ? memoryKeychain() : undefined;
    const keychain = native?.keychain ?? false;
    const reader = await loggedInAuth({ keychain });
    const file = credentials();
    const previousProfile = file.getProfile("clifn-oauth");
    const { start, newBearer } = issuedExchange("login");
    const newRefresh = shared ? initialRefreshToken : replacementRefreshToken;
    provider.state.reuseLoginRefreshToken = shared;
    if (retryRevocation) provider.state.failRevocation = newRefresh;
    const unstaged = candidate === "unstaged";
    const onRevocationWarning = vi.fn();
    const { expectNoStdout } = captureOutput();

    let stageWrites = 0;
    const write = file.setProfile.bind(file);
    vi.spyOn(file, "setProfile").mockImplementation((...args) => {
      stageWrites++;
      if (unstaged && stageWrites <= 2) throw new Error("test-credential-write-failure");
      write(...args);
    });
    if (native) {
      const get = native.keychain.get.getMockImplementation()!;
      native.keychain.get.mockImplementation(async (service, key) => {
        if (key === previousProfile.key && (lockedBeforeExchange || provider.state.codeExchanges === 2)) {
          throw new Error("test-keychain-read-failure");
        }
        return get(service, key);
      });
    } else {
      let readsAfterStaging = 0;
      const read = file.getProfile.bind(file);
      vi.spyOn(file, "getProfile").mockImplementation((name) => {
        // A failed write reads back once to check whether it committed.
        if (stageWrites === (unstaged ? 2 : 1) && readsAfterStaging++ === (unstaged ? 1 : 0)) {
          throw new Error("test-journal-read-failure");
        }
        return read(name);
      });
    }

    const auth = createAuthWithStore(file, { keychain, onRevocationWarning, async resolveAccount() { throw new Error(); } });
    const code = !native || unstaged ? "credential_store_error" : "account_lookup_failed";
    await expect(start(auth)).rejects.toMatchObject({ code });
    expect(provider.state.codeExchanges).toBe(2);
    if (lockedBeforeExchange) {
      expect(provider.state.revocationAttempts).toEqual([]);
      expect(await provider.tokenStatus(newBearer)).toBe(204);
      expect(provider.hasActiveRefreshToken(newRefresh)).toBe(true);
    } else {
      await expectIssuedGrantRevoked({ newBearer, newRefresh }, { refreshActive: shared || retryRevocation, shared });
    }

    if (lockedBeforeExchange || retryRevocation) {
      expectRevocationWarning(onRevocationWarning);
      expect(native?.entries.size).toBe(2);
      expect(credentials().getProfile("clifn-oauth").backend).toBe("clifn-oauth-keychain-cleanup-v1");
    } else {
      expect(onRevocationWarning).not.toHaveBeenCalled();
      // A shared bearer is kept in its keyed record.
      if (shared) expect(credentials().getProfile("clifn-oauth").backend).toBe("clifn-oauth-keychain-cleanup-v1");
      else expect(credentials().getProfile("clifn-oauth")).toEqual(previousProfile);
    }
    native?.keychain.get.mockReset();
    await expectPriorSessionKept(reader, false);
    provider.state.failRevocation = false;
    await reader.logout();
    await expectIssuedGrantRevoked({ newBearer, newRefresh });
    expect(credentials().listProfiles()).toEqual([]);
    expectNoStdout();
  });

  it.each(["logout", "login"] as const)("reports a missing pending native candidate once during %s", async (operation) => {
    provider.state.independentRevocation = true;
    const { auth, keychain, entries, onRevocationWarning } = await loggedInWithKeychain();
    const { expectNoStdout } = captureOutput();
    provider.state.failRevocation = replacementRefreshToken;
    const failing = createCliAuth({ ...options, keychain, onRevocationWarning, async resolveAccount() { throw new Error(); } });
    await expect(failing.login(login)).rejects.toMatchObject({ code: "account_lookup_failed" });
    expect(provider.hasActiveRefreshToken(replacementRefreshToken)).toBe(true);
    const candidate = [...entries].find(([, value]) => value.includes(replacementRefreshToken));
    expect(candidate).toBeDefined();
    entries.delete(candidate![0]);
    provider.state.failRevocation = false;
    onRevocationWarning.mockClear();

    if (operation === "logout") await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unavailable" });
    else {
      await auth.login(login);
      expectRevocationWarning(onRevocationWarning);
    }
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(false);
    expect(provider.hasActiveRefreshToken(replacementRefreshToken)).toBe(true);
    await expect(auth.logout()).resolves.toBeUndefined();
    expectNativeAndLocalStoresEmpty(entries);
    expectNoStdout();
  });

  describe.each(["locked", "disabled"] as const)("with a %s keychain", (failure) => {
    it("keeps the profile for revocation after access to the keychain is restored", async () => {
      const { auth, keychain } = await unavailableKeychainAuth(failure);
      const file = credentials();
      const logout = auth.logout();
      await expect(logout).rejects.toMatchObject({ code: "revocation_unavailable" });
      expect(file.listProfiles()).toEqual(["clifn-oauth"]);
      await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
      await expect(logout).rejects.toThrow(
        "The keychain session could not be read. Unlock the keychain and retry logout, or remove local credentials with logout({ revoke: false }).",
      );
      expect(provider.state.revocations).toEqual([]);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);

      keychain.get.mockReset();
      const unlocked = createCliAuth({ ...options, keychain });
      await expectLoggedOutAndRevoked(unlocked, initialAccessToken);
      expect(provider.state.revocations).toEqual([initialRefreshToken, initialAccessToken]);
      expect(file.listProfiles()).toEqual([]);
    });

    it("allows local-only logout when the keychain cannot be read", async () => {
      const { auth, keychain } = await unavailableKeychainAuth(failure);
      const logout = auth.logout({ revoke: false });
      if (failure === "disabled") {
        await expect(logout).rejects.toMatchObject({ code: "keychain_cleanup_incomplete" });
        await createCliAuth({ ...options, keychain }).logout({ revoke: false });
      } else {
        await expect(logout).resolves.toBeUndefined();
      }
      expectLocalProfileRemovedWithoutRevocation();
    });
  });

  it.each([
    ["before", false],
    ["before", true],
    ["after", false],
    ["after", true],
  ] as const)("keeps a rotation when keychain writes fail %s the provider refreshes (delete fails: %s)", async (stage, deleteFails) => {
    const { auth, entries, keychain, onRevocationWarning } = await loggedInWithKeychain();
    const fail = () => keychain.set.mockRejectedValue(new Error("test-keychain-write-failure"));
    if (stage === "before") fail();
    else provider.state.beforeRefreshResponse = async () => { fail(); };
    if (deleteFails) keychain.delete.mockRejectedValue(new Error(initialAccessToken));

    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).resolves.toBe("test-access-token-1");
    // Once the refresh marker reaches a fresh key, that key and the login's key wait for cleanup.
    expect(entries.size).toBe(deleteFails ? (stage === "after" ? 2 : 1) : 0);
    expect(provider.state.refreshRequests).toBe(1);
    expectPrivateFile(credentials().path);
    const reader = createCliAuth({ ...options, keychain });
    if (deleteFails) {
      expectKeychainCleanupWarning(onRevocationWarning);
      keychain.delete.mockReset();
      await expect(reader.getAccessToken()).resolves.toBe("test-access-token-1");
      expect(entries.size).toBe(0);
      await reader.logout({ revoke: false });
      expect(credentials().listProfiles()).toEqual([]);
    } else {
      await expect(reader.getAccessToken()).resolves.toBe("test-access-token-1");
      expect(onRevocationWarning).not.toHaveBeenCalled();
      await expectLoggedOutAndRevoked(auth, "test-access-token-1");
    }
  });

  it("refreshes before expiry and persists the rotated token for the next invocation", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const auth = await loggedInAuth();
    expect(await auth.getAccessToken()).toBe(initialAccessToken);
    vi.mocked(Date.now).mockReturnValue(now + 57_000);
    expect(await auth.getAccessToken()).toBe("test-access-token-1");
    expect(await createCliAuth(options).getAccessToken()).toBe("test-access-token-1");
    expect(provider.state.refreshRequests).toBe(1);
  });

  it.each([
    ["equal to the new access token", "test-access-token-1", true],
    ["containing the rotated refresh token", "memotron:test-refresh-token-1:read", true],
    ["containing the retained refresh token", `memotron:${initialRefreshToken}:read`, false],
    ["equal to a retained refresh token containing a space", spacedRefreshToken, false, spacedRefreshToken],
  ] as const)("rejects a refresh scope %s without committing the response", async (_case, scope, rotate, refreshToken = initialRefreshToken) => {
    provider.state.firstRefreshToken = refreshToken;
    const auth = await loggedInAuth();
    provider.state.responseScope = `memotron:read ${scope}`;
    provider.state.rotateRefreshToken = rotate;
    const { expectNoStdout } = captureOutput();

    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).rejects.toMatchObject({ code: "invalid_response" });
    expect(readFileSession()).toMatchObject({
      accessToken: initialAccessToken,
      refreshToken,
      refreshPending: true,
      scopes: ["memotron:read"],
    });
    expect(await provider.tokenStatus(rotatedAccessToken)).toBe(401);
    if (!rotate) expect(provider.hasActiveRefreshToken(refreshToken)).toBe(false);
    expectNoStdout();
    await expectRefreshRequiresLogin();
  });

  it.each(["revoked", "retry", "write failure", "unchanged refresh token"] as const)("cleans up a rotation after %s", async (outcome) => {
    provider.state.independentRevocation = true;
    let auth = await loggedInAuth();
    if (outcome === "write failure") auth = failProfileWrite("setProfile", 2);
    else provider.state.refreshResponseOverrides = { expires_in: undefined };
    if (outcome === "unchanged refresh token") {
      provider.state.rotateRefreshToken = false;
      provider.state.refreshResponseOverrides.refresh_token = initialRefreshToken;
    }
    provider.state.failRevocation = outcome === "retry";

    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).rejects.toMatchObject({
      code: outcome === "write failure" ? "credential_store_error" : "invalid_response",
    });
    const retry = outcome === "retry";
    expect(await provider.tokenStatus(rotatedAccessToken)).toBe(retry ? 204 : 401);
    expect(provider.hasActiveRefreshToken(rotatedRefreshToken)).toBe(retry);
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(false);
    await expectRefreshRequiresLogin();

    provider.state.failRevocation = false;
    await expectLoggedOutAndRevoked(auth, initialAccessToken, rotatedAccessToken);
    expect(provider.hasActiveRefreshToken(rotatedRefreshToken)).toBe(false);
  });

  it("keeps the rotated grant when the store reports an error after committing it", async () => {
    await loggedInAuth();
    const auth = failProfileWrite("setProfile", 2, { afterCommit: true });
    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).resolves.toBe(rotatedAccessToken);
    expect(await provider.tokenStatus(rotatedAccessToken)).toBe(204);
    await expectLoggedOutAndRevoked(auth, rotatedAccessToken);
  });

  it.each([
    { operation: "login", shared: false, retry: false },
    { operation: "login", shared: true, retry: false },
    { operation: "refresh", shared: false, retry: false },
    { operation: "refresh", shared: true, retry: false },
    { operation: "refresh", shared: false, retry: true },
  ] as const)("revokes an unstaged $operation grant when both writes fail (shared: $shared, revocation retry: $retry)", async ({
    operation, shared, retry,
  }) => {
    provider.state.independentRevocation = true;
    const reader = await loggedInAuth();
    const { expectNoStdout } = captureOutput();
    const onRevocationWarning = vi.fn();
    const { renewing, newBearer, newRefresh, start } = issuedExchange(operation);
    provider.state.reuseLoginRefreshToken = shared;
    provider.state.rotateRefreshToken = !shared;
    if (retry) provider.state.failRevocation = newRefresh;
    const auth = failProfileWrite("setProfile", renewing ? [2, 3] : [1, 2], { onRevocationWarning });

    await expect(start(auth)).rejects.toMatchObject({ code: "credential_store_error" });
    await expectIssuedGrantRevoked({ newBearer, newRefresh }, { refreshActive: retry, shared: shared && !renewing });
    await expectPriorSessionKept(reader, renewing, !renewing || shared);
    if (!renewing) await expect(reader.getAccessToken({ rejectedToken: initialAccessToken })).resolves.toBe(rotatedAccessToken);
    if (retry) {
      expectRevocationWarning(onRevocationWarning);
      provider.state.failRevocation = false;
    } else expect(onRevocationWarning).not.toHaveBeenCalled();
    await reader.logout();
    if (retry) {
      await expectIssuedGrantRevoked({ newBearer, newRefresh });
      expect(credentials().listProfiles()).toEqual([]);
    }
    expectNoStdout();
  });

  it.each(["expired", "revoked"] as const)("clears a session whose refresh grant is %s", async (failure) => {
    const auth = await loggedInAuth();
    if (failure === "expired") provider.state.refreshError = failure;
    else provider.revokeGrant(initialAccessToken);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(failure === "expired" ? 204 : 401);
    await expectRenewalClearsSession(auth);
    await expectRefreshRequiresLogin();
    expect(provider.state.revocations).toEqual([initialRefreshToken, initialAccessToken]);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
  });

  it("warns if clearing an invalid refresh grant leaves a native credential behind", async () => {
    const { auth, entries, keychain, onRevocationWarning } = await loggedInWithKeychain();
    provider.state.refreshError = "expired";
    const { expectNoStdout } = captureOutput();
    failKeychainDelete(keychain);

    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).rejects.toMatchObject({ code: "login_required" });
    expectKeychainCleanupWarning(onRevocationWarning);
    expectNoStdout();
    expect(entries.size).toBe(1);
    await createCliAuth({ ...options, keychain }).logout();
    expect(entries.size).toBe(0);
  });

  it("attempts revocation before clearing an access-only session that needs renewal", async () => {
    const auth = await loggedInAccessOnlyAuth();
    await expectRenewalClearsSession(auth);
    expect(provider.state.refreshRequests).toBe(0);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
  });

  it.each(["invalid_grant", "access-only"] as const)("keeps the bearer for cleanup when %s cannot be renewed or revoked", async (reason) => {
    provider.state.independentRevocation = true;
    provider.state.accessOnly = reason === "access-only";
    const auth = await loggedInAuth();
    if (reason === "invalid_grant") provider.state.refreshError = "expired";
    provider.state.accessRevocationError = "temporarily_unavailable";

    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).rejects.toMatchObject({ code: "login_required" });
    const reader = createCliAuth(options);
    await expectLoginRequiredWithLiveBearer(reader);
    provider.state.accessRevocationError = undefined;
    await expectLoggedOutAndRevoked(reader, initialAccessToken);
    const revoked = reason === "invalid_grant" ? [initialRefreshToken, initialAccessToken] : [initialAccessToken];
    expect(provider.state.revocations).toEqual(revoked);
  });

  it.each(["revoked", "retry", "unsupported", "journal failure"] as const)("cleans an invalid refresh grant with %s", async (result) => {
    provider.state.independentRevocation = true;
    const onRevocationWarning = vi.fn();
    const reader = await loggedInAuth();
    const current = await reader.getAccessToken({ rejectedToken: initialAccessToken });
    const auth = result === "journal failure"
      ? failProfileWrite("setProfile", [2, 3, 4], { onRevocationWarning })
      : createCliAuth({ ...options, onRevocationWarning });
    const retry = result === "retry" || result === "journal failure";
    provider.state.refreshError = "expired";
    if (retry) provider.state.failRevocation = initialAccessToken;
    if (result === "unsupported") provider.state.unsupportedRevocationToken = initialAccessToken;

    await expect(auth.getAccessToken({ rejectedToken: current })).rejects.toMatchObject({ code: "login_required" });
    await expect(reader.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    expect(provider.state.refreshRequests).toBe(2);
    expect(await provider.tokenStatus(current)).toBe(401);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(result === "revoked" ? 401 : 204);
    expect(provider.hasActiveRefreshToken(rotatedRefreshToken)).toBe(false);
    const attempts = [rotatedRefreshToken, current, initialAccessToken];
    expect(provider.state.revocationAttempts).toEqual(attempts);
    expect(credentials().listProfiles()).toEqual(retry ? ["clifn-oauth"] : []);

    if (result === "revoked") expect(onRevocationWarning).not.toHaveBeenCalled();
    else if (result === "unsupported") expectRevocationWarning(onRevocationWarning, "revocation_unsupported");
    else if (result === "retry") expectRevocationWarning(onRevocationWarning);
    else expect(onRevocationWarning.mock.calls.map(([warning]) => warning.code))
      .toEqual(["revocation_unavailable", "credential_store_error"]);

    provider.state.failRevocation = false;
    if (retry) await expectLoggedOutAndRevoked(reader, initialAccessToken, current);
    if (result === "retry") expect(provider.state.revocationAttempts).toEqual([...attempts, initialAccessToken]);
    expect(credentials().listProfiles()).toEqual([]);
  });

  it.each(["account", "scope"] as const)("rejects a login %s containing a bearer pending cleanup after invalid refresh", async (output) => {
    provider.state.independentRevocation = true;
    const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
    const current = await stageFailedRefreshRevocation(auth);

    const replacement = createCliAuth({ ...options, resolveAccount: async () => output === "account" ? current : null });
    if (output === "scope") provider.state.responseScope = current;
    await expect(replacement.login(login)).rejects.toMatchObject({ code: output === "account" ? "account_lookup_failed" : "invalid_response" });
    expect(await provider.tokenStatus(replacementAccessToken)).toBe(401);
    expect(await provider.tokenStatus(current)).toBe(204);
    provider.state.failRevocation = false;
    await expectLoggedOutAndRevoked(auth, current);
  });

  it("lets re-login retry a retained bearer whose revocation failed when the grant became unrenewable", async () => {
    provider.state.independentRevocation = true;
    const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
    const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
    provider.state.refreshError = "expired";
    provider.state.failRevocation = initialAccessToken;
    await expect(auth.getAccessToken({ rejectedToken: current })).rejects.toMatchObject({ code: "login_required" });
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
    provider.state.failRevocation = false;
    await expectReplacementRevokesPrior(auth, initialAccessToken);
  });

  it.each(["readable", "unreadable"] as const)("keeps a retained bearer of the installed grant when a failed same-grant login returns it (%s journal)", async (journal) => {
    provider.state.independentRevocation = true;
    provider.state.rotateRefreshToken = false;
    const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
    const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
    provider.state.reuseLoginRefreshToken = true;
    provider.state.loginResponseOverrides = { access_token: initialAccessToken };
    const file = credentials();
    const resolveAccount = async () => {
      if (journal === "unreadable") vi.spyOn(file, "getProfile").mockImplementation(() => { throw new Error("test-credential-read-failure"); });
      throw new Error("test-account-lookup-failure");
    };
    const replacement = createAuthWithStore(file, { resolveAccount, onRevocationWarning: vi.fn() });
    await expect(replacement.login(login)).rejects.toMatchObject({ code: "account_lookup_failed" });
    if (journal === "unreadable") vi.mocked(file.getProfile).mockRestore();
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(true);
    await expect(auth.getAccessToken()).resolves.toBe(current);
    await expectLoggedOutAndRevoked(auth, initialAccessToken, current);
  });

  it("keeps a reissued bearer's retained record when a same-grant login is cancelled before install", async () => {
    provider.state.independentRevocation = true;
    provider.state.rotateRefreshToken = false;
    const { keychain } = await loggedInWithKeychain();
    const auth = createCliAuth({ ...options, keychain, onRevocationWarning: vi.fn() });
    const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
    provider.state.reuseLoginRefreshToken = true;
    provider.state.loginResponseOverrides = { access_token: initialAccessToken };
    const controller = new AbortController();
    const set = keychain.set.getMockImplementation()!;
    keychain.set.mockImplementation(async (service, key, value) => {
      await set(service, key, value);
      if (value.includes("cleanupBearers") && value.includes(current)) controller.abort();
    });
    await expect(auth.login({ ...login, signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
    await expect(auth.getAccessToken()).resolves.toBe(current);
    await expectLoggedOutAndRevoked(auth, initialAccessToken, current);
  });

  it.each([
    { failure: "cancellation after staging", code: "cancelled", writes: [] },
    { failure: "account lookup failure", code: "account_lookup_failed", writes: [] },
    { failure: "install write failure", code: undefined, writes: [3] },
    { failure: "record write failure", code: "account_lookup_failed", writes: [2, 3] },
  ])("keeps a bearer issued in the installed grant for logout after $failure", async ({ failure, code, writes }) => {
    const issuedBearer = "test-login-access-token-1";
    provider.state.cascadeAccessRevocation = true;
    const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
    provider.state.reuseLoginRefreshToken = true;
    const controller = new AbortController();
    const onRevocationWarning = vi.fn();
    const resolveAccount = failure === "install write failure" ? undefined : async () => {
      if (code === "cancelled") controller.abort();
      else throw new Error("test-account-lookup-failure");
      return null;
    };
    const replacement = failProfileWrite("setProfile", writes, { onRevocationWarning, resolveAccount });
    await expect(replacement.login({ ...login, signal: controller.signal })).rejects.toMatchObject(code ? { code } : {});
    expect(provider.state.revocationAttempts).not.toContain(issuedBearer);
    expect(await provider.tokenStatus(issuedBearer)).toBe(204);
    // Without a committed record the staged copy stays for logout and the warning is reported.
    expect(retainedBearers().includes(issuedBearer)).toBe(failure !== "record write failure");
    if (failure === "record write failure") {
      expect(onRevocationWarning).toHaveBeenCalledWith(expect.objectContaining({ code: "revocation_unavailable" }));
    }
    vi.restoreAllMocks();
    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).resolves.toEqual(expect.any(String));
    await auth.logout();
    expect(provider.state.revocationAttempts).toContain(issuedBearer);
    expect(await provider.tokenStatus(issuedBearer)).toBe(401);
    expect(credentials().listProfiles()).toEqual([]);
  });

  it("cancels re-login during the pending grant scan before resolving the account", async () => {
    provider.state.independentRevocation = true;
    const { keychain } = await loggedInWithKeychain();
    const auth = createCliAuth({ ...options, keychain, onRevocationWarning: vi.fn() });
    const current = await stageFailedRefreshRevocation(auth);

    const controller = new AbortController();
    const get = keychain.get.getMockImplementation()!;
    keychain.get.mockImplementation(async (service, key) => {
      const value = await get(service, key);
      if (provider.state.codeExchanges === 2 && value?.includes(current)) controller.abort();
      return value;
    });
    const resolveAccount = vi.fn(async () => null);
    const replacement = createCliAuth({ ...options, keychain, resolveAccount, onRevocationWarning: vi.fn() });
    await expect(replacement.login({ ...login, signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(resolveAccount).not.toHaveBeenCalled();
    expect(await provider.tokenStatus(replacementAccessToken)).toBe(401);
    expect(await provider.tokenStatus(current)).toBe(204);
    provider.state.failRevocation = false;
    await expectLoggedOutAndRevoked(auth, current);
  });

  it("revokes a pending grant from the login scan's copy when its native entry vanishes before the sweep", async () => {
    provider.state.independentRevocation = true;
    const { expectNoStdout } = captureOutput();
    const { keychain, entries } = await loggedInWithKeychain();
    const onRevocationWarning = vi.fn();
    const auth = createCliAuth({ ...options, keychain, onRevocationWarning });
    const current = await stageFailedRefreshRevocation(auth);
    provider.state.failRevocation = false;
    onRevocationWarning.mockClear();

    let reads = 0;
    const get = keychain.get.getMockImplementation()!;
    keychain.get.mockImplementation(async (service, key) => {
      const value = await get(service, key);
      return value?.includes(current) && ++reads > 1 ? null : value;
    });
    await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
    expect(reads).toBeGreaterThan(0);
    expect(await provider.tokenStatus(current)).toBe(401);
    expect(onRevocationWarning).not.toHaveBeenCalled();
    keychain.get.mockImplementation(get);
    await expectLoggedOutAndRevoked(auth, replacementAccessToken);
    expectNativeAndLocalStoresEmpty(entries);
    expectNoStdout();
  });

  it.each([
    ["temporarily_unavailable", "temporarily_unavailable", true],
    ["unknown", "http_error", false],
    ["server_error", "server_error", false],
  ] as const)("handles a server refresh response with %s", async (issuerError, code, canRetry) => {
    const auth = await loggedInAuth();
    const request = { rejectedToken: initialAccessToken };
    provider.state.refreshError = issuerError;
    await expect(auth.getAccessToken(request)).rejects.toMatchObject({ code });
    provider.state.refreshError = undefined;
    if (!canRetry) {
      await expectRefreshRequiresLogin();
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      await expectLoggedOutAndRevoked(auth, initialAccessToken);
    } else {
      await expect(createCliAuth(options).getAccessToken(request)).resolves.toBe("test-access-token-2");
      expect(provider.state.refreshRequests).toBe(2);
      expect(provider.state.codeExchanges).toBe(1);
    }
  });

  it("preserves revocation data without replaying a refresh whose response was lost", async () => {
    const auth = await loggedInAuth();
    provider.state.loseRefreshResponse = true;
    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).rejects.toMatchObject({ code: "network_error" });
    await expectRefreshRequiresLogin();
    await auth.logout();
    expect(provider.state.revocations).toContain(initialRefreshToken);
  });

  it("revokes the superseded grant and rejects a retry from that session", async () => {
    const auth = await loggedInAuth();
    const staleToken = await auth.getAccessToken({ rejectedToken: initialAccessToken });
    expect(await provider.tokenStatus(staleToken)).toBe(204);
    await expectReplacementLogin(auth);
    expect(await provider.tokenStatus(replacementAccessToken)).toBe(204);
    await expect(auth.getAccessToken({ rejectedToken: staleToken })).rejects.toMatchObject({ code: "session_changed" });
    expect(provider.state.refreshRequests).toBe(1);
    expect(await provider.tokenStatus(staleToken)).toBe(401);
    await expectLoggedOutAndRevoked(auth, replacementAccessToken);
  });

  it.each(["keychain read", "account lookup", "token response", "shared refresh token"] as const)(
    "cancels re-login during %s without replacing or revoking the installed session",
    async (checkpoint) => {
      provider.state.independentRevocation = true;
      const { keychain } = await loggedInWithKeychain();
      const controller = new AbortController();
      const activeKey = credentials().getProfile("clifn-oauth").key;
      provider.state.reuseLoginRefreshToken = checkpoint === "shared refresh token";
      if (checkpoint === "keychain read") {
        const get = keychain.get.getMockImplementation()!;
        keychain.get.mockImplementation(async (service, key) => {
          const value = await get(service, key);
          if (key === activeKey && provider.state.codeExchanges === 2) controller.abort();
          return value;
        });
      }
      const auth = createCliAuth({
        ...options, keychain,
        async resolveAccount() {
          if (checkpoint === "account lookup" || checkpoint === "shared refresh token") {
            controller.abort();
            controller.signal.throwIfAborted();
          }
          return null;
        },
        async fetch(input, init) {
          const response = await fetch(input, init);
          if (checkpoint === "token response" && new URL(String(input)).pathname.endsWith("/token")) {
            const json = response.json.bind(response);
            response.json = async () => {
              const data: unknown = await json();
              controller.abort();
              return data;
            };
          }
          return response;
        },
      });
      await expect(auth.login({ ...login, signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
      expect(provider.state.codeExchanges).toBe(2);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      await expect(auth.getAccessToken()).resolves.toBe(initialAccessToken);
      const shared = checkpoint === "shared refresh token";
      expect(await provider.tokenStatus(replacementAccessToken)).toBe(shared ? 204 : 401);
      expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(true);
      if (shared) {
        await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).resolves.toBe(rotatedAccessToken);
        await expectLoggedOutAndRevoked(auth, replacementAccessToken);
      }
    },
  );

  it.each([true, false])("revokes superseded bearers on logout (rotate refresh token: %s)", async (rotate) => {
    const { expectNoStdout } = captureOutput();
    const auth = await loggedInAuth();
    await replaceWithSharedRefreshToken(auth);
    provider.state.rotateRefreshToken = rotate;
    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).rejects.toMatchObject({ code: "session_changed" });
    const rotated = await auth.getAccessToken({ rejectedToken: replacementAccessToken });
    const current = await auth.getAccessToken({ rejectedToken: rotated });
    expect(provider.state.revocationAttempts).toEqual([]);
    await expectLoggedOutAndRevoked(createCliAuth(options), replacementAccessToken, rotated, current, initialAccessToken);
    expect(provider.hasActiveRefreshToken(rotate ? "test-refresh-token-2" : initialRefreshToken)).toBe(false);
    expect(credentials().listProfiles()).toEqual([]);
    expectNoStdout();
  });

  describe("retained bearers decided from the journal state", () => {
    const cleanupBackend = "clifn-oauth-keychain-cleanup-v1";

    type Pending = { id: string; retained?: true; bearer?: { hash: string; expiryTick?: number } }[];

    function pendingOf(profile?: credentialModule.CredentialProfile): Pending {
      if (profile?.backend !== cleanupBackend) return [];
      return JSON.parse(Buffer.from(profile.key, "base64url").toString("utf8")).pending;
    }

    const recordsOf = (token: string) =>
      pendingOf(credentials().getProfile("clifn-oauth")).filter(({ bearer }) => bearer?.hash === tokenHash(token));
    const retainedIds = (profile?: credentialModule.CredentialProfile) =>
      pendingOf(profile).filter(({ retained }) => retained).map(({ id }) => id);
    const removesRetained = (saved: Pending, next: Pending) =>
      saved.some(({ id, retained }) => retained && !next.some((entry) => entry.id === id && entry.retained));
    /** A write that renews a retained bearer's deadline, in place or as a new record. */
    const renewsRetained = (saved: Pending, next: Pending) =>
      next.some(({ id, bearer }) => bearer && saved.some((entry) => entry.id === id && entry.bearer?.expiryTick !== bearer.expiryTick)) ||
      next.some(({ id, retained }) => retained && !saved.some((entry) => entry.id === id));

    /** Fail every state write of this store that matches. */
    function failStateWrites(fails: (saved: Pending, next: Pending) => boolean, overrides: Partial<CliAuthOptions> = {}) {
      const file = credentials();
      const write = file.setProfile.bind(file);
      vi.spyOn(file, "setProfile").mockImplementation((name, profile) => {
        const saved = credentials().listProfiles().includes(name) ? credentials().getProfile(name) : undefined;
        if (fails(pendingOf(saved), pendingOf(profile))) throw new Error("test-credential-write-failure");
        write(name, profile);
      });
      return createAuthWithStore(file, { onRevocationWarning: vi.fn(), ...overrides });
    }

    async function refreshedWithUnreadableRetained({ unreadable = "retained", sharedGrant = false }: {
      unreadable?: "retained" | "active";
      sharedGrant?: boolean;
    } = {}) {
      provider.state.independentRevocation = true;
      if (sharedGrant) provider.state.rotateRefreshToken = false;
      const { auth, keychain, entries } = await loggedInWithKeychain();
      const rotated = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      provider.state.reuseLoginRefreshToken = sharedGrant;
      // The state identifies the keychain-backed retained bearer by hash only.
      expect(JSON.stringify(readFileSession())).not.toContain(initialAccessToken);
      const [retainedKey] = retainedIds(credentials().getProfile("clifn-oauth"));
      const key = unreadable === "retained" ? retainedKey : readFileSession().active.key;
      const get = keychain.get.getMockImplementation()!;
      keychain.get.mockImplementation(async (service, account) => {
        if (account === key) throw new Error("test-keychain-entry-unreadable");
        return get(service, account);
      });
      return { auth, keychain, entries, retainedKey, rotated, restore: () => keychain.get.mockImplementation(get) };
    }

    it.each(["account", "scope"] as const)("rejects a login whose %s echoes an unreadable retained bearer", async (output) => {
      const { expectNoStdout } = captureOutput();
      const { keychain, rotated } = await refreshedWithUnreadableRetained();
      if (output === "scope") provider.state.responseScope = `memotron:${initialAccessToken}-read`;
      const next = createCliAuth({
        ...options, keychain, onRevocationWarning: vi.fn(),
        resolveAccount: async () => output === "account" ? `acct-${initialAccessToken}` : null,
      });
      await expect(next.login(login)).rejects.toMatchObject({ code: output === "account" ? "account_lookup_failed" : "invalid_response" });
      expect(await provider.tokenStatus(replacementAccessToken)).toBe(401);
      await expect(next.getAccessToken()).resolves.toBe(rotated);
      expectNoStdout();
    });

    it("never revokes an unreadable retained bearer that a failed same-grant login reissues", async () => {
      const { auth, keychain, rotated, restore } = await refreshedWithUnreadableRetained({ sharedGrant: true });
      provider.state.loginResponseOverrides = { access_token: initialAccessToken, expires_in: "not-a-number" };
      const next = createCliAuth({ ...options, keychain, onRevocationWarning: vi.fn() });
      await expect(next.login(login)).rejects.toMatchObject({ code: "invalid_response" });
      expect(provider.state.revocationAttempts).not.toContain(initialAccessToken);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(true);
      await expect(auth.getAccessToken()).resolves.toBe(rotated);
      restore();
      await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated);
      expect(credentials().listProfiles()).toEqual([]);
    });

    it.each(["unreadable entry", "failed release write"] as const)(
      "lets re-login revoke the retained bearers of a grant that became unrenewable (%s)",
      async (failure) => {
        const { auth, keychain, rotated, restore } = await refreshedWithUnreadableRetained();
        if (failure === "failed release write") {
          restore();
          provider.state.failRevocation = initialAccessToken;
        }
        provider.state.refreshError = "expired";
        const renewing = failure === "unreadable entry" ? auth : failStateWrites(removesRetained, { keychain });
        await expect(renewing.getAccessToken({ rejectedToken: rotated })).rejects.toMatchObject({ code: "login_required" });
        expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
        restore();
        provider.state.failRevocation = false;
        provider.state.refreshError = undefined;
        await expectReplacementRevokesPrior(auth, initialAccessToken);
      },
    );

    it("screens login output for a released bearer whose entry stays unreadable", async () => {
      const { expectNoStdout } = captureOutput();
      const { auth, rotated, restore } = await refreshedWithUnreadableRetained();
      provider.state.refreshError = "expired";
      await expect(auth.getAccessToken({ rejectedToken: rotated })).rejects.toMatchObject({ code: "login_required" });
      provider.state.refreshError = undefined;
      provider.state.responseScope = `memotron:${initialAccessToken}-read`;
      await expect(auth.login(login)).rejects.toMatchObject({ code: "invalid_response" });
      expectNoStdout();
      restore();
      provider.state.responseScope = "memotron:read";
      await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
    });

    it("keeps retained bearers when a login with the same refresh token replaces an unreadable session", async () => {
      const { keychain, rotated, restore } = await refreshedWithUnreadableRetained({ unreadable: "active", sharedGrant: true });
      const next = createCliAuth({ ...options, keychain, onRevocationWarning: vi.fn() });
      await expect(next.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
      expect(provider.state.revocationAttempts).not.toContain(initialAccessToken);
      expect(await provider.tokenStatus(replacementAccessToken)).toBe(204);
      restore();
      await expectLoggedOutAndRevoked(next, initialAccessToken, rotated, replacementAccessToken);
    });

    it("keeps a retained bearer protected when the journal fails after the login scan", async () => {
      const { keychain, rotated, restore } = await refreshedWithUnreadableRetained({ sharedGrant: true });
      provider.state.loginResponseOverrides = { access_token: initialAccessToken };
      const file = credentials();
      const resolveAccount = async () => {
        vi.spyOn(file, "getProfile").mockImplementation(() => { throw new Error("test-credential-read-failure"); });
        throw new Error("test-account-lookup-failure");
      };
      const next = createAuthWithStore(file, { keychain, resolveAccount, onRevocationWarning: vi.fn() });
      await expect(next.login(login)).rejects.toMatchObject({ code: "account_lookup_failed" });
      vi.mocked(file.getProfile).mockRestore();
      restore();
      expect(provider.state.revocationAttempts).not.toContain(initialAccessToken);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      const auth = createCliAuth({ ...options, keychain });
      await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated);
    });

    it.each(["supersession", "failed login"] as const)("rewrites a reissued bearer's one record when its native copy is gone (%s)", async (reissue) => {
      const { auth, entries, retainedKey, rotated, restore } = await refreshedWithUnreadableRetained({ sharedGrant: reissue === "failed login" });
      restore();
      entries.delete(`clifn:${clientId}/${retainedKey}`);
      let current = rotated;
      if (reissue === "supersession") {
        provider.state.refreshResponseOverrides = { access_token: initialAccessToken };
        await expect(auth.getAccessToken({ rejectedToken: rotated })).resolves.toBe(initialAccessToken);
        provider.state.refreshResponseOverrides = {};
        current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      } else {
        provider.state.loginResponseOverrides = { access_token: initialAccessToken, expires_in: "not-a-number" };
        await expect(auth.login(login)).rejects.toMatchObject({ code: "invalid_response" });
      }
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      // The upsert rewrote the vanished copy, so logout revokes the bearer from its one record.
      await auth.logout();
      for (const token of [initialAccessToken, rotated, current]) expect(await provider.tokenStatus(token)).toBe(401);
      expect(credentials().listProfiles()).toEqual([]);
    });

    it("keeps retained bearers when the same bearer signs in again with a rotated refresh token", async () => {
      provider.state.independentRevocation = true;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      const rotated = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      provider.state.loginResponseOverrides = { access_token: rotated };
      await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
      expect(provider.state.revocationAttempts).not.toContain(initialAccessToken);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      await expect(auth.getAccessToken()).resolves.toBe(rotated);
      await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated);
    });

    it("rejects login output too long to screen against journaled bearers", async () => {
      provider.state.independentRevocation = true;
      const auth = await loggedInAuth();
      await auth.getAccessToken({ rejectedToken: initialAccessToken });
      const next = createCliAuth({ ...options, resolveAccount: async () => "a".repeat(5000) });
      await expect(next.login(login)).rejects.toMatchObject({ code: "account_lookup_failed" });
      expect(await provider.tokenStatus(replacementAccessToken)).toBe(401);
    });

    it("revokes the replaced grant's retained bearers when a different grant signs in", async () => {
      provider.state.independentRevocation = true;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      const rotated = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      await expectReplacementRevokesPrior(auth, initialAccessToken, rotated);
    });

    function steppedClock() {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const tick = process.hrtime.bigint();
      const monotonicClock = vi.spyOn(process.hrtime, "bigint").mockReturnValue(tick);
      return (seconds: number) => {
        clock.mockReturnValue(now + seconds * 1000);
        monotonicClock.mockReturnValue(tick + BigInt(seconds) * 1_000_000_000n);
      };
    }

    const failAccountLookup = async (): Promise<string> => { throw new Error("test-account-lookup-failure"); };

    /** Unless rotate is false, rotate the initial bearer at 10 s (and with reinstall, refresh back to it at 20 s).
     * Then at 40 s let a same-grant login reissue it and fail. Returns at 65 s. */
    async function reissueInFailedLogin(
      failing: (overrides: Partial<CliAuthOptions>) => CliAuth,
      { reinstall = false, rotate = true } = {},
    ) {
      const at = steppedClock();
      provider.state.independentRevocation = true;
      provider.state.rotateRefreshToken = false;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      at(10);
      const rotated = rotate ? await auth.getAccessToken({ rejectedToken: initialAccessToken }) : initialAccessToken;
      if (reinstall) {
        at(20);
        provider.state.refreshResponseOverrides = { access_token: initialAccessToken };
        await expect(auth.getAccessToken({ rejectedToken: rotated })).resolves.toBe(initialAccessToken);
        provider.state.refreshResponseOverrides = {};
      }
      at(40);
      reissueSameGrant();
      const onRevocationWarning = vi.fn();
      await expect(failing({ onRevocationWarning, resolveAccount: failAccountLookup }).login(login))
        .rejects.toMatchObject({ code: "account_lookup_failed" });
      at(65);
      provider.state.loginResponseOverrides = {};
      return { at, auth, rotated, onRevocationWarning };
    }

    const failingLogin = (overrides: Partial<CliAuthOptions>) => createCliAuth({ ...options, ...overrides });

    /** A failing login whose process stops right after staging its exchange; restore() returns to that state. */
    function crashAfterStaging() {
      let restore: (() => void) | undefined;
      const failing = (overrides: Partial<CliAuthOptions>) => {
        const file = credentials();
        const write = file.setProfile.bind(file);
        vi.spyOn(file, "setProfile").mockImplementation((name, profile) => {
          write(name, profile);
          restore ??= snapshotCredentials();
        });
        return createAuthWithStore(file, overrides);
      };
      return { failing, restore: () => restore?.() };
    }

    /** reissueInFailedLogin with a process that stops right after staging the reissue. */
    async function crashedReissue(options?: Parameters<typeof reissueInFailedLogin>[1]) {
      const crash = crashAfterStaging();
      const result = await reissueInFailedLogin(crash.failing, options);
      crash.restore();
      return result;
    }

    it("keeps a reissued bearer for logout until the deadline a failed same-grant login renewed", async () => {
      const { auth, rotated } = await reissueInFailedLogin(failingLogin);
      const current = await auth.getAccessToken({ rejectedToken: rotated });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated, current);
    });

    it("keeps an installed bearer for logout until the later deadline a failed same-grant login reissued it with", async () => {
      const { at, auth, rotated } = await reissueInFailedLogin(failingLogin, { reinstall: true });
      at(85);
      const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated, current);
    });

    it("revokes a reissued bearer whose renewed deadline could not be saved once a different grant signs in", async () => {
      const { auth, onRevocationWarning } = await reissueInFailedLogin((overrides) => failStateWrites(renewsRetained, overrides));
      expectRevocationWarning(onRevocationWarning);
      provider.state.reuseLoginRefreshToken = false;
      await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
    });

    it("keeps the reissued copy for logout when its renewed deadline cannot be committed", async () => {
      const { auth, rotated, onRevocationWarning } = await reissueInFailedLogin((overrides) => failStateWrites(renewsRetained, overrides));
      expectRevocationWarning(onRevocationWarning);
      // The refresh must not prune the old record while the reissued copy is journaled.
      const current = await auth.getAccessToken({ rejectedToken: rotated });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      expect(provider.state.revocationAttempts).not.toContain(initialAccessToken);
      await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated, current);
      expect(credentials().listProfiles()).toEqual([]);
    });

    it("records a crashed same-grant reissue's later deadline before a later login drops it", async () => {
      const { at, auth } = await crashedReissue();
      await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
      expect(provider.state.revocationAttempts).not.toContain(initialAccessToken);
      // A refresh after the old 60 s deadline prunes any record that missed the renewed one.
      const current = await auth.getAccessToken();
      at(90);
      await auth.getAccessToken({ rejectedToken: current });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      await expectLoggedOutAndCleared(auth, initialAccessToken);
    });

    it("leaves a crashed same-grant reissue for logout when the grant ends with an unreadable record", async () => {
      const { auth, rotated } = await crashedReissue();
      // The original retained record can no longer be read.
      const profile = credentials().getProfile("clifn-oauth");
      const state = JSON.parse(Buffer.from(profile.key, "base64url").toString("utf8"));
      const record = state.pending.find(({ retained }: { retained?: true }) => retained);
      record.profile = { backend: "clifn-oauth-keychain-v1", key: record.id };
      credentials().setProfile("clifn-oauth", { ...profile, key: Buffer.from(JSON.stringify(state), "utf8").toString("base64url") });
      await expectExpiredGrantRequiresLogin(auth, rotated);
      // Grant end revokes only the session and the keyed records; the crashed copy is cleanup.
      expect(provider.state.revocationAttempts).not.toContain(initialAccessToken);
      // Logout revokes the copy and still reports the unreadable record.
      await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unavailable" });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
    });

    it.each([false, true])("revokes a crashed same-grant reissue of the installed bearer when the grant ends (rotating: %s)", async (rotating) => {
      const { auth } = await crashedReissue({ rotate: false });
      provider.state.rotateRefreshToken = rotating;
      // The installed copy's deadline has passed; its record takes the crashed reissue's later deadline.
      const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      await expectExpiredGrantRequiresLogin(auth, current);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
      await expectLoggedOutAndCleared(auth);
    });

    it("keeps a released record's bearer identity when its revocation fails at grant end", async () => {
      provider.state.independentRevocation = true;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      provider.state.failRevocation = true;
      await expectExpiredGrantRequiresLogin(auth, current);
      // The released record now holds the bearer only in its cleanup list; screening still finds it by hash.
      expect(recordsOf(initialAccessToken)).toEqual([expect.not.objectContaining({ retained: true })]);
      provider.state.failRevocation = false;
      provider.state.refreshError = undefined;
      await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
      await expectLoggedOutAndCleared(auth);
    });

    it.each(["later", "unknown"] as const)("keeps one record when failed same-grant logins keep reissuing a retained bearer with a %s deadline", async (deadline) => {
      const at = steppedClock();
      provider.state.independentRevocation = true;
      provider.state.rotateRefreshToken = false;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      const rotated = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      provider.state.reuseLoginRefreshToken = true;
      provider.state.loginResponseOverrides = { access_token: initialAccessToken, ...deadline === "unknown" && { expires_in: "not-a-number" } };
      const next = createCliAuth({ ...options, onRevocationWarning: vi.fn(), resolveAccount: failAccountLookup });
      for (let attempt = 1; attempt <= 3; attempt++) {
        at(10 * attempt);
        await expect(next.login(login)).rejects.toMatchObject({ code: deadline === "unknown" ? "invalid_response" : "account_lookup_failed" });
      }
      expect(retainedBearers().filter((token) => token === initialAccessToken)).toHaveLength(1);
      await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated);
    });

    it.each(["login", "refresh"] as const)("never revokes a retained bearer a %s reissues when the journal fails right after staging", async (operation) => {
      provider.state.independentRevocation = true;
      provider.state.rotateRefreshToken = false;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      const rotated = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      const file = credentials();
      const write = file.setProfile.bind(file);
      // A refresh first marks the session pending, then stages the response.
      let writes = operation === "login" ? 1 : 2;
      const failRead = vi.spyOn(file, "getProfile");
      vi.spyOn(file, "setProfile").mockImplementation((name, profile) => {
        write(name, profile);
        if (--writes === 0) failRead.mockImplementation(() => { throw new Error("test-credential-read-failure"); });
      });
      const onRevocationWarning = vi.fn();
      const next = createAuthWithStore(file, { onRevocationWarning });
      if (operation === "login") {
        provider.state.reuseLoginRefreshToken = true;
        provider.state.loginResponseOverrides = { access_token: initialAccessToken };
        await expect(next.login(login)).rejects.toMatchObject({ code: "credential_store_error" });
      } else {
        provider.state.refreshResponseOverrides = { access_token: initialAccessToken };
        await expect(next.getAccessToken({ rejectedToken: rotated })).rejects.toMatchObject({ code: "credential_store_error" });
      }
      failRead.mockRestore();
      expect(provider.state.revocationAttempts).not.toContain(initialAccessToken);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      expect(await provider.tokenStatus(rotated)).toBe(204);
      expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(operation === "login");
      expect(onRevocationWarning).toHaveBeenCalledWith(expect.objectContaining({ code: "revocation_unavailable" }));
      await expectLoggedOutAndRevoked(createCliAuth(options), initialAccessToken, rotated);
    });

    it.each([false, true])("sweeps only the ending grant's retained bearers when its refresh token is rejected (retries reissued the retained bearer: %s)", async (reissue) => {
      provider.state.independentRevocation = true;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      // Earlier failed logins leave unrelated grants journaled for cleanup. A reissued retained
      // bearer is recorded, so its retries keep only their refresh tokens.
      provider.state.failRevocation = true;
      if (reissue) provider.state.loginResponseOverrides = { access_token: initialAccessToken };
      const failing = createCliAuth({ ...options, onRevocationWarning: vi.fn(), resolveAccount: failAccountLookup });
      for (let attempt = 0; attempt < 3; attempt++) {
        await expect(failing.login(login)).rejects.toMatchObject({ code: "account_lookup_failed" });
      }
      provider.state.loginResponseOverrides = {};
      const journaled = [1, 2, 3].map((number) => reissue ? `test-login-refresh-token-${number}` : `test-login-access-token-${number}`);
      const live = async (token: string) => reissue ? provider.hasActiveRefreshToken(token) : await provider.tokenStatus(token) === 204;
      provider.state.failRevocation = false;
      provider.state.revocationAttempts.length = 0;
      await expectExpiredGrantRequiresLogin(auth, current);
      expect(provider.state.revocationAttempts).toContain(initialAccessToken);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
      for (const token of journaled) {
        expect(provider.state.revocationAttempts).not.toContain(token);
        expect(await live(token)).toBe(true);
      }
      provider.state.refreshError = undefined;
      await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
      for (const token of journaled) expect(await live(token)).toBe(false);
      await auth.logout();
      expect(credentials().listProfiles()).toEqual([]);
    });

    it("keeps a reissued bearer for logout until its renewed deadline when its old record survives", async () => {
      const at = steppedClock();
      provider.state.independentRevocation = true;
      const auth = await loggedInAuth();
      at(10);
      const rotated = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      at(20);
      provider.state.refreshResponseOverrides = { access_token: initialAccessToken };
      // The record from the first supersession survives the reissue.
      await expect(failStateWrites(removesRetained).getAccessToken({ rejectedToken: rotated })).resolves.toBe(initialAccessToken);
      provider.state.refreshResponseOverrides = {};
      at(30);
      const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      at(65);
      const latest = await auth.getAccessToken({ rejectedToken: current });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      expect(provider.state.revocationAttempts).toEqual([]);
      await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated, current, latest);
      expect(credentials().listProfiles()).toEqual([]);
    });

    /** reissueInFailedLogin with reinstall (A0 installed until 80 s, reissued until 100 s at 40 s), then at 50 s
     * a failed same-grant login reissues A0 again (110 s) and its process stops right after staging. */
    async function crashedReissueOfInstalled() {
      const { at, auth, rotated } = await reissueInFailedLogin(failingLogin, { reinstall: true });
      at(50);
      reissueSameGrant();
      const crash = crashAfterStaging();
      await expect(crash.failing({ onRevocationWarning: vi.fn(), resolveAccount: failAccountLookup }).login(login))
        .rejects.toMatchObject({ code: "account_lookup_failed" });
      crash.restore();
      provider.state.loginResponseOverrides = {};
      return { at, auth, rotated };
    }

    it("keeps one record with the latest deadline for a bearer retained by refresh, failed login and a crashed reissue's sweep", async () => {
      const { at, auth, rotated } = await crashedReissueOfInstalled();
      const [crashed] = recordsOf(initialAccessToken).filter(({ retained }) => !retained);
      at(60);
      await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
      expect(recordsOf(initialAccessToken)).toEqual([expect.objectContaining({ retained: true, bearer: crashed.bearer })]);
      await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated);
    });

    it("keeps a reissued bearer protected after a same-grant login whose install write fails", async () => {
      // A0 is installed until 80 s, retained until 60 s, and a crashed reissue holds it until 100 s.
      const { at, auth } = await crashedReissue({ reinstall: true });
      let failed = false;
      const installFailing = failStateWrites((saved, next) => {
        const installs = !failed && next.length < saved.length &&
          saved.some(({ id, retained }) => !retained && !next.some((entry) => entry.id === id));
        failed ||= installs;
        return installs;
      });
      await expect(installFailing.login(login)).rejects.toThrow();
      expect(failed).toBe(true);
      expect(recordsOf(initialAccessToken).filter(({ retained }) => retained)).toHaveLength(1);
      // The installed copy (80 s) has expired; the crashed reissue (100 s) is still live.
      at(90);
      provider.state.revocationAttempts.length = 0;
      await expect(createCliAuth(options).login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
      expect(provider.state.revocationAttempts).not.toContain(initialAccessToken);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      await expectLoggedOutAndCleared(auth, initialAccessToken);
    });

    it("records a protected bearer an unstaged failed login reissued after one failed write, so grant end revokes it", async () => {
      const at = steppedClock();
      provider.state.independentRevocation = true;
      provider.state.rotateRefreshToken = false;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      at(10);
      const rotated = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      // 30 s: an unstaged failed login reissues A0 until 90 s; both staging writes and the first record write fail.
      at(30);
      reissueSameGrant();
      let failures = 3;
      await expect(failStateWrites(() => failures-- > 0).login(login)).rejects.toThrow();
      provider.state.loginResponseOverrides = {};
      expect(recordsOf(initialAccessToken)).toEqual([expect.objectContaining({ retained: true })]);
      // 65 s: a refresh prunes records past their deadline; the renewed record (90 s) stays.
      at(65);
      const current = await auth.getAccessToken({ rejectedToken: rotated });
      await expectExpiredGrantRequiresLogin(auth, current);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
    });

    it("leaves another issuer's cleanup entry with an equal refresh value untouched by this grant's rotation and end", async () => {
      provider.state.independentRevocation = true;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      const next = await startAuthProvider();
      next.state.firstAccessToken = "test-other-issuer-bearer";
      try {
        next.state.failRevocation = true;
        const failing = createCliAuth({ ...options, onRevocationWarning: vi.fn(), resolveAccount: failAccountLookup });
        await expect(failing.login({ ...login, issuer: next.issuer })).rejects.toMatchObject({ code: "account_lookup_failed" });
        const journal = () => pendingOf(credentials().getProfile("clifn-oauth"));
        const entry = journal();
        next.state.failRevocation = false;
        next.state.revocationAttempts.length = 0;
        const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
        expect(journal().filter(({ retained }) => !retained)).toEqual(entry);
        await expectExpiredGrantRequiresLogin(auth, current);
        expect(next.state.revocationAttempts).toEqual([]);
        provider.state.refreshError = undefined;
        await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
        expect(await next.tokenStatus(next.state.firstAccessToken)).toBe(401);
        expect(next.hasActiveRefreshToken(initialRefreshToken)).toBe(false);
      } finally {
        await next.close();
      }
    });

    it("releases retained bearers when another issuer issues the installed bearer's bytes", async () => {
      provider.state.independentRevocation = true;
      const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
      const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
      const next = await startAuthProvider();
      next.state.firstAccessToken = current;
      try {
        await expect(auth.login({ ...login, issuer: next.issuer })).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
        expect(recordsOf(initialAccessToken)).toEqual([]);
        expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
        await expectLoggedOutAndCleared(auth);
      } finally {
        await next.close();
      }
    });
  });

  it("prunes expired predecessors while retaining every live bearer for logout", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const tick = process.hrtime.bigint();
    const monotonicClock = vi.spyOn(process.hrtime, "bigint").mockReturnValue(tick);
    provider.state.independentRevocation = true;
    const auth = await loggedInAuth();
    const bearers = [initialAccessToken];
    for (let refresh = 1; refresh <= 5; refresh++) {
      clock.mockReturnValue(now + refresh * 25_000);
      monotonicClock.mockReturnValue(tick + BigInt(refresh) * 25_000_000_000n);
      bearers.push(await createCliAuth(options).getAccessToken({ rejectedToken: bearers.at(-1)! }));
    }

    expect(provider.state.revocationAttempts).toEqual([]);
    const expired = bearers.slice(0, 3);
    const live = bearers.slice(3);
    for (const token of expired) expect(await provider.tokenStatus(token)).toBe(401);
    for (const token of live) expect(await provider.tokenStatus(token)).toBe(204);
    expect(retainedBearers()).toEqual(live.slice(0, -1));
    await expectLoggedOutAndRevoked(auth, ...bearers);
  });

  it("keeps a refreshed session in a size-limited keychain and revokes every retained bearer on logout", async () => {
    provider.state.independentRevocation = true;
    const { expectNoStdout } = captureOutput();
    const { auth, entries, keychain } = await loggedInWithKeychain();
    const signedIn = Math.max(...[...entries.values()].map((value) => value.length));
    // Room for the refresh markers, but not for a retained bearer.
    const limit = signedIn + JSON.stringify({ previousAccessTokenHash: "x".repeat(43), refreshPending: true }).length;
    let oversized = 0;
    const set = keychain.set.getMockImplementation()!;
    keychain.set.mockImplementation(async (service, key, value) => {
      if (value.length > limit) {
        oversized++;
        throw new Error("test-keychain-value-too-large");
      }
      await set(service, key, value);
    });
    const rotated = await auth.getAccessToken({ rejectedToken: initialAccessToken });
    const current = await auth.getAccessToken({ rejectedToken: rotated });

    expect(oversized).toBe(0);
    expect(readFileSession().active).toMatchObject({ backend: "clifn-oauth-keychain-v1" });
    expect(JSON.stringify(readFileSession())).not.toContain("clifn-oauth-file-base64-v1");
    expect(provider.state.revocationAttempts).toEqual([]);
    await expectLoggedOutAndRevoked(auth, initialAccessToken, rotated, current);
    expectNativeAndLocalStoresEmpty(entries);
    expectNoStdout();
  });

  it("retains the issuer's still-live predecessor after a client clock jump", async () => {
    const now = Date.now();
    provider.state.now = () => now;
    provider.state.independentRevocation = true;
    const auth = await loggedInAuth();
    vi.spyOn(Date, "now").mockReturnValue(now + 3600_000);
    const current = await auth.getAccessToken({ rejectedToken: initialAccessToken });
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
    await expectLoggedOutAndRevoked(auth, initialAccessToken, current);
  });

  it.each(["replacement", "invalid refresh", "malformed login", "native candidate"] as const)(
    "can revoke both grants from the durable state at an interruption during %s",
    async (checkpoint) => {
      provider.state.independentRevocation = true;
      const native = checkpoint === "native candidate" ? memoryKeychain() : undefined;
      const authOptions = { ...options, keychain: native?.keychain ?? false as const, onRevocationWarning: vi.fn() };
      const auth = await loggedInAuth(authOptions);
      let restore: (() => void) | undefined;
      let acknowledge!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => { acknowledge = resolve; });
      const suspended = new Promise<void>((resolve) => { release = resolve; });
      async function interrupt() {
        if (!restore) {
          restore = snapshotCredentials(native?.entries);
          acknowledge();
          await suspended;
        }
        throw new Error("test-auth-interrupted");
      }
      if (native) {
        const save = native.keychain.set.getMockImplementation()!;
        native.keychain.set.mockImplementationOnce(async (...args) => {
          await save(...args);
          return interrupt();
        });
      }
      const interrupted = createCliAuth({
        ...authOptions,
        async fetch(input, init) {
          if (new URL(String(input)).pathname.endsWith("/revoke")) {
            return interrupt();
          }
          return fetch(input, init);
        },
      });
      const operation = checkpoint === "invalid refresh" ? "refresh" : "login";
      const { renewing, newBearer, newRefresh, start } = issuedExchange(operation);
      if (renewing) provider.state.refreshResponseOverrides = { expires_in: undefined };
      if (checkpoint === "malformed login") provider.state.loginResponseOverrides = { expires_in: undefined };
      const outcome = start(interrupted).catch((error: unknown) => error);
      try {
        await Promise.race([reached, outcome]);
        expect(restore).toBeDefined();
      } finally {
        release();
        await outcome;
      }
      if (renewing) expect(await outcome).toMatchObject({ code: "invalid_response" });
      restore!();
      const reader = createCliAuth(authOptions);
      if (checkpoint === "replacement") await expect(reader.getAccessToken()).resolves.toBe(newBearer);
      if (renewing) await expect(reader.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
      await expectLoggedOutAndRevoked(reader, initialAccessToken, newBearer);
      for (const token of [initialRefreshToken, newRefresh]) {
        expect(provider.hasActiveRefreshToken(token)).toBe(false);
      }
    },
  );

  it("keeps the previous grant only for revocation when re-login cannot revoke it", async () => {
    const onRevocationWarning = vi.fn();
    const auth = await loggedInAuth({ onRevocationWarning });
    provider.state.failRevocation = initialRefreshToken;
    await expectReplacementLogin(auth);
    expectRevocationWarning(onRevocationWarning);
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(true);
    provider.state.failRevocation = false;
    await expectLoggedOutAndRevoked(auth, initialAccessToken, replacementAccessToken);
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(false);
  });

  it.each([
    ["revocation_unavailable", true],
    ["revocation_unsupported", false],
  ] as const)("revokes all other credentials when the active refresh token yields %s", async (code, retry) => {
    const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
    await replaceWithSharedRefreshToken(auth);

    provider.state.reuseLoginRefreshToken = false;
    provider.state.loginResponseOverrides = { expires_in: undefined };
    provider.state.failRevocation = true;
    await expect(auth.login(login)).rejects.toMatchObject({ code: "invalid_response" });
    const pendingBearer = "test-login-access-token-2";
    const pendingRefresh = "test-login-refresh-token-2";
    expect(provider.hasActiveRefreshToken(pendingRefresh)).toBe(true);

    provider.state.failRevocation = retry ? initialRefreshToken : false;
    provider.state.unsupportedRevocationToken = retry ? undefined : initialRefreshToken;
    await expect(auth.logout()).rejects.toMatchObject({ code });
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    for (const bearer of [initialAccessToken, replacementAccessToken, pendingBearer]) {
      expect(await provider.tokenStatus(bearer)).toBe(401);
    }
    expect(provider.hasActiveRefreshToken(pendingRefresh)).toBe(false);
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(true);

    provider.state.failRevocation = false;
    provider.state.unsupportedRevocationToken = undefined;
    provider.state.revocationAttempts.length = 0;
    await createCliAuth(options).logout();
    expect(provider.state.revocationAttempts).toEqual(retry ? [initialRefreshToken] : []);
    expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(!retry);
    expect(credentials().listProfiles()).toEqual([]);
  });

  it.each([
    ["logout", "unsupported_token_type", "revocation_unsupported"],
    ["logout", "temporarily_unavailable", "revocation_unavailable"],
    ["local cleanup", "temporarily_unavailable", "revocation_unavailable"],
    ["login", "unsupported_token_type", "revocation_unsupported"],
    ["login", "temporarily_unavailable", "revocation_unavailable"],
  ] as const)("handles %s when the issuer revokes refresh but bearer revocation returns %s", async (operation, error, code) => {
      provider.state.independentRevocation = true;
      const onRevocationWarning = vi.fn();
      const auth = await loggedInAuth({ onRevocationWarning });
      provider.state.accessRevocationError = error;

      const warning = {
        code, message: expect.stringContaining("bearer may stay valid until it expires"),
      };
      if (operation === "login") {
        await expectReplacementLogin(auth);
        expect(onRevocationWarning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(warning));
        expect(await provider.tokenStatus(replacementAccessToken)).toBe(204);
      } else {
        const logout = auth.logout();
        await expect(logout).rejects.toMatchObject(warning);
        await expect(logout).rejects.not.toThrow(initialAccessToken);
        await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
        expect(credentials().listProfiles()).toEqual(code === "revocation_unavailable" ? ["clifn-oauth"] : []);
      }
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      expect(provider.hasActiveRefreshToken(initialRefreshToken)).toBe(false);
      provider.state.accessRevocationError = undefined;
      await auth.logout({ revoke: operation !== "local cleanup" });
      expect(await provider.tokenStatus(initialAccessToken)).toBe(
        operation !== "local cleanup" && code === "revocation_unavailable" ? 401 : 204,
      );
      expect(provider.state.revocations.filter((token) => token === initialRefreshToken)).toHaveLength(1);
      expect(credentials().listProfiles()).toEqual([]);
  });

  it.each(["successful", "failed"] as const)("cleans up both older bearers after a %s rotation following re-login", async (rotation) => {
    provider.state.independentRevocation = true;
    const { auth, keychain } = await loggedInWithKeychain();
    provider.state.failRevocation = initialAccessToken;
    await expectReplacementLogin(auth);

    const reader = createCliAuth({ ...options, keychain });
    await expect(reader.getAccessToken({ rejectedToken: initialAccessToken })).rejects.toMatchObject({ code: "session_changed" });
    if (rotation === "failed") {
      provider.state.refreshResponseOverrides = { expires_in: undefined };
      provider.state.failRevocation = rotatedAccessToken;
      await expect(reader.getAccessToken({ rejectedToken: replacementAccessToken })).rejects.toMatchObject({ code: "invalid_response" });
      await expect(reader.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    } else {
      await expect(reader.getAccessToken({ rejectedToken: replacementAccessToken })).resolves.toBe(rotatedAccessToken);
    }
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
    provider.state.failRevocation = false;
    await expectLoggedOutAndRevoked(reader, initialAccessToken, rotatedAccessToken);
    if (rotation === "failed") expect(await provider.tokenStatus(replacementAccessToken)).toBe(401);
  });

  it("retries a retained bearer's revocation at its original issuer on re-login", async () => {
    provider.state.independentRevocation = true;
    const auth = await loggedInAuth({ onRevocationWarning: vi.fn() });
    provider.state.failRevocation = initialAccessToken;
    const next = await startAuthProvider();
    next.state.firstAccessToken = "test-other-issuer-bearer";
    try {
      const nextLogin = { ...login, issuer: next.issuer, flow: "device" } as const;
      await auth.login(nextLogin);
      expect(await auth.getAccessToken()).toBe(next.state.firstAccessToken);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);

      provider.state.failRevocation = false;
      await auth.login(nextLogin);
      expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
      expect(await next.tokenStatus(next.state.firstAccessToken)).toBe(401);
      expect(await next.tokenStatus(replacementAccessToken)).toBe(204);
    } finally {
      await next.close();
    }
  });

  it.each(["login", "logout"] as const)("preserves the revocation boundary if a %s write fails", async (operation) => {
    provider.state.independentRevocation = true;
    await loggedInAuth();
    const auth = operation === "login" ? failProfileWrite("setProfile", 2) : failProfileWrite("removeProfile", 1);
    await expect(operation === "login" ? auth.login(login) : auth.logout()).rejects.toMatchObject({ code: "credential_store_error" });
    const reader = createCliAuth(options);
    if (operation === "login") await expect(reader.getAccessToken()).resolves.toBe(initialAccessToken);
    else await expect(reader.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    expect(await provider.tokenStatus(initialAccessToken)).toBe(operation === "login" ? 204 : 401);
    expect(await provider.tokenStatus(replacementAccessToken)).toBe(401);
    await auth.logout();
    expect(credentials().listProfiles()).toEqual([]);
  });

  it("clears an access-only session and reports unsupported revocation", async () => {
    const auth = await loggedInAccessOnlyAuth();
    provider.state.accessRevocationError = "temporarily_unavailable";
    await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unavailable" });
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "login_required" });

    provider.state.accessRevocationError = "unsupported_token_type";
    await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unsupported" });
    await expectLoginRequiredWithLiveBearer(auth);
    await expect(auth.logout()).resolves.toBeUndefined();
  });

  it("reports unsupported access-only revocation when installing a replacement grant", async () => {
    const onRevocationWarning = vi.fn();
    const auth = await loggedInAccessOnlyAuth({ onRevocationWarning });
    provider.state.accessOnly = false;
    provider.state.accessRevocationError = "unsupported_token_type";

    await expectReplacementLogin(auth);
    expectRevocationWarning(onRevocationWarning, "revocation_unsupported");
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
  });

  it("offers local cleanup when the issuer cannot be reached for revocation", async () => {
    const fetcher = vi.fn(fetch);
    const auth = await loggedInAuth({ fetch: fetcher });
    fetcher.mockRejectedValue(new Error("test-issuer-offline"));
    await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unavailable" });
    expect(credentials().listProfiles()).toEqual(["clifn-oauth"]);
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "login_required" });

    fetcher.mockClear();
    await auth.logout({ revoke: false });
    expect(fetcher).not.toHaveBeenCalled();
    expectLocalProfileRemovedWithoutRevocation();
    fetcher.mockImplementation(fetch);
    await expectReplacementLogin(auth);
  });

  it("lets two CLI processes recover from the same rejected access token with one rotation", async () => {
    await loggedInAuth();
    const { refreshing, release } = holdRefreshResponse();
    const first = startRefresh();
    const results = [first.exited];
    try {
      await beforeExit(refreshing, first.exited);
      const second = startRefresh();
      results.push(second.exited);
      await beforeExit(once(second.child, "message"), second.exited);
      // Leave the first request in flight across several lock retry intervals.
      await delay(200);
      expect(provider.state.refreshRequests).toBe(1);
    } finally {
      release();
      expect(await Promise.all(results)).toEqual(results.map(() => [0, null]));
    }
    expect(provider.state.refreshRequests).toBe(1);
    expect(provider.state.resourceRequests).toBe(2);
    expect(existsSync(`${credentials().path}.oauth.lock`)).toBe(false);
  }, 10_000);

  it.each(["getAccessToken", "login", "logout"] as const)(
    "recovers the abandoned lock on %s after a process dies during token rotation",
    async (operation) => {
      const auth = await loggedInAuth();
      const { refreshing, release } = holdRefreshResponse();
      const { child, exited } = startRefresh();
      const lockPath = `${credentials().path}.oauth.lock`;
      try {
        await beforeExit(refreshing, exited);
        expect(child.kill("SIGKILL")).toBe(true);
        expect(await exited).toEqual([null, "SIGKILL"]);
        expect(existsSync(lockPath)).toBe(true);
      } finally {
        release();
        await exited;
      }

      if (operation === "getAccessToken") {
        const contenders = [auth, createCliAuth(options)];
        const recovered = await Promise.allSettled(contenders.map((cliAuth) => cliAuth.getAccessToken()));
        expect(recovered).toEqual(contenders.map(() => ({
          status: "rejected",
          reason: expect.objectContaining({ code: "login_required" }),
        })));
      } else if (operation === "login") {
        await expectReplacementLogin(auth);
        expect(provider.state.revocations).toContain(initialRefreshToken);
      } else {
        await auth.logout();
        expect(provider.state.revocations).toEqual([initialRefreshToken, initialAccessToken]);
        expect(credentials().listProfiles()).toEqual([]);
      }
      expect(provider.state.refreshRequests).toBe(1);
      expect(existsSync(lockPath)).toBe(false);
    },
    10_000,
  );

  it.skipIf(process.env.CLIFN_REQUIRE_SYSTEM_KEYCHAIN !== "1")(
    "stores, reads and removes a session using the native keychain",
    async () => {
      const { AsyncEntry } = await import("@napi-rs/keyring");
      const appName = `test-clifn-${randomUUID()}`;
      const keychainOptions = { ...options, appName, keychain: undefined };
      const auth = await loggedInAuth(keychainOptions);
      const file = createCredentialStore({ appName, ...paths });
      let entry: InstanceType<typeof AsyncEntry>;
      try {
        const { key } = file.getProfile("clifn-oauth");
        entry = new AsyncEntry(`clifn:${appName}`, key, { linux: { store: "secret-service" } });
        const raw = readFileSync(file.path, "utf8");
        expect(raw).toContain("clifn-oauth-keychain-v1");
        expect(raw).not.toContain(initialAccessToken);
        expect(await createCliAuth(keychainOptions).getAccessToken()).toBe(initialAccessToken);
      } finally {
        await auth.logout();
      }
      expect(file.listProfiles()).toEqual([]);
      await expect(entry.getPassword()).resolves.toBeNull();
    },
  );
});
