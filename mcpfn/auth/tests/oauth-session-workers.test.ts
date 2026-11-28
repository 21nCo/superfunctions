import { derivePkceS256Challenge } from "@superfunctions/oauth-core";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS,
  MemoryMcpFnOAuthSessionStore,
  McpFnOAuthRefreshSupersededError,
  McpFnOAuthStateError,
  createEncryptedMcpFnOAuthSessionStore,
  createMcpFnOAuthClientProvider,
  type McpFnEncryptedSessionRecord,
  type McpFnEncryptedSessionRecordPutOptions,
  type McpFnEncryptedSessionRecordStore,
  type McpFnOAuthClientDiagnostic,
  type McpFnOAuthClientProviderOptions,
  type McpFnOAuthSessionStore,
} from "../src/index.js";

const REDIRECT = "https://app.example.com/callback";
const ISSUER = "https://login.example.com/";
const START = Date.parse("2026-11-21T00:00:00.000Z");

/** A shared record store; `versioned` models a conditional-write backend such as a SQL row version. */
function recordStore(versioned: boolean) {
  const records = new Map<string, McpFnEncryptedSessionRecord>();
  const expiries = new Map<string, number | undefined>();
  let writes = 0;
  const store: McpFnEncryptedSessionRecordStore = {
    versioned,
    async get(key) {
      await Promise.resolve();
      const record = records.get(key);
      return record ? { ...record } : null;
    },
    async put(key, value, options?: McpFnEncryptedSessionRecordPutOptions) {
      await Promise.resolve();
      expiries.set(key, options?.expiresAt);
      if (versioned && options?.expectedVersion !== undefined) {
        const current = records.get(key)?.version ?? null;
        if (current !== options.expectedVersion) return false;
      }
      records.set(key, { ...value, ...(versioned ? { version: `v${++writes}` } : {}) });
      return true;
    },
    async delete(key) {
      await Promise.resolve();
      records.delete(key);
    },
  };
  return { store, records, expiries };
}

const cipher = {
  encrypt: async (plaintext: string) => `sealed:${plaintext}`,
  decrypt: async (ciphertext: string) => ciphertext.slice("sealed:".length),
};

type StoreKind = "memory" | "encrypted-versioned" | "encrypted-unversioned";

/** Returns a factory: every call is a new worker's view of the same session. */
function sharedSession(kind: StoreKind): () => McpFnOAuthSessionStore {
  if (kind === "memory") {
    const store = new MemoryMcpFnOAuthSessionStore();
    return () => store;
  }
  const backend = recordStore(kind === "encrypted-versioned");
  return () => createEncryptedMcpFnOAuthSessionStore({
    namespace: "session-1",
    keyRef: "test-key-ref",
    cipher,
    store: backend.store,
  });
}

function worker(
  store: McpFnOAuthSessionStore,
  overrides: Partial<McpFnOAuthClientProviderOptions> = {},
) {
  return createMcpFnOAuthClientProvider({
    redirectUrl: REDIRECT,
    clientMetadata: {
      redirect_uris: [REDIRECT],
      response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"],
    },
    store,
    openAuthorization: () => undefined,
    clock: () => new Date(START),
    ...overrides,
  });
}

function tokenSet(name: string) {
  return {
    access_token: `test-access-${name}`,
    refresh_token: `test-refresh-${name}`,
    token_type: "Bearer",
    issuer: ISSUER,
  };
}

function authorizationUrl(state: string, verifier: string): URL {
  const url = new URL("https://login.example.com/authorize");
  url.searchParams.set("client_id", "client-1");
  url.searchParams.set("redirect_uri", REDIRECT);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", derivePkceS256Challenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  return url;
}

