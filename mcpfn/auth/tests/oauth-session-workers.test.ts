import { derivePkceS256Challenge } from "@superfunctions/oauth-core";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS,
  MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS,
  MemoryMcpFnOAuthSessionStore,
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

/**
 * A shared record store; `versioned` models a conditional-write backend such
 * as a SQL row version. With `evictAt`, records are gone once their retention
 * hint has passed, as a TTL-evicting backend would do.
 */
function recordStore(versioned: boolean, evictAt?: () => number) {
  const records = new Map<string, McpFnEncryptedSessionRecord>();
  const retention = new Map<string, number | undefined>();
  let writes = 0;
  const live = (key: string) => {
    const until = retention.get(key);
    if (evictAt && until !== undefined && until <= evictAt()) records.delete(key);
    return records.get(key);
  };
  const store: McpFnEncryptedSessionRecordStore = {
    versioned,
    async get(key) {
      await Promise.resolve();
      const record = live(key);
      return record ? { ...record } : null;
    },
    async put(key, value, options?: McpFnEncryptedSessionRecordPutOptions) {
      await Promise.resolve();
      if (versioned && options?.expectedVersion !== undefined) {
        const current = live(key)?.version ?? null;
        if (current !== options.expectedVersion) return false;
      }
      retention.set(key, options?.retainUntil);
      records.set(key, { ...value, ...(versioned ? { version: `v${++writes}` } : {}) });
      return true;
    },
    async delete(key) {
      await Promise.resolve();
      records.delete(key);
    },
  };
  return { store, records, retention };
}

const cipher = {
  encrypt: async (plaintext: string) => `sealed:${plaintext}`,
  decrypt: async (ciphertext: string) => ciphertext.slice("sealed:".length),
};

type StoreKind = "memory" | "encrypted-versioned" | "encrypted-unversioned";

