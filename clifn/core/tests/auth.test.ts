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
import { createCredentialStore } from "../src/credentials.js";
import {
  clientId, initialAccessToken, initialRefreshToken, resource, startAuthProvider, userCode,
} from "./fixtures/auth-provider.js";

const cli = fileURLToPath(new URL("./fixtures/auth-cli.mjs", import.meta.url));
const runCli = promisify(execFile);
const scopes = ["memotron:read", "memotron:write"];
const replacementAccessToken = "test-login-access-token-1";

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

describe("CLI OAuth authentication", () => {
  let provider: Awaited<ReturnType<typeof startAuthProvider>>;
  let homedir: string;
  let paths: NonNullable<CliAuthOptions["paths"]>;
  let options: CliAuthOptions;
  let login: CliLoginOptions;

  beforeEach(async () => {
    provider = await startAuthProvider();
    homedir = mkdtempSync(join(tmpdir(), "clifn-auth-"));
    paths = { homedir, env: {} };
    options = {
      appName: clientId,
      paths,
      keychain: false,
      promptDevice: () => undefined,
      openBrowser: async (url) => {
        const response = await fetch(await provider.callbackFor(url));
        expect(response.status).toBe(200);
      },
    };
    login = { issuer: provider.issuer, clientId, resource, scopes, flow: "browser" };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await provider.close();
    rmSync(homedir, { recursive: true, force: true });
  });

  const credentials = () => createCredentialStore({ appName: options.appName, ...paths });

  async function loggedInAuth(overrides?: Partial<CliAuthOptions>) {
    const auth = createCliAuth({ ...options, ...overrides });
    await auth.login(login);
    return auth;
  }

  async function loggedInWithKeychain(overrides?: Partial<CliAuthOptions>) {
    const memory = memoryKeychain();
    const auth = await loggedInAuth({ ...overrides, keychain: memory.keychain });
    return { ...memory, auth };
  }

  async function unavailableKeychainAuth(failure: "disabled" | "locked" | "missing") {
    const { auth, entries, keychain } = await loggedInWithKeychain();
    if (failure === "disabled") return { auth: createCliAuth(options), keychain };
    if (failure === "locked") keychain.get.mockRejectedValue(new Error("test-keychain-locked"));
    else entries.clear();
    return { auth, keychain };
  }

  function deviceLogin(overrides?: Partial<CliAuthOptions>, signal?: AbortSignal) {
    const auth = createCliAuth({ ...options, ...overrides });
    return auth.login({ ...login, flow: "device", signal });
  }

  async function expectLoggedOutAndRevoked(auth: CliAuth, ...tokens: string[]) {
    await auth.logout();
    for (const token of tokens) expect(await provider.tokenStatus(token)).toBe(401);
  }

  async function expectReplacementLogin(auth: CliAuth, reader = auth) {
    await expect(auth.login(login)).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
    await expect(reader.getAccessToken()).resolves.toBe(replacementAccessToken);
  }

  async function expectRefreshRequiresLogin() {
    await expect(createCliAuth(options).getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    expect(provider.state.refreshRequests).toBe(1);
  }

  async function expectRenewalClearsSession(auth: CliAuth) {
    const renewal = auth.getAccessToken({ rejectedToken: initialAccessToken });
    await expect(renewal).rejects.toMatchObject({ code: "login_required" });
    expect(credentials().listProfiles()).toEqual([]);
  }

  function expectPrivateFile(path: string) {
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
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
    let callback!: URL;
    const auth = createCliAuth({
      ...options,
      openBrowser: async (url) => {
        callback = await provider.callbackFor(url);
        expect(callback.hostname).toBe("127.0.0.1");
        expect(callback.pathname).toBe(loopbackPath);
        for (const [name, value] of [["state", "test-wrong-state"], ["iss", "https://wrong.example.test"]]) {
          const incorrect = new URL(callback);
          incorrect.searchParams.set(name, value);
          expect((await fetch(incorrect)).status).toBe(400);
        }
        expect((await fetch(callback)).status).toBe(200);
      },
    });
    expect(await auth.login(login)).toEqual({ account: null, scopes: ["memotron:read"] });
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
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const openBrowser = vi.fn(async (_url: string) => { throw new Error("test-launcher-unavailable"); });
    const auth = createCliAuth({ ...options, openBrowser });
    const signedIn = auth.login({ ...login, signal: AbortSignal.timeout(3000) });
    void signedIn.catch(() => undefined);

    await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledOnce());
    const [[url]] = openBrowser.mock.calls;
    expect(stderr).toHaveBeenCalledWith(`Open ${url} to sign in.\n`);
    const callback = await provider.callbackFor(url);
    expect((await fetch(callback)).status).toBe(200);
    await expect(signedIn).resolves.toEqual({ account: null, scopes: ["memotron:read"] });
  });

  it.each([
    ["device", "equal to the access token", initialAccessToken],
    ["device", "containing the refresh token", `memotron:${initialRefreshToken}:read`],
    ["browser", "equal to the refresh token", initialRefreshToken],
    ["browser", "containing the access token", `memotron:${initialAccessToken}:read`],
  ] as const)("rejects a %s login scope %s and revokes the uninstalled grant", async (flow, _case, scope) => {
    provider.state.responseScope = `memotron:read ${scope}`;
    const { keychain } = memoryKeychain();
    const auth = createCliAuth({ ...options, keychain });
    await expectUninstalledGrant(auth.login({ ...login, flow }), "invalid_response");
    expect(keychain.set).not.toHaveBeenCalled();
  });

  it.each([initialAccessToken, initialRefreshToken])(
    "rejects an account containing %s and revokes the uninstalled grant",
    async (token) => {
      const auth = createCliAuth({ ...options, resolveAccount: async () => `account:${token}:test` });
      await expectUninstalledGrant(auth.login(login), "account_lookup_failed");
    },
  );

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

  it("falls back to the existing private credentials file when a keychain cannot store the session", async () => {
    const file = credentials();
    file.setProfile("existing", { backend: "https://example.test", key: "test-existing-profile" });
    const unavailable = vi.fn(async () => { throw new Error("test-keychain-unavailable"); });
    const account = String.raw`CORP\alice; # = "example"`;
    provider.state.firstRefreshToken = String.raw`test-refresh-\;#="example"`;
    const auth = createCliAuth({
      ...options, keychain: { get: unavailable, set: unavailable, delete: unavailable },
      resolveAccount: async () => account,
    });
    expect(await auth.login(login)).toEqual({ account, scopes: ["memotron:read"] });
    expect(unavailable).toHaveBeenCalledWith(`clifn:${clientId}`, expect.any(String), expect.any(String));
    const profile = file.getProfile("clifn-oauth");
    expect(JSON.parse(Buffer.from(profile.key, "base64url").toString("utf8"))).toMatchObject({
      account, refreshToken: provider.state.firstRefreshToken,
    });
    expectPrivateFile(file.path);
    expect(file.getProfile("existing").key).toBe("test-existing-profile");
    await expect(createCliAuth(options).getAccessToken({ rejectedToken: initialAccessToken })).resolves.toBe("test-access-token-1");
    await auth.logout();
    expect(file.listProfiles()).toEqual(["existing"]);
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
    await expect(auth.logout()).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(entries.size).toBe(1);
    provider.state.failRevocation = false;
    await auth.logout();
    await expectLoggedOutAndRevoked(auth, initialAccessToken);
    expect(provider.state.revocations).toEqual([initialRefreshToken, initialAccessToken]);
    expect(entries.size).toBe(0);
    expect(credentials().listProfiles()).toEqual([]);
  });

  it.each([true, false])("reports a failed keychain delete and clears the profile on logout with revoke=%s", async (revoke) => {
    const { auth, entries, keychain } = await loggedInWithKeychain();
    failKeychainDelete(keychain);

    const logout = revoke ? auth.logout() : auth.logout({ revoke: false });
    await expect(logout).rejects.toMatchObject({
      code: "keychain_cleanup_incomplete",
      message: expect.stringContaining(`clifn:${clientId}`),
    });
    await expect(logout).rejects.not.toThrow(initialAccessToken);
    expect(credentials().listProfiles()).toEqual([]);
    expect(entries.size).toBe(1);
    expect(provider.state.revocations).toEqual(revoke ? [initialRefreshToken, initialAccessToken] : []);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(revoke ? 401 : 204);
    await expectReplacementLogin(auth);
  });

  it("warns when re-login leaves the superseded keychain entry behind", async () => {
    const onRevocationWarning = vi.fn();
    const { auth, entries, keychain } = await loggedInWithKeychain({ onRevocationWarning });
    const file = credentials();
    const previous = file.getProfile("clifn-oauth");
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    failKeychainDelete(keychain);

    await expectReplacementLogin(auth);
    expectKeychainCleanupWarning(onRevocationWarning);
    expect(stdout).not.toHaveBeenCalled();
    expect(file.getProfile("clifn-oauth").key).not.toBe(previous.key);
    expect(entries.size).toBe(2);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
    await auth.logout();
    expect(file.listProfiles()).toEqual([]);
  });

  it("warns when re-login falls back to the file and cannot delete the attempted keychain write", async () => {
    const onRevocationWarning = vi.fn();
    const { auth, entries, keychain } = await loggedInWithKeychain({ onRevocationWarning });
    // Some backends can report a failure after writing the credential.
    keychain.set.mockImplementationOnce(async (service, account, value) => {
      entries.set(`${service}/${account}`, value);
      throw new Error("test-keychain-write-failure");
    });
    failKeychainDelete(keychain);

    await expectReplacementLogin(auth, createCliAuth(options));
    expectKeychainCleanupWarning(onRevocationWarning);
    expectPrivateFile(credentials().path);
    expect(entries.size).toBe(1);
    await expectLoggedOutAndRevoked(auth, initialAccessToken, replacementAccessToken);
  });

  describe.each(["disabled", "locked", "missing"] as const)("with a %s keychain session", (failure) => {
    it("reports incomplete revocation and stores the replacement using the available backend", async () => {
      const { auth, keychain } = await unavailableKeychainAuth(failure);
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "keychain_error" });

      const inKeychain = failure === "missing";
      const reader = createCliAuth({ ...options, keychain: inKeychain ? keychain : false });
      await expectReplacementLogin(auth, reader);
      expect(stderr).toHaveBeenCalledWith(
        "The previous keychain session could not be read. Its OAuth grant may remain active.\n",
      );
      if (failure === "disabled") {
        expect(stderr).toHaveBeenCalledWith(`The native keychain entry under clifn:${clientId} may still hold OAuth credentials.\n`);
      }
      expect(stdout).not.toHaveBeenCalled();
      const file = credentials();
      const profile = file.getProfile("clifn-oauth");
      expect(profile.backend).toBe(inKeychain ? "clifn-oauth-keychain-v1" : "clifn-oauth-file-base64-v1");
      expect(keychain.set).toHaveBeenCalledTimes(inKeychain ? 2 : 1);
      if (inKeychain) {
        expect(keychain.set).toHaveBeenLastCalledWith(
          `clifn:${clientId}`, profile.key, expect.stringContaining(replacementAccessToken),
        );
        expect(readFileSync(file.path, "utf8")).not.toContain(replacementAccessToken);
      } else {
        expectPrivateFile(file.path);
      }
      expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
      await expectLoggedOutAndRevoked(auth, replacementAccessToken);
    });

    it("clears the local pointer and reports that it could not revoke the grant", async () => {
      const { auth } = await unavailableKeychainAuth(failure);
      const logout = auth.logout();
      await expect(logout).rejects.toMatchObject({ code: "revocation_unavailable" });
      if (failure === "disabled") {
        await expect(logout).rejects.toThrow(`The native keychain entry under clifn:${clientId} may still hold OAuth credentials.`);
      }
      expect(credentials().listProfiles()).toEqual([]);
      expect(provider.state.revocations).toEqual([]);
      await expect(auth.logout()).resolves.toBeUndefined();
    });
  });

  it.each([
    ["before", false],
    ["after", false],
    ["after", true],
  ] as const)("keeps a rotation when keychain writes fail %s the provider refreshes (delete fails: %s)", async (stage, deleteFails) => {
    const onRevocationWarning = vi.fn();
    const { auth, entries, keychain } = await loggedInWithKeychain({ onRevocationWarning });
    const fail = () => keychain.set.mockRejectedValue(new Error("test-keychain-write-failure"));
    if (stage === "before") fail();
    else provider.state.beforeRefreshResponse = async () => { fail(); };
    if (deleteFails) failKeychainDelete(keychain);

    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).resolves.toBe("test-access-token-1");
    expect(entries.size).toBe(deleteFails ? 1 : 0);
    expect(provider.state.refreshRequests).toBe(1);
    expectPrivateFile(credentials().path);
    await expect(createCliAuth(options).getAccessToken()).resolves.toBe("test-access-token-1");
    if (deleteFails) {
      expectKeychainCleanupWarning(onRevocationWarning);
      await auth.logout({ revoke: false });
      expect(credentials().listProfiles()).toEqual([]);
    } else {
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
  ] as const)("rejects a refresh scope %s without committing the response", async (_case, scope, rotate) => {
    const auth = await loggedInAuth();
    const file = credentials();
    provider.state.responseScope = `memotron:read ${scope}`;
    provider.state.rotateRefreshToken = rotate;

    await expect(auth.getAccessToken({ rejectedToken: initialAccessToken })).rejects.toMatchObject({ code: "invalid_response" });
    const profile = file.getProfile("clifn-oauth");
    expect(JSON.parse(Buffer.from(profile.key, "base64url").toString("utf8"))).toMatchObject({
      accessToken: initialAccessToken,
      refreshToken: initialRefreshToken,
      refreshPending: true,
      scopes: ["memotron:read"],
    });
    await expectRefreshRequiresLogin();
  });

  it.each(["expired", "revoked"] as const)("clears a session whose refresh grant is %s", async (failure) => {
    const auth = await loggedInAuth();
    if (failure === "expired") provider.state.refreshError = failure;
    else provider.revokeGrant(initialAccessToken);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(failure === "expired" ? 204 : 401);
    await expectRenewalClearsSession(auth);
    await expectRefreshRequiresLogin();
    expect(provider.state.revocations).toEqual([initialAccessToken]);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
  });

  it("warns if clearing an invalid refresh grant leaves a native credential behind", async () => {
    const { auth, entries, keychain } = await loggedInWithKeychain();
    provider.state.refreshError = "expired";
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    failKeychainDelete(keychain);

    await expectRenewalClearsSession(auth);
    expect(stderr).toHaveBeenCalledWith(`The native keychain entry under clifn:${clientId} may still hold OAuth credentials.\n`);
    expect(stdout).not.toHaveBeenCalled();
    expect(entries.size).toBe(1);
  });

  it("attempts revocation before clearing an access-only session that needs renewal", async () => {
    provider.state.accessOnly = true;
    const auth = await loggedInAuth();
    await expectRenewalClearsSession(auth);
    expect(provider.state.refreshRequests).toBe(0);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(401);
  });

  it.each([
    ["temporarily_unavailable", "temporarily_unavailable"],
    ["unknown", "http_error"],
  ] as const)("handles a 503 refresh response with %s", async (issuerError, code) => {
    const auth = await loggedInAuth();
    const request = { rejectedToken: initialAccessToken };
    provider.state.refreshError = issuerError;
    await expect(auth.getAccessToken(request)).rejects.toMatchObject({ code });
    provider.state.refreshError = undefined;
    if (code === "http_error") {
      await expectRefreshRequiresLogin();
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

  it("keeps the existing login when its revocation fails and revokes the uninstalled grant", async () => {
    const auth = await loggedInAuth();
    provider.state.failRevocation = initialRefreshToken;
    await expect(auth.login(login)).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(await auth.getAccessToken()).toBe(initialAccessToken);
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
    expect(await provider.tokenStatus(replacementAccessToken)).toBe(401);
    provider.state.failRevocation = false;
    await expectLoggedOutAndRevoked(auth, initialAccessToken);
  });

  it.each(["unsupported_token_type", "temporarily_unavailable"] as const)(
    "replaces and clears sessions when refresh revocation succeeds and access revocation returns %s",
    async (error) => {
      const auth = await loggedInAuth();
      provider.state.accessRevocationError = error;
      await expectReplacementLogin(auth);
      await expectLoggedOutAndRevoked(auth, initialAccessToken, replacementAccessToken);
      expect(credentials().listProfiles()).toEqual([]);
      expect(provider.state.revocations).toEqual([initialRefreshToken, "test-login-refresh-token-1"]);
    },
  );

  it("clears an access-only session and reports unsupported revocation", async () => {
    provider.state.accessOnly = true;
    const auth = await loggedInAuth();
    provider.state.accessRevocationError = "temporarily_unavailable";
    await expect(auth.logout()).rejects.toMatchObject({ code: "temporarily_unavailable" });
    await expect(auth.getAccessToken()).resolves.toBe(initialAccessToken);

    provider.state.accessRevocationError = "unsupported_token_type";
    await expect(auth.logout()).rejects.toMatchObject({ code: "revocation_unsupported" });
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "login_required" });
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
    await expect(auth.logout()).resolves.toBeUndefined();
  });

  it("reports unsupported access-only revocation when installing a replacement grant", async () => {
    provider.state.accessOnly = true;
    const onRevocationWarning = vi.fn();
    const auth = await loggedInAuth({ onRevocationWarning });
    provider.state.accessOnly = false;
    provider.state.accessRevocationError = "unsupported_token_type";

    await expectReplacementLogin(auth);
    expect(onRevocationWarning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "revocation_unsupported" }));
    expect(await provider.tokenStatus(initialAccessToken)).toBe(204);
  });

  it("offers local cleanup when the issuer cannot be reached for revocation", async () => {
    const fetcher = vi.fn(fetch);
    const auth = await loggedInAuth({ fetch: fetcher });
    fetcher.mockRejectedValue(new Error("test-issuer-offline"));
    await expect(auth.logout()).rejects.toMatchObject({ code: "network_error" });
    expect(credentials().listProfiles()).toEqual(["clifn-oauth"]);

    fetcher.mockClear();
    await auth.logout({ revoke: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(credentials().listProfiles()).toEqual([]);
    expect(provider.state.revocations).toEqual([]);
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