describe.each<StoreKind>(["memory", "encrypted-versioned", "encrypted-unversioned"])(
  "pending authorizations per flow (%s store)",
  (kind) => {
    it("completes a callback on another worker after the starting worker is gone and a later flow started", async () => {
      const session = sharedSession(kind);
      let starter: ReturnType<typeof worker> | undefined = worker(session());
      const stateA = await starter.state();
      await starter.saveCodeVerifier("test-code-verifier-a");
      starter = undefined;
      // Another worker starts its own authorization before A's callback lands.
      const other = worker(session());
      const stateC = await other.state();
      await other.saveCodeVerifier("test-code-verifier-c");

      const completing = worker(session());
      await completing.validateAuthorizationState(stateA);
      await expect(completing.codeVerifier()).resolves.toBe("test-code-verifier-a");
      await completing.saveTokens(tokenSet("a"));
      await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("a"));

      // The later authorization is still pending and keeps its own verifier.
      const later = worker(session());
      await later.validateAuthorizationState(stateC);
      await expect(later.codeVerifier()).resolves.toBe("test-code-verifier-c");
    });

    it("accepts each callback once", async () => {
      const session = sharedSession(kind);
      const state = await worker(session()).state();
      await worker(session()).validateAuthorizationState(state);
      await expect(worker(session()).validateAuthorizationState(state)).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
    });

    it("rejects an expired state and an unknown state with distinct errors", async () => {
      const session = sharedSession(kind);
      const diagnostics: McpFnOAuthClientDiagnostic[] = [];
      const expiring = await worker(session()).state();
      const later = worker(session(), {
        clock: () => new Date(START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS),
        diagnostics: (event) => { diagnostics.push(event); },
      });

      const expired = await later.validateAuthorizationState(expiring).catch((error: unknown) => error);
      expect(expired).toBeInstanceOf(McpFnOAuthStateError);
      expect(expired).toMatchObject({ code: "MCPFN_STATE_EXPIRED" });
      const unknown = await later.validateAuthorizationState("test-unknown-state").catch((error: unknown) => error);
      expect(unknown).toBeInstanceOf(McpFnOAuthStateError);
      expect(unknown).toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
      await expect(later.validateAuthorizationState(undefined)).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
      // An expired authorization is removed, so presenting it again is unknown.
      await expect(later.validateAuthorizationState(expiring)).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
      expect(diagnostics.filter((event) => event.phase === "authorization-callback").map((event) => event.code))
        .toEqual(["MCPFN_STATE_EXPIRED", "MCPFN_STATE_UNKNOWN", "MCPFN_STATE_UNKNOWN", "MCPFN_STATE_UNKNOWN"]);

      const fresh = await worker(session()).state();
      const justInTime = worker(session(), {
        clock: () => new Date(START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS - 1),
      });
      await expect(justInTime.validateAuthorizationState(fresh)).resolves.toBeUndefined();
    });

    it("applies a configured pending-authorization lifetime", async () => {
      const session = sharedSession(kind);
      const state = await worker(session(), { pendingAuthorizationTtlMs: 1_000 }).state();
      await expect(worker(session(), { clock: () => new Date(START + 1_000) })
        .validateAuthorizationState(state)).rejects.toMatchObject({ code: "MCPFN_STATE_EXPIRED" });
    });

    it("pairs concurrent authorizations on one worker with the verifier their challenge names", async () => {
      const session = sharedSession(kind);
      const opened: URL[] = [];
      const provider = worker(session(), { openAuthorization: (url) => { opened.push(url); } });
      // Interleaved SDK flows: both states are issued before either verifier is saved.
      const first = await provider.state();
      const second = await provider.state();
      await provider.saveCodeVerifier("test-code-verifier-first");
      await provider.saveCodeVerifier("test-code-verifier-second");
      await provider.redirectToAuthorization(authorizationUrl(second, "test-code-verifier-second"));
      await provider.redirectToAuthorization(authorizationUrl(first, "test-code-verifier-first"));
      expect(opened).toHaveLength(2);

      const one = worker(session());
      await one.validateAuthorizationState(first);
      await expect(one.codeVerifier()).resolves.toBe("test-code-verifier-first");
      const two = worker(session());
      await two.validateAuthorizationState(second);
      await expect(two.codeVerifier()).resolves.toBe("test-code-verifier-second");
    });

    it("refuses to open an authorization request whose state or challenge has no pending authorization", async () => {
      const session = sharedSession(kind);
      const openAuthorization = vi.fn();
      const provider = worker(session(), { openAuthorization });
      await expect(provider.redirectToAuthorization(authorizationUrl("test-unknown-state", "test-code-verifier")))
        .rejects.toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
      const state = await provider.state();
      await provider.saveCodeVerifier("test-code-verifier-saved");
      await expect(provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier-other")))
        .rejects.toMatchObject({ code: "MCPFN_PKCE_VERIFIER_MISSING" });
      expect(openAuthorization).not.toHaveBeenCalled();
    });

    it("keeps other pending authorizations when a callback fails", async () => {
      const session = sharedSession(kind);
      const state = await worker(session()).state();
      const receiving = worker(session());
      await expect(receiving.validateAuthorizationState("test-unknown-state")).rejects.toThrow(/state/);
      await receiving.invalidatePendingAuthorization();
      await expect(worker(session()).validateAuthorizationState(state)).resolves.toBeUndefined();
    });
  },
);