/** Returns a factory: every call is a new worker's view of the same session. */
function sharedSession(kind: StoreKind, evictAt?: () => number): () => McpFnOAuthSessionStore {
  if (kind === "memory") {
    const store = new MemoryMcpFnOAuthSessionStore();
    return () => store;
  }
  const backend = recordStore(kind === "encrypted-versioned", evictAt);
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
      await starter.redirectToAuthorization(authorizationUrl(stateA, "test-code-verifier-a"));
      starter = undefined;
      // Another worker starts its own authorization before A's callback lands.
      const other = worker(session());
      const stateC = await other.state();
      await other.saveCodeVerifier("test-code-verifier-c");
      await other.redirectToAuthorization(authorizationUrl(stateC, "test-code-verifier-c"));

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
  it("stores each authorization encrypted under a hash of its state, retained past its expiry", async () => {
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
    expect(backend.retention.get(key)).toBe(
      START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS,
    );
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


describe("pending authorization lifecycle", () => {
  it("reports an expired state on a backend that evicts records at their retention hint", async () => {
    let backendNow = START;
    const session = sharedSession("encrypted-versioned", () => backendNow);
    const expiring = await worker(session()).state();
    const retained = await worker(session()).state();
    backendNow = START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS + 60_000;
    await expect(worker(session(), { clock: () => new Date(backendNow) }).validateAuthorizationState(expiring))
      .rejects.toMatchObject({ code: "MCPFN_STATE_EXPIRED" });
    // Past the retention grace the backend may have removed it: then it is unknown.
    backendNow = START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS;
    await expect(worker(session(), { clock: () => new Date(backendNow) }).validateAuthorizationState(retained))
      .rejects.toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
  });

  it.each<StoreKind>(["memory", "encrypted-versioned", "encrypted-unversioned"])(
    "retires every pending authorization of the session for every worker when credentials are cleared (%s store)",
    async (kind) => {
      for (const scope of ["all", "state", "verifier"] as const) {
        const session = sharedSession(kind);
        const starter = worker(session());
        const state = await starter.state();
        await starter.saveCodeVerifier("test-code-verifier");
        await starter.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
        await worker(session()).invalidateCredentials(scope);
        await expect(worker(session()).validateAuthorizationState(state)).rejects.toMatchObject({
          code: "MCPFN_STATE_UNKNOWN",
        });
        // A flow started afterwards completes normally.
        const next = await worker(session()).state();
        await expect(worker(session()).validateAuthorizationState(next)).resolves.toBeUndefined();
      }
    },
  );

  it.each<StoreKind>(["memory", "encrypted-versioned", "encrypted-unversioned"])(
    "binds each of two interleaved authorizations to its own verifier while store writes are slow (%s store)",
    async (kind) => {
      const session = sharedSession(kind);
      const base = session();
      let calls = 0;
      // The first flow's writes land after the second flow's.
      const slow = new Proxy(base, {
        get(target, property) {
          const value = Reflect.get(target, property, target) as unknown;
          if (property !== "savePendingAuthorization" || typeof value !== "function") {
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async (record: Parameters<NonNullable<McpFnOAuthSessionStore["savePendingAuthorization"]>>[0]) => {
            const delay = calls++ % 2 === 0 ? 20 : 0;
            await new Promise((resolve) => setTimeout(resolve, delay));
            return (value as (input: typeof record) => Promise<void>).call(target, record);
          };
        },
      });
      const provider = worker(slow);
      const flow = async (name: string) => {
        const state = await provider.state();
        const verifier = `test-code-verifier-${name}`;
        await provider.saveCodeVerifier(verifier);
        await provider.redirectToAuthorization(authorizationUrl(state, verifier));
        return { state, verifier };
      };
      const flows = await Promise.all([flow("first"), flow("second"), flow("third")]);
      for (const { state, verifier } of flows) {
        const completing = worker(session());
        await completing.validateAuthorizationState(state);
        await expect(completing.codeVerifier()).resolves.toBe(verifier);
      }
    },
  );

  it("completes a callback whose claim landed even when removing the record fails", async () => {
    const backend = recordStore(true);
    let failDeletes = false;
    const store = createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher,
      store: {
        ...backend.store,
        delete: async (key) => {
          if (failDeletes) throw new Error("test storage outage");
          return backend.store.delete(key);
        },
      },
    });
    const state = await worker(store).state();
    failDeletes = true;
    await expect(worker(store).validateAuthorizationState(state)).resolves.toBeUndefined();
    await expect(worker(store).validateAuthorizationState(state)).rejects.toMatchObject({
      code: "MCPFN_STATE_UNKNOWN",
    });
  });
});

describe("memory session store", () => {
  it("returns tokens and their version from the same moment", async () => {
    const store = new MemoryMcpFnOAuthSessionStore();
    await store.setTokens(tokenSet("one"));
    const reading = store.getTokenRecord();
    await store.setTokens(tokenSet("two"));
    const record = await reading;
    expect(record.tokens).toEqual(tokenSet("one"));
    // The version read with the old tokens no longer matches the stored record.
    await expect(store.compareAndSetTokens(tokenSet("three"), record.version)).resolves.toBe(false);
    await expect(store.getTokens()).resolves.toEqual(tokenSet("two"));
  });
});

const TOKEN_URL = "https://login.example.com/token";

function refreshRequest(refreshToken: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
  };
}

/** A token endpoint that rotates refresh tokens and rejects any reuse. */
function authorizationServer() {
  let issued = 1;
  const live = new Set(["test-refresh-one"]);
  const presented: string[] = [];
  let gate: Promise<void> | undefined;
  let arrived!: () => void;
  const firstArrival = new Promise<void>((resolve) => { arrived = resolve; });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
  const fetchFn: FetchLike = async (_url, init) => {
    const form = init!.body as URLSearchParams;
    if (form.get("grant_type") === "authorization_code") return json(400, { error: "invalid_grant" });
    const refreshToken = form.get("refresh_token")!;
    presented.push(refreshToken);
    arrived();
    if (gate) await gate;
    if (!live.delete(refreshToken)) return json(400, { error: "invalid_grant" });
    issued += 1;
    live.add(`test-refresh-r${issued}`);
    return json(200, {
      access_token: `test-access-r${issued}`,
      refresh_token: `test-refresh-r${issued}`,
      token_type: "Bearer",
    });
  };
  return {
    fetchFn,
    presented,
    live,
    firstArrival,
    /** Holds token responses until the returned function is called. */
    hold(): () => void {
      let release!: () => void;
      gate = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
  };
}

function rotated(n: number) {
  return {
    access_token: `test-access-r${n}`,
    refresh_token: `test-refresh-r${n}`,
    token_type: "Bearer",
    issuer: ISSUER,
  };
}

/** What the MCP SDK's auth() does to refresh: read, send, then save or invalidate. */
async function sdkRefresh(
  provider: ReturnType<typeof worker>,
  fetchFn: FetchLike,
): Promise<string> {
  const tokens = await provider.tokens();
  if (!tokens?.refresh_token) return "REDIRECT";
  const response = await provider.coordinateFetch(fetchFn)(TOKEN_URL, refreshRequest(tokens.refresh_token));
  const body = await response.json() as Record<string, string>;
  if (!response.ok) {
    if (body.error === "invalid_grant") {
      await provider.invalidateCredentials("tokens");
      return "INVALID_GRANT";
    }
    return body.error;
  }
  await provider.saveTokens({ refresh_token: tokens.refresh_token, ...body, issuer: ISSUER } as never);
  return "AUTHORIZED";
}

/** Calls `onLost` whenever this view of the store fails to take the refresh claim. */
function watchClaims(store: McpFnOAuthSessionStore, onLost: () => void): McpFnOAuthSessionStore {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property === "claimTokenRefresh") {
        return async (...args: Parameters<NonNullable<McpFnOAuthSessionStore["claimTokenRefresh"]>>) => {
          const claimed = await target.claimTokenRefresh!(...args);
          if (!claimed) onLost();
          return claimed;
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe.each<StoreKind>(["memory", "encrypted-versioned"])("single-flight token refresh (%s store)", (kind) => {
  async function authorized() {
    const session = sharedSession(kind);
    await worker(session()).saveTokens(tokenSet("one"));
    return session;
  }

  it("presents the refresh token once when two workers refresh at the same time", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const a = worker(session());
    const b = worker(watchClaims(session(), () => release()));

    const first = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    const results = await Promise.all([first, sdkRefresh(b, server.fetchFn)]);

    expect(results).toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(a.tokens()).resolves.toEqual(rotated(2));
    await expect(b.tokens()).resolves.toEqual(rotated(2));
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("shares one refresh between concurrent refreshes on one worker", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const provider = worker(session());
    const refreshes = Promise.all([sdkRefresh(provider, server.fetchFn), sdkRefresh(provider, server.fetchFn)]);
    await server.firstArrival;
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await expect(refreshes).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("answers a refresh of an already-rotated refresh token with the stored tokens", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const a = worker(session());
    const b = worker(session());
    await b.tokens();
    await expect(sdkRefresh(a, server.fetchFn)).resolves.toBe("AUTHORIZED");

    // B's request still carries the refresh token it read before A's rotation.
    const response = await b.coordinateFetch(server.fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    const { issuer: _issuer, ...expected } = rotated(2);
    await expect(response.json()).resolves.toEqual(expected);
    await b.saveTokens({ ...expected, issuer: ISSUER });
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("does not present a refresh token while another worker's claim is live, and takes over an abandoned one", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const store = session();
    const { version } = await store.getTokenRecord!();
    await store.claimTokenRefresh!({ holder: "test-stopped-worker", tokenVersion: version!, expiresAt: START + 1_000 }, START);

    await expect(sdkRefresh(worker(session(), { refreshClaimTtlMs: 40 }), server.fetchFn))
      .resolves.toBe("temporarily_unavailable");
    expect(server.presented).toEqual([]);

    const later = worker(session(), { clock: () => new Date(START + 1_000) });
    await expect(sdkRefresh(later, server.fetchFn)).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("never stores a refresh response over tokens stored while it was in flight", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const a = worker(session());
    const refreshing = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    // The session is authorized again elsewhere, and A reads the new tokens for a request.
    await worker(session()).saveTokens(tokenSet("reauthorized"));
    await a.tokens();
    release();
    await expect(refreshing).resolves.toBe("AUTHORIZED");
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("reauthorized"));
  });

  it("does not recreate tokens that were removed while a refresh was in flight", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const refreshing = sdkRefresh(worker(session()), server.fetchFn);
    await server.firstArrival;
    await worker(session()).invalidateCredentials("all");
    release();
    await refreshing;
    await expect(worker(session()).tokens()).resolves.toBeUndefined();
  });

  it("uses tokens a worker outside the claim rotated when its own refresh is then rejected", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const b = worker(session());
    const refreshing = sdkRefresh(b, server.fetchFn);
    await server.firstArrival;
    // Another program rotates the refresh token without taking the claim.
    server.live.delete("test-refresh-one");
    server.live.add("test-refresh-r9");
    const store = session();
    await store.compareAndSetTokens!(rotated(9), (await store.getTokenRecord!()).version);
    release();
    await expect(refreshing).resolves.toBe("AUTHORIZED");
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(9));
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("removes rejected tokens at once, whatever the time, and keeps tokens it did not see rejected", async () => {
    const session = await authorized();
    const server = authorizationServer();
    server.live.clear();
    const provider = worker(session());
    await expect(sdkRefresh(provider, server.fetchFn)).resolves.toBe("INVALID_GRANT");
    await expect(worker(session()).tokens()).resolves.toBeUndefined();

    // A rejection the provider did not attribute to the stored tokens leaves them.
    await worker(session()).saveTokens(tokenSet("two"));
    await provider.tokens();
    await provider.invalidateCredentials("tokens");
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two"));
  });

  it("treats saves and rejections as refreshes again after a failed code exchange", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const provider = worker(session());
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
    await provider.codeVerifier();
    const exchange = await provider.coordinateFetch(server.fetchFn)(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code: "test-code" }),
    });
    expect(exchange.status).toBe(400);

    server.live.clear();
    await expect(sdkRefresh(provider, server.fetchFn)).resolves.toBe("INVALID_GRANT");
    await expect(worker(session()).tokens()).resolves.toBeUndefined();
  });

  it("keeps stored tokens when the authorization server rejects an authorization code", async () => {
    const session = await authorized();
    const starter = worker(session());
    const state = await starter.state();
    await starter.saveCodeVerifier("test-code-verifier");
    await starter.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
    const completing = worker(session());
    await completing.validateAuthorizationState(state);
    await completing.codeVerifier();
    await expect(completing.invalidateCredentials("tokens")).resolves.toBeUndefined();
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
  });

  it("without the coordinated fetch, never stores a refresh over newer or removed tokens", async () => {
    const session = await authorized();
    const diagnostics: McpFnOAuthClientDiagnostic[] = [];
    const a = worker(session(), { diagnostics: (event) => { diagnostics.push(event); } });
    await a.tokens();
    await worker(session()).saveTokens(tokenSet("two"));
    await a.saveTokens(tokenSet("stale"));
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two"));
    expect(diagnostics.at(-1)).toMatchObject({
      phase: "token-refresh",
      outcome: "succeeded",
      code: "MCPFN_OAUTH_REFRESH_SUPERSEDED",
    });

    const b = worker(session());
    await b.tokens();
    await worker(session()).invalidateCredentials("all");
    await b.saveTokens(tokenSet("late"));
    await expect(worker(session()).tokens()).resolves.toBeUndefined();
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

  it("still share one refresh between concurrent refreshes on one worker", async () => {
    const session = sharedSession("encrypted-unversioned");
    await worker(session()).saveTokens(tokenSet("one"));
    const server = authorizationServer();
    const release = server.hold();
    const provider = worker(session());
    const refreshes = Promise.all([sdkRefresh(provider, server.fetchFn), sdkRefresh(provider, server.fetchFn)]);
    await server.firstArrival;
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await expect(refreshes).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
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