describe("pending authorization records", () => {
  it("stores each authorization encrypted under a hash of its state, with an expiry hint", async () => {
    const backend = recordStore(true);
    const store = createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher,
      store: backend.store,
    });
    const provider = worker(store);
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    const key = `session-1:pending:${derivePkceS256Challenge(state)}`;
    expect([...backend.records.keys()]).toEqual([key]);
    expect(backend.records.get(key)!.ciphertext).toMatch(/^sealed:/);
    expect(backend.expiries.get(key)).toBe(START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS);
    await provider.validateAuthorizationState(state);
    expect(backend.records.size).toBe(0);
  });

  it("lets only one of two concurrent callbacks with the same state take the authorization", async () => {
    for (const session of [sharedSession("memory"), sharedSession("encrypted-versioned")]) {
      const state = await worker(session()).state();
      const results = await Promise.allSettled([
        worker(session()).validateAuthorizationState(state),
        worker(session()).validateAuthorizationState(state),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: { code: "MCPFN_STATE_UNKNOWN" },
      });
    }
  });

  it("rejects an invalid pending-authorization lifetime", () => {
    for (const pendingAuthorizationTtlMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => worker(new MemoryMcpFnOAuthSessionStore(), { pendingAuthorizationTtlMs }))
        .toThrow(/pendingAuthorizationTtlMs/);
    }
  });

  it("keeps a single pending authorization for a store without per-flow records", async () => {
    const inner = new MemoryMcpFnOAuthSessionStore();
    const legacy: McpFnOAuthSessionStore = {
      security: "memory",
      getClientInformation: () => inner.getClientInformation(),
      setClientInformation: (value) => inner.setClientInformation(value),
      getTokens: () => inner.getTokens(),
      setTokens: (value) => inner.setTokens(value),
      getCodeVerifier: () => inner.getCodeVerifier(),
      setCodeVerifier: (value) => inner.setCodeVerifier(value),
      getState: () => inner.getState(),
      setState: (value) => inner.setState(value),
      clear: (scope) => inner.clear(scope),
    };
    const provider = worker(legacy);
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    await expect(provider.validateAuthorizationState("test-unknown-state")).rejects.toMatchObject({
      code: "MCPFN_STATE_UNKNOWN",
    });
    await worker(legacy).validateAuthorizationState(state);
    await expect(worker(legacy).codeVerifier()).resolves.toBe("test-code-verifier");
    await provider.saveTokens(tokenSet("one"));
    await provider.saveTokens(tokenSet("two"));
    await expect(provider.tokens()).resolves.toEqual(tokenSet("two"));
  });
});

describe.each<StoreKind>(["memory", "encrypted-versioned"])("token refresh across workers (%s store)", (kind) => {
  async function authorized() {
    const session = sharedSession(kind);
    await worker(session()).saveTokens(tokenSet("one"));
    return session;
  }

  it("keeps the first stored rotation and re-reads it after a lost compare-and-set", async () => {
    const session = await authorized();
    const diagnostics: McpFnOAuthClientDiagnostic[] = [];
    const a = worker(session());
    const b = worker(session(), { diagnostics: (event) => { diagnostics.push(event); } });
    await a.tokens();
    await b.tokens();
    await a.saveTokens(tokenSet("two-from-a"));
    await b.saveTokens(tokenSet("two-from-b"));

    await expect(b.tokens()).resolves.toEqual(tokenSet("two-from-a"));
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two-from-a"));
    expect(diagnostics.at(-1)).toMatchObject({
      phase: "token-refresh",
      outcome: "succeeded",
      code: "MCPFN_OAUTH_REFRESH_SUPERSEDED",
    });
  });

  it("keeps tokens another worker rotated when a stale refresh is rejected", async () => {
    const session = await authorized();
    const a = worker(session());
    const b = worker(session());
    await a.tokens();
    await b.tokens();
    await a.saveTokens(tokenSet("two"));

    const rejected = await b.invalidateCredentials("tokens").catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(McpFnOAuthRefreshSupersededError);
    expect(rejected).toMatchObject({ code: "MCPFN_OAUTH_REFRESH_SUPERSEDED", retryable: true });
    await expect(b.tokens()).resolves.toEqual(tokenSet("two"));
    await expect(a.tokens()).resolves.toEqual(tokenSet("two"));
  });

  it("keeps its own rotation when a concurrent refresh on the same worker is rejected", async () => {
    const session = await authorized();
    const provider = worker(session());
    await provider.tokens();
    await provider.tokens();
    await provider.saveTokens(tokenSet("two"));
    // A request already retried with the new tokens reads them before the
    // concurrent refresh's rejection arrives.
    await provider.tokens();
    await expect(provider.invalidateCredentials("tokens")).rejects.toBeInstanceOf(
      McpFnOAuthRefreshSupersededError,
    );
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two"));
  });

  it("removes rejected tokens once no older refresh can be in flight", async () => {
    const session = await authorized();
    let now = START;
    const provider = worker(session(), { clock: () => new Date(now) });
    await provider.tokens();
    await provider.saveTokens(tokenSet("two"));
    now += 60_000;
    await provider.tokens();
    await expect(provider.invalidateCredentials("tokens")).resolves.toBeUndefined();
    await expect(provider.tokens()).resolves.toBeUndefined();

    // A restarted worker that only read the current tokens removes them at once.
    await worker(session()).saveTokens(tokenSet("three"));
    const restarted = worker(session());
    await restarted.tokens();
    await expect(restarted.invalidateCredentials("tokens")).resolves.toBeUndefined();
    await expect(restarted.tokens()).resolves.toBeUndefined();
  });

  it("keeps stored tokens when the authorization server rejects an authorization code", async () => {
    const session = await authorized();
    const starter = worker(session());
    const state = await starter.state();
    await starter.saveCodeVerifier("test-code-verifier");
    const completing = worker(session());
    await completing.validateAuthorizationState(state);
    await completing.codeVerifier();
    await expect(completing.invalidateCredentials("tokens")).resolves.toBeUndefined();
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
  });

  it("keeps the authorization server issuer on stored records", async () => {
    const session = sharedSession(kind);
    const provider = worker(session());
    await provider.saveClientInformation({ client_id: "client-1", client_secret: "test-client-secret", issuer: ISSUER } as never);
    await provider.saveTokens(tokenSet("one"));
    await provider.tokens();
    await provider.saveTokens(tokenSet("two"));
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two"));
    await expect(worker(session()).clientInformation()).resolves.toMatchObject({ issuer: ISSUER });
  });
});

describe("stores without versioning", () => {
  it("stay last-writer-wins", async () => {
    const session = sharedSession("encrypted-unversioned");
    expect(session().consistency).toBe("last-writer-wins");
    await worker(session()).saveTokens(tokenSet("one"));
    const a = worker(session());
    const b = worker(session());
    await a.tokens();
    await b.tokens();
    await a.saveTokens(tokenSet("two-from-a"));
    await b.saveTokens(tokenSet("two-from-b"));
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two-from-b"));
    await b.invalidateCredentials("tokens");
    await expect(worker(session()).tokens()).resolves.toBeUndefined();
  });

  it("refuse a compare-and-set declaration without the versioned operations", () => {
    const store = { ...new MemoryMcpFnOAuthSessionStore(), security: "memory", consistency: "compare-and-set" } as unknown as McpFnOAuthSessionStore;
    expect(() => worker(store)).toThrow(/compare-and-set/);
  });

  it("refuse a versioned record store that returns a record without a version", async () => {
    const store = createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher,
      store: {
        versioned: true,
        get: async () => ({ ciphertext: "sealed:{}", keyRef: "test-key-ref" }),
        put: async () => true,
        delete: async () => undefined,
      },
    });
    await expect(store.getTokenRecord!()).rejects.toThrow(/without a version/);
  });
});
