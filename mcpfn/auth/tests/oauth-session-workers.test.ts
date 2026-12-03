import { derivePkceS256Challenge } from "@superfunctions/oauth-core";
import { auth, parseErrorResponse } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  InvalidClientError,
  InvalidGrantError,
  ServerError,
  UnauthorizedClientError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { fetchWithinOrigin, type FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS,
  MCPFN_DISPATCHED_REFRESH_CLAIM_RETENTION_MS,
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
import { sha256Base64Url } from "../src/sha256.js";

const REDIRECT = "https://app.example.com/callback";
const ISSUER = "https://login.example.com/";
const START = Date.parse("2026-11-21T00:00:00.000Z");

/**
 * A shared record store; `versioned` models a conditional-write backend such
 * as a SQL row version. With `evictAt`, records are gone once their retention
 * hint has passed, as a TTL-evicting backend would do. With
 * `keepOmittedRetention`, a put without a hint keeps the record's earlier one,
 * as an upsert that only writes the columns it is given would.
 */
function recordStore(
  versioned: boolean,
  evictAt?: () => number,
  options: { keepOmittedRetention?: boolean } = {},
) {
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
    async put(key, value, putOptions?: McpFnEncryptedSessionRecordPutOptions) {
      await Promise.resolve();
      if (versioned && putOptions?.expectedVersion !== undefined) {
        const current = live(key)?.version ?? null;
        if (current !== putOptions.expectedVersion) return false;
      }
      if (putOptions?.retainUntil !== undefined || !options.keepOmittedRetention) {
        retention.set(key, putOptions?.retainUntil);
      }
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
function sharedSession(
  kind: StoreKind,
  evictAt?: () => number,
  backendOptions?: { keepOmittedRetention?: boolean },
): () => McpFnOAuthSessionStore {
  if (kind === "memory") {
    const store = new MemoryMcpFnOAuthSessionStore({ consistency: "compare-and-set" });
    return () => store;
  }
  const backend = recordStore(kind === "encrypted-versioned", evictAt, backendOptions);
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
    const key = `session-1:pending:${await sha256Base64Url(state)}`;
    // Beside the record, the session's index lists it (encrypted too).
    expect([...backend.records.keys()].sort()).toEqual([key, "session-1:pending-index"].sort());
    expect(backend.records.get(key)!.ciphertext).toMatch(/^sealed:/);
    expect(backend.records.get("session-1:pending-index")!.ciphertext).toMatch(/^sealed:/);
    expect(backend.records.get("session-1:pending-index")!.ciphertext).not.toContain(state);
    expect(backend.retention.get(key)).toBe(
      START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS,
    );
    await provider.validateAuthorizationState(state);
    expect(pendingRecordKeys(backend.records)).toEqual([]);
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

function pendingRecordKeys(records: Map<string, McpFnEncryptedSessionRecord>): string[] {
  return [...records.keys()].filter((key) => key.startsWith("session-1:pending:"));
}

/**
 * An encrypted session over a record store that ignores `retainUntil`, as a
 * plain get/put/delete adapter written before 0.2.0 does.
 */
function retentionIgnoringSession(versioned: boolean) {
  const backend = recordStore(versioned);
  const session = () => createEncryptedMcpFnOAuthSessionStore({
    namespace: "session-1",
    keyRef: "test-key-ref",
    cipher,
    store: backend.store,
  });
  return { backend, session };
}

/** Holds the next write of a pending record (not the index) until `resume()`. */
function pauseNextPendingPut(backend: ReturnType<typeof recordStore>) {
  const put = backend.store.put.bind(backend.store);
  let reached!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  let armed = true;
  backend.store.put = async (key, value, options) => {
    if (armed && key.includes(":pending:")) {
      armed = false;
      reached();
      await gate;
    }
    return put(key, value, options);
  };
  return { paused, resume };
}

/**
 * Holds the next write of a pending record (not the index) until `resume()`,
 * then lets it land and either reports a failure (a lost acknowledgement) or
 * never answers (the writer stopped before it could settle the record).
 */
function interruptNextPendingPut(
  backend: ReturnType<typeof recordStore>,
  afterLanding: "throw" | "stop",
) {
  const put = backend.store.put.bind(backend.store);
  let reached!: () => void;
  let resume!: () => void;
  let landed!: () => void;
  const paused = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const written = new Promise<void>((resolve) => { landed = resolve; });
  let armed = true;
  backend.store.put = async (key, value, options) => {
    if (!armed || !key.includes(":pending:")) return put(key, value, options);
    armed = false;
    reached();
    await gate;
    await put(key, value, options);
    landed();
    if (afterLanding === "throw") throw new Error("test: acknowledgement lost");
    return new Promise<boolean>(() => undefined);
  };
  return { paused, resume, written };
}

function pendingIndexEntries(records: Map<string, McpFnEncryptedSessionRecord>): unknown[] {
  const record = records.get("session-1:pending-index");
  if (!record) return [];
  const envelope = JSON.parse(record.ciphertext.slice("sealed:".length)) as {
    value: { entries: unknown[] } | null;
  };
  return envelope.value?.entries ?? [];
}

describe.each([true, false])(
  "encrypted pending records on a record store that ignores retainUntil (versioned: %s)",
  (versioned) => {
    const LIMIT = 64;
    const at = (time: number) => ({ clock: () => new Date(time) });

    it("keeps at most the bound of records across many abandoned authorizations", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      // Each authorization is abandoned and has expired (still within its
      // retention grace) by the time the next one starts.
      let time = START;
      for (let index = 0; index < 2 * LIMIT + 6; index += 1) {
        await worker(session(), at(time)).state();
        expect(pendingRecordKeys(backend.records).length).toBeLessThanOrEqual(LIMIT);
        time += DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS;
      }
      // Past the retention grace, records are reclaimed even below the bound.
      await worker(session(), at(time + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS)).state();
      expect(pendingRecordKeys(backend.records)).toHaveLength(1);
    });

    it("deletes every pending record when the session's pending authorizations are cleared", async () => {
      for (const scope of ["all", "state", "verifier"] as const) {
        const { backend, session } = retentionIgnoringSession(versioned);
        for (let index = 0; index < 5; index += 1) {
          const provider = worker(session());
          const state = await provider.state();
          await provider.saveCodeVerifier(`test-code-verifier-${index}`);
          await provider.redirectToAuthorization(authorizationUrl(state, `test-code-verifier-${index}`));
        }
        expect(pendingRecordKeys(backend.records)).toHaveLength(5);
        await worker(session()).invalidateCredentials(scope);
        expect(pendingRecordKeys(backend.records)).toEqual([]);
        // A flow started afterwards is listed and completes normally.
        const next = await worker(session()).state();
        expect(pendingRecordKeys(backend.records)).toHaveLength(1);
        await expect(worker(session()).validateAuthorizationState(next)).resolves.toBeUndefined();
        expect(pendingRecordKeys(backend.records)).toEqual([]);
      }
    });

    it("refuses a new authorization at the bound of live ones and keeps every live one", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const states: string[] = [];
      for (let index = 0; index < LIMIT; index += 1) states.push(await worker(session()).state());
      await expect(worker(session()).state()).rejects.toMatchObject({
        code: "MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT",
      });
      expect(pendingRecordKeys(backend.records)).toHaveLength(LIMIT);
      for (const state of states) {
        await expect(worker(session()).validateAuthorizationState(state)).resolves.toBeUndefined();
      }
      expect(pendingRecordKeys(backend.records)).toEqual([]);
      // Completed authorizations free their places.
      await expect(worker(session()).state()).resolves.toEqual(expect.any(String));
    });

    it("frees the place of an authorization whose exchange finished without a callback take", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const provider = worker(session());
      const state = await provider.state();
      await provider.saveCodeVerifier("test-code-verifier");
      await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
      await provider.invalidatePendingAuthorization();
      // The provider took no callback, so only an abandoned record remains.
      expect(pendingRecordKeys(backend.records)).toHaveLength(1);
      await provider.invalidateCredentials("state");
      expect(pendingRecordKeys(backend.records)).toEqual([]);
    });

    it.runIf(versioned)("keeps the entries of two workers starting at once", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const states = await Promise.all([
        worker(session()).state(),
        worker(session()).state(),
        worker(session()).state(),
      ]);
      expect(pendingRecordKeys(backend.records)).toHaveLength(3);
      // Every record was listed, so a clear reclaims all of them.
      await worker(session()).invalidateCredentials("all");
      expect(pendingRecordKeys(backend.records)).toEqual([]);
      for (const state of states) {
        await expect(worker(session()).validateAuthorizationState(state)).rejects.toMatchObject({
          code: "MCPFN_STATE_UNKNOWN",
        });
      }
    });

    it("still reports a late callback as expired while its record is retained", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const state = await worker(session()).state();
      const late = START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS + 60_000;
      await worker(session(), at(late)).state();
      await expect(worker(session(), at(late)).validateAuthorizationState(state)).rejects.toMatchObject({
        code: "MCPFN_STATE_EXPIRED",
      });
      // The expired callback took and deleted its record.
      expect(pendingRecordKeys(backend.records)).toHaveLength(1);
    });

    it("deletes a started record when another worker clears the session before it is written", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const { paused, resume } = pauseNextPendingPut(backend);
      // The start has listed its entry and is about to write its record.
      const started = worker(session()).state();
      await paused;
      await worker(session()).invalidateCredentials("all");
      resume();
      const state = await started;
      expect(pendingRecordKeys(backend.records)).toEqual([]);
      await expect(worker(session()).validateAuthorizationState(state)).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
      await worker(session()).invalidateCredentials("all");
      expect(pendingRecordKeys(backend.records)).toEqual([]);
    });

    it("keeps a start's record reclaimable when its write lands but reports a failure", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const put = backend.store.put.bind(backend.store);
      let loseAcknowledgement = true;
      backend.store.put = async (key, value, options) => {
        const written = await put(key, value, options);
        if (loseAcknowledgement && key.includes(":pending:")) {
          loseAcknowledgement = false;
          throw new Error("test: acknowledgement lost");
        }
        return written;
      };
      await expect(worker(session()).state()).rejects.toThrow("test: acknowledgement lost");
      expect(pendingRecordKeys(backend.records)).toHaveLength(1);
      await worker(session()).invalidateCredentials("all");
      expect(pendingRecordKeys(backend.records)).toEqual([]);
    });

    it("refuses a start instead of exceeding the bound when expired records cannot be deleted", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      for (let index = 0; index < LIMIT; index += 1) await worker(session()).state();
      const remove = backend.store.delete.bind(backend.store);
      let deletesFail = true;
      backend.store.delete = async (key) => {
        if (deletesFail && key.includes(":pending:")) throw new Error("test: delete unavailable");
        return remove(key);
      };
      // Every listed authorization has expired, but none of them can be deleted.
      const later = at(START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS + 60_000);
      await expect(worker(session(), later).state()).rejects.toMatchObject({
        code: "MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT",
      });
      expect(pendingRecordKeys(backend.records)).toHaveLength(LIMIT);
      deletesFail = false;
      await expect(worker(session(), later).state()).resolves.toEqual(expect.any(String));
      expect(pendingRecordKeys(backend.records)).toHaveLength(1);
    });

    it("leaves no unlisted record when a clear lands between a binding's read and its write", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const provider = worker(session());
      const state = await provider.state();
      await provider.saveCodeVerifier("test-code-verifier");
      const { paused, resume } = pauseNextPendingPut(backend);
      const binding = provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"))
        .catch(() => undefined);
      await paused;
      await worker(session()).invalidateCredentials("all");
      resume();
      await binding;
      expect(pendingRecordKeys(backend.records)).toEqual([]);
    });

    it("leaves no unlisted record when a callback takes a flow between its binding's read and write", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const provider = worker(session());
      const state = await provider.state();
      await provider.saveCodeVerifier("test-code-verifier");
      const { paused, resume } = pauseNextPendingPut(backend);
      const binding = provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"))
        .catch(() => undefined);
      await paused;
      await worker(session()).validateAuthorizationState(state);
      resume();
      await binding;
      // Whatever the binding left is listed, so a clear reclaims it.
      await worker(session()).invalidateCredentials("all");
      expect(pendingRecordKeys(backend.records)).toEqual([]);
    });

    it("deletes a record whose write landed with a lost acknowledgement after another worker's clear", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const { paused, resume } = interruptNextPendingPut(backend, "throw");
      // The start is admitted and listed, then a clear on another worker runs
      // wholly before its record write lands.
      const started = worker(session()).state();
      await paused;
      await worker(session()).invalidateCredentials("all");
      resume();
      await expect(started).rejects.toThrow("test: acknowledgement lost");
      expect(pendingRecordKeys(backend.records)).toHaveLength(1);
      await worker(session()).invalidateCredentials("all");
      expect(pendingRecordKeys(backend.records)).toEqual([]);
    });

    it("deletes a record whose writer stopped after another worker's clear, without that worker settling it", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const { paused, resume, written } = interruptNextPendingPut(backend, "stop");
      // The starting worker is discarded once its write lands: it never settles.
      void worker(session()).state();
      await paused;
      await worker(session()).invalidateCredentials("all");
      resume();
      await written;
      expect(pendingRecordKeys(backend.records)).toHaveLength(1);
      // The next change on another worker, here a start, deletes it.
      const next = await worker(session()).state();
      expect(pendingRecordKeys(backend.records)).toHaveLength(1);
      await expect(worker(session()).validateAuthorizationState(next)).resolves.toBeUndefined();
      expect(pendingRecordKeys(backend.records)).toEqual([]);
    });

    it("deletes a record a binding wrote back after a clear when the binding's worker stopped before settling", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      const provider = worker(session());
      const state = await provider.state();
      await provider.saveCodeVerifier("test-code-verifier");
      const { paused, resume, written } = interruptNextPendingPut(backend, "stop");
      void provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
      await paused;
      await worker(session()).invalidateCredentials("all");
      resume();
      await written;
      await worker(session()).invalidateCredentials("all");
      expect(pendingRecordKeys(backend.records)).toEqual([]);
    });

    it("admits the bound of new authorizations after a clear and keeps the index bounded", async () => {
      const { backend, session } = retentionIgnoringSession(versioned);
      for (let index = 0; index < LIMIT; index += 1) await worker(session()).state();
      await worker(session()).invalidateCredentials("all");
      expect(pendingRecordKeys(backend.records)).toEqual([]);
      // Reclaimed entries whose record was deleted take no place.
      const states: string[] = [];
      for (let index = 0; index < LIMIT; index += 1) states.push(await worker(session()).state());
      await expect(worker(session()).state()).rejects.toMatchObject({
        code: "MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT",
      });
      for (const state of states) {
        await expect(worker(session()).validateAuthorizationState(state)).resolves.toBeUndefined();
      }
      // Starting and clearing over and over keeps at most the bound of live
      // entries plus the bound of reclaimed ones.
      for (let index = 0; index < 3 * LIMIT; index += 1) {
        await worker(session()).state();
        await worker(session()).invalidateCredentials("all");
        expect(pendingIndexEntries(backend.records).length).toBeLessThanOrEqual(2 * LIMIT);
      }
      expect(pendingRecordKeys(backend.records)).toEqual([]);
    });
  },
);

describe("legacy pending authorization cleanup", () => {
  it("completes a legacy callback whose claim landed even when emptying its slots fails", async () => {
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
    await store.setState("test-legacy-state");
    await store.setCodeVerifier("test-legacy-verifier");
    failDeletes = true;
    const completing = worker(store);
    await expect(completing.validateAuthorizationState("test-legacy-state")).resolves.toBeUndefined();
    await expect(completing.codeVerifier()).resolves.toBe("test-legacy-verifier");
    await expect(worker(store).validateAuthorizationState("test-legacy-state")).rejects.toMatchObject({
      code: "MCPFN_STATE_UNKNOWN",
    });
  });
});

describe("legacy pending authorization take (versioned store)", () => {
  /** A versioned encrypted session whose record reads and writes can be intercepted. */
  function interceptedSession(hooks: {
    get?: (key: string, read: () => Promise<McpFnEncryptedSessionRecord | null>) => Promise<McpFnEncryptedSessionRecord | null>;
    afterPut?: (key: string, options: McpFnEncryptedSessionRecordPutOptions | undefined) => Promise<void>;
  }) {
    const backend = recordStore(true);
    const plain = createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher,
      store: backend.store,
    });
    const intercepted = createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher,
      store: {
        ...backend.store,
        get: (key) => hooks.get ? hooks.get(key, () => backend.store.get(key)) : backend.store.get(key),
        put: async (key, value, options) => {
          const written = await backend.store.put(key, value, options);
          await hooks.afterPut?.(key, options);
          return written;
        },
      },
    });
    return { plain, intercepted };
  }

  it("leaves the legacy authorization in place when its verifier cannot be read, so a retry completes it", async () => {
    let failVerifierRead = false;
    const { plain, intercepted } = interceptedSession({
      get: async (key, read) => {
        if (failVerifierRead && key.endsWith(":verifier")) {
          failVerifierRead = false;
          throw new Error("test storage outage");
        }
        return read();
      },
    });
    await plain.setState("test-legacy-state");
    await plain.setCodeVerifier("test-legacy-verifier");
    failVerifierRead = true;
    await expect(worker(intercepted).validateAuthorizationState("test-legacy-state"))
      .rejects.toThrow("test storage outage");

    const retrying = worker(intercepted);
    await expect(retrying.validateAuthorizationState("test-legacy-state")).resolves.toBeUndefined();
    await expect(retrying.codeVerifier()).resolves.toBe("test-legacy-verifier");
  });

  it.each(["before", "after"] as const)(
    "never hands a callback the verifier of a legacy flow started %s its state was claimed, and keeps that flow",
    async (when) => {
      let interleave = false;
      const { plain, intercepted } = interceptedSession({
        get: async (key, read) => {
          const record = await read();
          if (when === "before" && interleave && key.endsWith(":verifier")) {
            interleave = false;
            await startNewLegacyFlow();
          }
          return record;
        },
        afterPut: async (key, options) => {
          if (when === "after" && interleave && key.endsWith(":state") && options?.expectedVersion !== undefined) {
            interleave = false;
            await startNewLegacyFlow();
          }
        },
      });
      // A pre-0.2.0 worker starts another authorization: state first, then verifier.
      async function startNewLegacyFlow() {
        await plain.setState("test-legacy-state-two");
        await plain.setCodeVerifier("test-legacy-verifier-two");
      }
      await plain.setState("test-legacy-state-one");
      await plain.setCodeVerifier("test-legacy-verifier-one");
      interleave = true;
      const first = worker(intercepted);
      await expect(first.validateAuthorizationState("test-legacy-state-one")).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
      await expect(first.codeVerifier()).rejects.toBeDefined();

      const second = worker(intercepted);
      await expect(second.validateAuthorizationState("test-legacy-state-two")).resolves.toBeUndefined();
      await expect(second.codeVerifier()).resolves.toBe("test-legacy-verifier-two");
    },
  );
});

describe.each<StoreKind>(["memory", "encrypted-versioned", "encrypted-unversioned"])(
  "pending authorizations under invalidation (%s store)",
  (kind) => {
    it.each(["all", "state", "verifier"] as const)(
      "never lets a callback taken before clear('%s') exchange its code or store tokens",
      async (scope) => {
        const session = sharedSession(kind);
        await worker(session()).saveTokens(tokenSet("one"));
        const start = async () => {
          const starter = worker(session());
          const state = await starter.state();
          await starter.saveCodeVerifier("test-code-verifier");
          await starter.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
          const completing = worker(session());
          await completing.validateAuthorizationState(state);
          return completing;
        };
        const beforeExchange = await start();
        const duringExchange = await start();
        await expect(duringExchange.codeVerifier()).resolves.toBe("test-code-verifier");
        await worker(session()).invalidateCredentials(scope);

        await expect(beforeExchange.codeVerifier()).rejects.toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
        await expect(duringExchange.saveTokens(tokenSet("late"))).rejects.toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
        await expect(worker(session()).tokens()).resolves.toEqual(scope === "all" ? undefined : tokenSet("one"));
      },
    );

    it("rejects a callback whose take landed before a clear but returned after it", async () => {
      const session = sharedSession(kind);
      const state = await worker(session()).state();
      const store = session();
      const racing = override(store, {
        takePendingAuthorization: async (value) => {
          const taken = await store.takePendingAuthorization!(value);
          await worker(session()).invalidateCredentials("all");
          return taken;
        },
      });
      await expect(worker(racing).validateAuthorizationState(state)).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
    });

    it.each(["all", "state", "verifier"] as const)(
      "refuses a late exchange response after clear('%s') on the same worker",
      async (scope) => {
        const session = sharedSession(kind);
        await worker(session()).saveTokens(tokenSet("one"));
        const provider = worker(session());
        const state = await provider.state();
        await provider.saveCodeVerifier("test-code-verifier");
        await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
        await provider.validateAuthorizationState(state);
        await provider.codeVerifier();
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        const exchanging = provider.coordinateFetch(async () => {
          await held;
          return json(200, {
            access_token: "test-access-late-exchange",
            refresh_token: "test-refresh-late-exchange",
            token_type: "Bearer",
          });
        })(TOKEN_URL, exchangeRequest());
        await provider.invalidateCredentials(scope);
        release();
        const body = await (await exchanging).json() as OAuthTokens;
        await expect(provider.saveTokens({ ...body, issuer: ISSUER } as OAuthTokens)).rejects.toMatchObject({
          code: "MCPFN_STATE_UNKNOWN",
        });
        await expect(worker(session()).tokens()).resolves.toEqual(scope === "all" ? undefined : tokenSet("one"));
      },
    );

    it.each(["all", "state", "verifier"] as const)(
      "never leaves an exchange's tokens stored when clear('%s') committed between its check and its write",
      async (scope) => {
        const session = sharedSession(kind);
        await worker(session()).saveTokens(tokenSet("one"));
        const starter = worker(session());
        const state = await starter.state();
        await starter.saveCodeVerifier("test-code-verifier");
        await starter.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
        const store = session();
        let cleared = false;
        const clearOnce = async () => {
          if (cleared) return;
          cleared = true;
          await worker(session()).invalidateCredentials(scope);
        };
        const racing = override(store, kind === "encrypted-unversioned"
          ? {
            setTokens: async (value) => {
              await clearOnce();
              return store.setTokens(value);
            },
          }
          : {
            compareAndSetTokens: async (value, expected, options) => {
              await clearOnce();
              return store.compareAndSetTokens!(value, expected, options);
            },
          });
        const completing = worker(racing);
        await completing.validateAuthorizationState(state);
        await completing.codeVerifier();
        await expect(completing.saveTokens(tokenSet("late"))).rejects.toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
        expect(cleared).toBe(true);
        // A versioned store refuses the write. Without versioning the clear may
        // have removed tokens before the write landed, so nothing is put back.
        const kept = kind === "encrypted-unversioned" || scope === "all" ? undefined : tokenSet("one");
        await expect(worker(session()).tokens()).resolves.toEqual(kept);
      },
    );

    it.runIf(kind !== "encrypted-unversioned")(
      "never makes an exchange's tokens durable when its worker stops right after a clear landed",
      async () => {
        const session = sharedSession(kind);
        await worker(session()).saveTokens(tokenSet("one"));
        const starter = worker(session());
        const state = await starter.state();
        await starter.saveCodeVerifier("test-code-verifier");
        await starter.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
        const store = session();
        let stopped = false;
        const racing = override(store, {
          compareAndSetTokens: async (value, expected, options) => {
            if (!stopped) {
              await worker(session()).invalidateCredentials("state");
              stopped = true;
            }
            return store.compareAndSetTokens!(value, expected, options);
          },
          getTokenRecord: async () => {
            if (stopped) throw new Error("test worker stopped");
            return store.getTokenRecord!();
          },
        });
        const completing = worker(racing);
        await completing.validateAuthorizationState(state);
        await completing.codeVerifier();
        await expect(completing.saveTokens(tokenSet("late"))).rejects.toThrow();
        await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
      },
    );

    it("rejects a legacy callback whose take landed before a clear but returned after it", async () => {
      const session = sharedSession(kind);
      const store = session();
      await store.setState("test-legacy-state");
      await store.setCodeVerifier("test-legacy-verifier");
      const racing = override(store, {
        takeLegacyPendingAuthorization: async (value) => {
          const taken = await store.takeLegacyPendingAuthorization!(value);
          await worker(session()).invalidateCredentials("all");
          return taken;
        },
      });
      await expect(worker(racing).validateAuthorizationState("test-legacy-state")).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
    });

    it("retires a legacy authorization once the session starts a new one", async () => {
      const session = sharedSession(kind);
      const store = session();
      await store.setState("test-legacy-state");
      await store.setCodeVerifier("test-legacy-verifier");
      await worker(session()).state();
      await expect(worker(session()).validateAuthorizationState("test-legacy-state")).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
    });

    it("never replaces a bound verifier with another challenge", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      const state = await provider.state();
      await provider.saveCodeVerifier("test-code-verifier-first");
      await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier-first"));
      // Opening the same request again is harmless; another challenge is refused.
      await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier-first"));
      await provider.saveCodeVerifier("test-code-verifier-second");
      await expect(provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier-second")))
        .rejects.toMatchObject({ code: "MCPFN_PKCE_VERIFIER_CONFLICT" });
      const completing = worker(session());
      await completing.validateAuthorizationState(state);
      await expect(completing.codeVerifier()).resolves.toBe("test-code-verifier-first");
    });

    it("completes once an authorization a previous version left in the single state slot", async () => {
      const session = sharedSession(kind);
      const store = session();
      await store.setState("test-legacy-state");
      await store.setCodeVerifier("test-legacy-verifier");
      await expect(worker(session()).validateAuthorizationState("test-other-state")).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
      const completing = worker(session());
      await completing.validateAuthorizationState("test-legacy-state");
      await expect(completing.codeVerifier()).resolves.toBe("test-legacy-verifier");
      await expect(worker(session()).validateAuthorizationState("test-legacy-state")).rejects.toMatchObject({
        code: "MCPFN_STATE_UNKNOWN",
      });
      await expect(store.getState()).resolves.toBeUndefined();
      await expect(store.getCodeVerifier()).resolves.toBeUndefined();
    });

    it("abandons only the authorization of the callback that took it", async () => {
      const session = sharedSession(kind);
      const starter = worker(session());
      const state = await starter.state();
      await starter.saveCodeVerifier("test-code-verifier");
      await starter.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
      const completing = worker(session());
      await completing.validateAuthorizationState(state);
      await completing.invalidatePendingAuthorization("test-other-state");
      await expect(completing.codeVerifier()).resolves.toBe("test-code-verifier");
      await completing.invalidatePendingAuthorization(state);
      await expect(completing.codeVerifier()).rejects.toThrow(/No PKCE verifier/);
    });
  },
);

describe.each<StoreKind>(["memory", "encrypted-versioned", "encrypted-unversioned"])(
  "an exchange between codeVerifier() and its coordinated send (%s store)",
  (kind) => {
    const exchanged = {
      access_token: "test-access-exchange",
      refresh_token: "test-refresh-exchange",
      token_type: "Bearer",
    };

    /** A token endpoint answering every code exchange; `sent` counts the requests that reached it. */
    function tokenEndpoint() {
      const endpoint = {
        sent: 0,
        fetchFn: (async () => {
          endpoint.sent += 1;
          return json(200, exchanged);
        }) as FetchLike,
      };
      return endpoint;
    }

    /** The SDK's own `finishAuth()`: the provider that started the flow exchanges its code. */
    async function startedFlow(session: () => McpFnOAuthSessionStore, verifier: string) {
      const provider = worker(session());
      const state = await provider.state();
      await provider.saveCodeVerifier(verifier);
      await provider.redirectToAuthorization(authorizationUrl(state, verifier));
      return { provider, state };
    }

    it("completes the flow whose verifier it presents after the same provider starts another one", async () => {
      const session = sharedSession(kind);
      const { provider, state } = await startedFlow(session, "test-code-verifier-a");
      await expect(provider.codeVerifier()).resolves.toBe("test-code-verifier-a");
      // A second sign-in starts on the same provider before the first exchange is sent.
      const next = await provider.state();
      await provider.saveCodeVerifier("test-code-verifier-b");
      await provider.redirectToAuthorization(authorizationUrl(next, "test-code-verifier-b"));

      const endpoint = tokenEndpoint();
      const response = await provider.coordinateFetch(endpoint.fetchFn)(
        TOKEN_URL,
        exchangeRequest("test-code-verifier-a"),
      );
      await provider.saveTokens({ ...(await response.json() as OAuthTokens), issuer: ISSUER } as OAuthTokens);

      await expect(worker(session()).tokens()).resolves.toEqual({ ...exchanged, issuer: ISSUER });
      // The exchange finished its own flow, and only that one.
      await expect(session().getPendingAuthorization!(state)).resolves.toBeUndefined();
      await expect(session().getPendingAuthorization!(next)).resolves.toMatchObject({
        state: next,
        codeVerifier: "test-code-verifier-b",
      });
    });

    it.each([
      ["this", false],
      ["this", true],
      ["another", false],
      ["another", true],
    ] as const)(
      "sends no token request and stores no tokens once %s worker clears the session (another start in between: %s)",
      async (clearer, startedAnother) => {
        const session = sharedSession(kind);
        await worker(session()).saveTokens(tokenSet("one"));
        const { provider } = await startedFlow(session, "test-code-verifier-a");
        await expect(provider.codeVerifier()).resolves.toBe("test-code-verifier-a");
        if (startedAnother) await provider.state();
        await (clearer === "this" ? provider : worker(session())).invalidateCredentials("all");

        const endpoint = tokenEndpoint();
        await expect(provider.coordinateFetch(endpoint.fetchFn)(
          TOKEN_URL,
          exchangeRequest("test-code-verifier-a"),
        )).rejects.toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
        expect(endpoint.sent).toBe(0);
        await expect(worker(session()).tokens()).resolves.toBeUndefined();
      },
    );

    it("sends no token request for a validated callback once another worker clears the session", async () => {
      const session = sharedSession(kind);
      const { state } = await startedFlow(session, "test-code-verifier-a");
      const completing = worker(session());
      await completing.validateAuthorizationState(state);
      await expect(completing.codeVerifier()).resolves.toBe("test-code-verifier-a");
      await worker(session()).invalidateCredentials("all");

      const endpoint = tokenEndpoint();
      await expect(completing.coordinateFetch(endpoint.fetchFn)(
        TOKEN_URL,
        exchangeRequest("test-code-verifier-a"),
      )).rejects.toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
      expect(endpoint.sent).toBe(0);
      await expect(worker(session()).tokens()).resolves.toBeUndefined();
    });

    it("ends an exchange whose response body ignores the abort when its request aborts, and never stores that body", async () => {
      const session = sharedSession(kind);
      const { provider } = await startedFlow(session, "test-code-verifier-a");
      await expect(provider.codeVerifier()).resolves.toBe("test-code-verifier-a");
      let deliver!: () => void;
      let answered!: () => void;
      const headers = new Promise<void>((resolve) => { answered = resolve; });
      const fetchFn: FetchLike = async () => {
        answered();
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            deliver = () => {
              try {
                controller.enqueue(new TextEncoder().encode(JSON.stringify(exchanged)));
                controller.close();
              } catch {
                // The abandoned body was cancelled: nothing is delivered.
              }
            };
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      };
      const request = new AbortController();
      const exchange = provider.coordinateFetch(fetchFn)(TOKEN_URL, {
        ...exchangeRequest("test-code-verifier-a"),
        signal: request.signal,
      });
      await headers;
      request.abort(Object.assign(new Error("test request abort"), { code: "TEST_REQUEST_ABORT" }));
      await expect(exchange).rejects.toMatchObject({ code: "TEST_REQUEST_ABORT" });
      deliver();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await expect(worker(session()).tokens()).resolves.toBeUndefined();
    });

    it("cancels an abandoned exchange's response body, including one that arrives after the abort", async () => {
      const session = sharedSession(kind);
      const { provider } = await startedFlow(session, "test-code-verifier-a");
      await expect(provider.codeVerifier()).resolves.toBe("test-code-verifier-a");
      const cancelled: unknown[] = [];
      const stalled = () => new Response(new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => undefined),
        cancel: (reason) => { cancelled.push(reason); },
      }), { status: 200, headers: { "content-type": "application/json" } });
      let answered!: () => void;
      const headers = new Promise<void>((resolve) => { answered = resolve; });
      const reading = new AbortController();
      const exchange = provider.coordinateFetch(async () => { answered(); return stalled(); })(TOKEN_URL, {
        ...exchangeRequest("test-code-verifier-a"),
        signal: reading.signal,
      });
      await headers;
      reading.abort(Object.assign(new Error("test request abort"), { code: "TEST_REQUEST_ABORT" }));
      await expect(exchange).rejects.toMatchObject({ code: "TEST_REQUEST_ABORT" });
      await vi.waitFor(() => expect(cancelled).toHaveLength(1));

      const late = await startedFlow(session, "test-code-verifier-b");
      await expect(late.provider.codeVerifier()).resolves.toBe("test-code-verifier-b");
      let respond!: (response: Response) => void;
      const waiting = new AbortController();
      const lateExchange = late.provider.coordinateFetch(() => new Promise<Response>((resolve) => { respond = resolve; }))(
        TOKEN_URL,
        { ...exchangeRequest("test-code-verifier-b"), signal: waiting.signal },
      );
      await vi.waitFor(() => expect(respond).toBeTypeOf("function"));
      waiting.abort(Object.assign(new Error("test request abort"), { code: "TEST_REQUEST_ABORT" }));
      await expect(lateExchange).rejects.toMatchObject({ code: "TEST_REQUEST_ABORT" });
      respond(stalled());
      await vi.waitFor(() => expect(cancelled).toHaveLength(2));
    });

    it("sends no code when its request aborts while the exchange is checked", async () => {
      const session = sharedSession(kind);
      const { state } = await startedFlow(session, "test-code-verifier-a");
      const store = session();
      const completing = worker(store);
      await completing.validateAuthorizationState(state);
      await expect(completing.codeVerifier()).resolves.toBe("test-code-verifier-a");
      let checking!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => { checking = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const generation = store.getPendingAuthorizationGeneration!.bind(store);
      store.getPendingAuthorizationGeneration = async () => {
        checking();
        await gate;
        return generation();
      };
      const endpoint = tokenEndpoint();
      const request = new AbortController();
      const exchange = completing.coordinateFetch(endpoint.fetchFn)(TOKEN_URL, {
        ...exchangeRequest("test-code-verifier-a"),
        signal: request.signal,
      });
      await reached;
      request.abort(Object.assign(new Error("test request abort"), { code: "TEST_REQUEST_ABORT" }));
      release();
      await expect(exchange).rejects.toMatchObject({ code: "TEST_REQUEST_ABORT" });
      expect(endpoint.sent).toBe(0);
    });
  },
);

describe.each([true, false])("encrypted pending records with slow writes (versioned: %s)", (versioned) => {
  /** Pauses the next write of a pending record until `resume()`. */
  function pausingSession() {
    const backend = recordStore(versioned);
    let pause: { reached: () => void; gate: Promise<void> } | undefined;
    const put = backend.store.put.bind(backend.store);
    backend.store.put = async (key, value, options) => {
      if (pause && key.includes(":pending:")) {
        const current = pause;
        pause = undefined;
        current.reached();
        await current.gate;
      }
      return put(key, value, options);
    };
    const view = () => createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher,
      store: backend.store,
    });
    return {
      view,
      /** Resolves once the next pending write is paused; call the result to let it land. */
      async pauseNextPendingWrite(start: () => Promise<unknown>) {
        let reached!: () => void;
        let resume!: () => void;
        const paused = new Promise<void>((resolve) => { reached = resolve; });
        pause = { reached, gate: new Promise<void>((resolve) => { resume = resolve; }) };
        const running = start();
        await paused;
        return { resume, running };
      },
    };
  }

  it("never revives an authorization when its verifier binding lands after clear('all')", async () => {
    const session = pausingSession();
    const provider = worker(session.view());
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    const { resume, running } = await session.pauseNextPendingWrite(
      () => provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier")).catch(() => undefined),
    );
    await worker(session.view()).invalidateCredentials("all");
    resume();
    await running;
    await expect(worker(session.view()).validateAuthorizationState(state)).rejects.toMatchObject({
      code: "MCPFN_STATE_UNKNOWN",
    });
  });

  it.runIf(versioned)("never recreates an authorization a callback took while its binding was delayed", async () => {
    const session = pausingSession();
    const provider = worker(session.view());
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    const { resume, running } = await session.pauseNextPendingWrite(
      () => provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"))
        .then(() => "opened", (error: unknown) => error),
    );
    await worker(session.view()).validateAuthorizationState(state);
    resume();
    await expect(running).resolves.toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
    await expect(worker(session.view()).validateAuthorizationState(state)).rejects.toMatchObject({
      code: "MCPFN_STATE_UNKNOWN",
    });
  });
});

/**
 * An encrypted session over a shared record store whose next clear can be
 * paused before its `step`-th write or delete.
 */
function pausableClearSession(versioned: boolean) {
  const backend = recordStore(versioned);
  const view = () => createEncryptedMcpFnOAuthSessionStore({
    namespace: "session-1",
    keyRef: "test-key-ref",
    cipher,
    store: backend.store,
  });
  let pauseAt = 0;
  let operations = 0;
  let reached: () => void = () => undefined;
  let gate: Promise<void> = Promise.resolve();
  const pause = async () => {
    if (pauseAt > 0 && ++operations === pauseAt) {
      pauseAt = 0;
      reached();
      await gate;
    }
  };
  const { put, delete: remove } = backend.store;
  backend.store.put = async (key, value, options) => {
    await pause();
    return put.call(backend.store, key, value, options);
  };
  backend.store.delete = async (key) => {
    await pause();
    return remove.call(backend.store, key);
  };
  return {
    view,
    /**
     * Starts `clear`, paused before its `step`-th write or delete. Resolves
     * once it is paused (or finished, when it has fewer steps).
     */
    async clearPausedAt(step: number, clear: () => Promise<void>) {
      operations = 0;
      pauseAt = step;
      let resume!: () => void;
      gate = new Promise<void>((resolve) => { resume = resolve; });
      const paused = new Promise<void>((resolve) => { reached = resolve; });
      const clearing = clear();
      await Promise.race([paused, clearing]);
      pauseAt = 0;
      return {
        async finish() {
          resume();
          await clearing;
        },
      };
    },
  };
}

const CLEAR_STEPS = [1, 2, 3, 4, 5, 6];

describe.each([true, false])("encrypted clear('all') with a concurrent callback (versioned: %s)", (versioned) => {
  it.each(CLEAR_STEPS)("leaves no tokens when a callback stores its tokens before step %i of the clear", async (step) => {
    const session = pausableClearSession(versioned);
    await worker(session.view()).saveTokens(tokenSet("one"));
    const starter = worker(session.view());
    const state = await starter.state();
    await starter.saveCodeVerifier("test-code-verifier");
    await starter.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
    const completing = worker(session.view());
    await completing.validateAuthorizationState(state);
    await completing.codeVerifier();

    const before = await session.view().getPendingAuthorizationGeneration!();
    const clear = await session.clearPausedAt(step, () => worker(session.view()).invalidateCredentials("all"));
    const committed = (await session.view().getPendingAuthorizationGeneration!()) !== before;
    const saved = await completing.saveTokens(tokenSet("late")).then(
      () => "stored",
      (error: { code?: string }) => error.code,
    );
    await clear.finish();
    expect(saved).toBe(committed ? "MCPFN_STATE_UNKNOWN" : saved);
    expect(["stored", "MCPFN_STATE_UNKNOWN"]).toContain(saved);
    await expect(worker(session.view()).tokens()).resolves.toBeUndefined();
  });

  it.each(CLEAR_STEPS)(
    "never completes a legacy callback that runs after the clear retired pending authorizations (step %i)",
    async (step) => {
      for (const scope of ["all", "state"] as const) {
        const session = pausableClearSession(versioned);
        await worker(session.view()).saveTokens(tokenSet("one"));
        const legacy = session.view();
        await legacy.setState("test-legacy-state");
        await legacy.setCodeVerifier("test-legacy-verifier");

        const before = await session.view().getPendingAuthorizationGeneration!();
        const clear = await session.clearPausedAt(step, () => worker(session.view()).invalidateCredentials(scope));
        const committed = (await session.view().getPendingAuthorizationGeneration!()) !== before;
        const completing = worker(session.view());
        const outcome = await completing.validateAuthorizationState("test-legacy-state")
          .then(() => completing.codeVerifier())
          .then(() => completing.saveTokens(tokenSet("legacy")))
          .then(() => "stored", (error: { code?: string; message?: string }) => error.code ?? error.message);
        await clear.finish();
        if (committed) expect(outcome).not.toBe("stored");
        const after = await worker(session.view()).tokens();
        if (scope === "all") expect(after).toBeUndefined();
        else expect(after).toEqual(outcome === "stored" ? tokenSet("legacy") : tokenSet("one"));
      }
    },
  );

  it("fails to start an authorization when the slot a previous version left cannot be emptied", async () => {
    const backend = recordStore(versioned);
    const failing = createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher,
      store: {
        ...backend.store,
        delete: async (key) => {
          if (key.endsWith(":state")) throw new Error("test storage outage");
          return backend.store.delete(key);
        },
      },
    });
    await failing.setState("test-legacy-state");
    await failing.setCodeVerifier("test-legacy-verifier");
    const starter = worker(failing, { state: () => "test-new-state" });
    await expect(starter.state()).rejects.toThrow("test storage outage");
    await expect(worker(failing).validateAuthorizationState("test-new-state")).rejects.toMatchObject({
      code: "MCPFN_STATE_UNKNOWN",
    });
  });
  it.each(CLEAR_STEPS)(
    "keeps the registration of a flow another worker starts once the clear retired pending authorizations (step %i)",
    async (step) => {
      const session = pausableClearSession(versioned);
      await worker(session.view()).saveClientInformation({ client_id: "test-client-old" });
      await worker(session.view()).saveTokens(tokenSet("one"));
      const before = await session.view().getPendingAuthorizationGeneration!();
      const clear = await session.clearPausedAt(step, () => worker(session.view()).invalidateCredentials("all"));
      const committed = (await session.view().getPendingAuthorizationGeneration!()) !== before;
      let state: string | undefined;
      if (committed) {
        // A flow admitted to the new generation registers its client and starts.
        const starter = worker(session.view());
        await starter.saveClientInformation({ client_id: "test-client-new" });
        state = await starter.state();
        await starter.saveCodeVerifier("test-code-verifier");
        await starter.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
      }
      await clear.finish();
      if (state === undefined) return;
      const completing = worker(session.view());
      await completing.validateAuthorizationState(state);
      await expect(completing.codeVerifier()).resolves.toBe("test-code-verifier");
      await expect(completing.clientInformation()).resolves.toMatchObject({ client_id: "test-client-new" });
    },
  );
});

describe("encrypted session store without a global Web Crypto", () => {
  it("still clears credentials and retires pending authorizations", async () => {
    const session = sharedSession("encrypted-versioned");
    const state = await worker(session()).state();
    vi.stubGlobal("crypto", undefined);
    try {
      await expect(worker(session()).invalidateCredentials("all")).resolves.toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
    await expect(worker(session()).validateAuthorizationState(state)).rejects.toMatchObject({
      code: "MCPFN_STATE_UNKNOWN",
    });
  });
});

describe("memory session store", () => {
  it.each(["shared", "provider's own"])(
    "refuses a new authorization at 64 live ones instead of dropping a sign-in in progress (%s store)",
    async (which) => {
      const shared = new MemoryMcpFnOAuthSessionStore();
      const provider = which === "shared" ? worker(shared) : worker(shared, { store: undefined });
      const states: string[] = [];
      for (let i = 0; i < 64; i += 1) states.push(await provider.state());

      await expect(provider.state()).rejects.toMatchObject({
        code: "MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT",
      });
      // The oldest sign-in is still pending and completes.
      await provider.validateAuthorizationState(states[0]!);
      // Completing it makes room for the next one.
      await expect(provider.state()).resolves.toEqual(expect.any(String));
      await expect(provider.state()).rejects.toMatchObject({
        code: "MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT",
      });
    },
  );

  it("makes room at 64 pending authorizations by dropping only expired ones", async () => {
    const store = new MemoryMcpFnOAuthSessionStore();
    const ttl = DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS;
    const expired = await worker(store).state();
    const live: string[] = [];
    const later = worker(store, { clock: () => new Date(START + ttl / 2) });
    for (let i = 0; i < 63; i += 1) live.push(await later.state());
    // At the bound, a start once the first has expired drops only that one.
    const atExpiry = () => worker(store, { clock: () => new Date(START + ttl) });
    const added = await atExpiry().state();
    await expect(atExpiry().validateAuthorizationState(expired)).rejects.toMatchObject({
      code: "MCPFN_STATE_UNKNOWN",
    });
    for (const state of [live[0]!, live[62]!, added]) {
      await expect(store.getPendingAuthorization(state)).resolves.toMatchObject({ state });
    }
  });


  it("returns tokens and their version from the same moment", async () => {
    const store = new MemoryMcpFnOAuthSessionStore({ consistency: "compare-and-set" });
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
const OTHER_ISSUER = "https://other-login.example.com/";

function refreshRequest(refreshToken: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
  };
}

function exchangeRequest(codeVerifier?: string): RequestInit {
  return {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: "test-code",
      ...(codeVerifier === undefined ? {} : { code_verifier: codeVerifier }),
    }),
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

/**
 * A token endpoint that rotates refresh tokens and rejects any reuse; with
 * `rotate: false` it keeps the refresh token. Held requests honour their
 * abort signal. With `consumeFirst`, a refresh is accepted (and its refresh
 * token consumed) before its response is held, as a server that has
 * processed the request but whose answer is still in transit.
 */
function authorizationServer(options: { rotate?: boolean; consumeFirst?: boolean } = {}) {
  let issued = 1;
  const live = new Set(["test-refresh-one"]);
  const presented: string[] = [];
  let gate: Promise<void> | undefined;
  let arrived!: () => void;
  const firstArrival = new Promise<void>((resolve) => { arrived = resolve; });
  const fetchFn: FetchLike = async (_url, init) => {
    const form = init!.body as URLSearchParams;
    if (form.get("grant_type") === "authorization_code") return json(400, { error: "invalid_grant" });
    const refreshToken = form.get("refresh_token")!;
    presented.push(refreshToken);
    arrived();
    if (gate && !options.consumeFirst) await abortable(gate, init?.signal ?? undefined);
    let response: Response;
    if (!live.has(refreshToken)) {
      response = json(400, { error: "invalid_grant" });
    } else {
      issued += 1;
      if (options.rotate === false) {
        response = json(200, { access_token: `test-access-r${issued}`, token_type: "Bearer" });
      } else {
        live.delete(refreshToken);
        live.add(`test-refresh-r${issued}`);
        response = json(200, {
          access_token: `test-access-r${issued}`,
          refresh_token: `test-refresh-r${issued}`,
          token_type: "Bearer",
        });
      }
    }
    if (gate && options.consumeFirst) await abortable(gate, init?.signal ?? undefined);
    return response;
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

function abortable(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return promise;
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });
}

function rotated(n: number) {
  return {
    access_token: `test-access-r${n}`,
    refresh_token: `test-refresh-r${n}`,
    token_type: "Bearer",
    issuer: ISSUER,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What the MCP SDK's auth() does to refresh: read, send, then save or
 * invalidate. A save that throws sends the SDK to a new authorization.
 */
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
  try {
    await provider.saveTokens({ refresh_token: tokens.refresh_token, ...body, issuer: ISSUER } as never);
  } catch {
    return "REDIRECT";
  }
  return "AUTHORIZED";
}

/**
 * What the MCP SDK's auth() does with a token request's error answer: an
 * invalid or unauthorized client clears every credential, an invalid grant
 * the tokens.
 */
async function sdkReaction(provider: ReturnType<typeof worker>, response: Response) {
  const error = await parseErrorResponse(response);
  if (error instanceof InvalidClientError || error instanceof UnauthorizedClientError) {
    await provider.invalidateCredentials("all");
  } else if (error instanceof InvalidGrantError) {
    await provider.invalidateCredentials("tokens");
  }
  return error;
}

/** A local token endpoint whose /token answers 307 to /token-v2, which answers `status` with `body`. */
async function redirectingTokenServer(status: number, body: unknown) {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url!);
    request.resume();
    request.on("end", () => {
      if (request.url === "/token") {
        response.writeHead(307, { location: "/token-v2" }).end();
        return;
      }
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/token`,
    hits,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** Calls `onLost` whenever this view of the store fails to take the refresh claim. */
function watchClaims(store: McpFnOAuthSessionStore, onLost: () => void): McpFnOAuthSessionStore {
  return override(store, {
    claimTokenRefresh: async (claim, now) => {
      const claimed = await store.claimTokenRefresh!(claim, now);
      if (!claimed) onLost();
      return claimed;
    },
  });
}

/**
 * A view of `store` whose claim update marking the request dispatched lands,
 * and whose later renewals are `renew`.
 */
function afterDispatch(
  store: McpFnOAuthSessionStore,
  renew: NonNullable<McpFnOAuthSessionStore["renewTokenRefresh"]>,
): McpFnOAuthSessionStore {
  let marked = false;
  return override(store, {
    renewTokenRefresh: async (claim, at) => {
      if (claim.dispatched && !marked) {
        marked = true;
        return store.renewTokenRefresh!(claim, at);
      }
      return renew(claim, at);
    },
  });
}

/** A view of `store` with some operations replaced. */
function override(
  store: McpFnOAuthSessionStore,
  replaced: Partial<McpFnOAuthSessionStore>,
): McpFnOAuthSessionStore {
  return new Proxy(store, {
    get(target, property) {
      if (Object.hasOwn(replaced, property)) return replaced[property as keyof McpFnOAuthSessionStore];
      const value = Reflect.get(target, property, target) as unknown;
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

  it("releases the claim of a refresh aborted before it was sent, so another worker refreshes normally", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const a = worker(session());
    const tokens = await a.tokens();
    // As fetch() does, a request whose signal has aborted is never sent.
    const fetchFn: FetchLike = (url, init) =>
      init?.signal?.aborted ? Promise.reject(init.signal.reason) : server.fetchFn(url, init);
    await expect(a.coordinateFetch(fetchFn)(TOKEN_URL, {
      ...refreshRequest(tokens!.refresh_token!),
      signal: AbortSignal.abort(new Error("test caller abort")),
    })).rejects.toThrow("test caller abort");
    await expect(sdkRefresh(worker(session()), server.fetchFn)).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one"]);
    // Without compare-and-set the caller gets its own abort reason too.
    const unversioned = worker(sharedSession("encrypted-unversioned")());
    await unversioned.saveTokens(tokenSet("two"));
    await expect(unversioned.coordinateFetch(server.fetchFn)(TOKEN_URL, {
      ...refreshRequest("test-refresh-two"),
      signal: AbortSignal.abort(new Error("test caller abort")),
    })).rejects.toThrow("test caller abort");
    // Nothing was sent for it, whatever the fetch does with an aborted signal.
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("stops renewing a sent refresh whose answer never arrives once its last caller left, so another worker authorizes again", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const ttl = 40;
    const options = { refreshClaimTtlMs: ttl, clock: () => new Date() };
    const sent: string[] = [];
    // A fetch that never answers and ignores its abort signal.
    const stalled: FetchLike = async (_url, init) => {
      sent.push((init!.body as URLSearchParams).get("refresh_token")!);
      return new Promise<Response>(() => undefined);
    };
    const store = session();
    let renewals = 0;
    const counted = override(store, {
      renewTokenRefresh: (claim, now) => {
        renewals += 1;
        return store.renewTokenRefresh!(claim, now);
      },
    });
    const caller = new AbortController();
    const first = worker(counted, options).coordinateFetch(stalled)(TOKEN_URL, {
      ...refreshRequest("test-refresh-one"),
      signal: caller.signal,
    });
    await vi.waitFor(() => expect(sent).toEqual(["test-refresh-one"]));
    caller.abort(new Error("test caller abort"));
    await expect(first).rejects.toThrow("test caller abort");
    // One claim lifetime of grace, then renewal stops and the kept dispatched claim lapses.
    await sleep(ttl * 4);
    const stopped = renewals;
    await sleep(ttl * 2);
    expect(renewals).toBe(stopped);
    await expect(sdkRefresh(worker(session(), options), server.fetchFn)).resolves.toBe("INVALID_GRANT");
    expect(server.presented).toEqual([]);
  });

  it("commits a rotation whose caller aborted after it was sent, and another worker uses it", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const a = worker(session());
    const tokens = await a.tokens();
    const caller = new AbortController();
    const first = a.coordinateFetch(server.fetchFn)(TOKEN_URL, {
      ...refreshRequest(tokens!.refresh_token!),
      signal: caller.signal,
    });
    await server.firstArrival;
    caller.abort(new Error("test caller abort"));
    await expect(first).rejects.toThrow("test caller abort");
    release();
    await vi.waitFor(async () => expect(await worker(session()).tokens()).toEqual(rotated(2)));
    await expect(sdkRefresh(worker(session()), server.fetchFn)).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one", "test-refresh-r2"]);
  });

  it("ends only the aborted caller's wait when callers share one refresh", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const a = worker(session());
    const send = a.coordinateFetch(server.fetchFn);
    const caller = new AbortController();
    const aborted = send(TOKEN_URL, { ...refreshRequest("test-refresh-one"), signal: caller.signal });
    const joined = send(TOKEN_URL, refreshRequest("test-refresh-one"));
    await server.firstArrival;
    caller.abort(new Error("test caller abort"));
    await expect(aborted).rejects.toThrow("test caller abort");
    release();
    await expect((await joined).json()).resolves.toMatchObject({ refresh_token: "test-refresh-r2" });
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("rejects at once with the caller's reason when it aborts while another holder's claim is live, and takes no claim", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const store = session();
    const { version } = await store.getTokenRecord!();
    const other = { holder: "test-other-holder", tokenVersion: version!, expiresAt: START + 30_000 };
    await expect(store.claimTokenRefresh!(other, START)).resolves.toBe(true);
    const caller = new AbortController();
    const waiting = worker(session()).coordinateFetch(server.fetchFn)(TOKEN_URL, {
      ...refreshRequest("test-refresh-one"),
      signal: caller.signal,
    }).then(() => "answered", (error: Error) => error.message);
    await sleep(20);
    caller.abort(new Error("test caller abort"));
    await expect(Promise.race([waiting, sleep(1_000).then(() => "still waiting")])).resolves.toBe("test caller abort");
    await store.releaseTokenRefresh!("test-other-holder");
    // Longer than the waiting loop's longest pause: nothing claims or sends for the aborted caller.
    await sleep(400);
    expect(server.presented).toEqual([]);
    await expect(store.claimTokenRefresh!({ ...other, holder: "test-next-holder" }, START)).resolves.toBe(true);
  });

  it("shares one refresh between concurrent refreshes on one worker", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const provider = worker(session());
    const refreshes = Promise.all([sdkRefresh(provider, server.fetchFn), sdkRefresh(provider, server.fetchFn)]);
    await server.firstArrival;
    await sleep(10);
    release();
    await expect(refreshes).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("asks a server that keeps the refresh token once, and the waiting worker reuses the new version", async () => {
    const session = await authorized();
    const server = authorizationServer({ rotate: false });
    const release = server.hold();
    const a = worker(session());
    const b = worker(watchClaims(session(), () => release()));
    const first = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    await expect(Promise.all([first, sdkRefresh(b, server.fetchFn)])).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual({
      access_token: "test-access-r2",
      refresh_token: "test-refresh-one",
      token_type: "Bearer",
      issuer: ISSUER,
    });
  });

  it("keeps its claim while its request is outstanding, so no other worker presents the refresh token", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const clock = () => new Date();
    // Long enough that a stalled timer does not let the claim lapse.
    const a = worker(session(), { clock, refreshClaimTtlMs: 200 });
    const b = worker(session(), { clock, refreshClaimTtlMs: 5_000 });
    const first = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    const second = sdkRefresh(b, server.fetchFn);
    // Several claim lifetimes pass while A's request is outstanding.
    await sleep(700);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("keeps waiting for a sent request after its claim could not be renewed, and stores the rotation", async () => {
    const session = await authorized();
    const server = authorizationServer({ consumeFirst: true });
    const release = server.hold();
    const store = session();
    // The claim is marked dispatched; another holder has it by the time it is renewed.
    const losing = afterDispatch(store, async () => false);
    const a = worker(losing, { clock: () => new Date(), refreshClaimTtlMs: 40 });
    const refreshing = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    await sleep(100);
    release();
    await expect(refreshing).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("never abandons a sent refresh while its claim renewals stall, so a waiting worker does not present the consumed refresh token", async () => {
    const session = await authorized();
    // The server has already rotated the refresh token; only its answer is delayed.
    const server = authorizationServer({ consumeFirst: true });
    const release = server.hold();
    let now = START;
    const clock = () => new Date(now);
    let unstall!: () => void;
    const stalled = new Promise<void>((resolve) => { unstall = resolve; });
    const store = session();
    const slowRenewals = afterDispatch(store, async (claim, at) => {
      await stalled;
      return store.renewTokenRefresh!(claim, at);
    });
    const a = worker(slowRenewals, { clock, refreshClaimTtlMs: 40 });
    const b = worker(session(), { clock, refreshClaimTtlMs: 40 });
    const first = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    const second = sdkRefresh(b, server.fetchFn);
    // Past three quarters of the claim lifetime, with no renewal acknowledged;
    // the stored claim is still live.
    now = START + 35;
    await sleep(60);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    unstall();
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("retries storing an accepted rotation while it keeps the claim, so no worker presents the consumed refresh token", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const store = session();
    let failures = 0;
    let waiting: Promise<string> | undefined;
    const flaky = override(store, {
      compareAndSetTokens: async (value, expectedVersion, options) => {
        if (value?.refresh_token === "test-refresh-r2" && failures++ === 0) {
          // Another worker starts refreshing while the write is failing.
          waiting = sdkRefresh(worker(session()), server.fetchFn);
          await sleep(30);
          throw Object.assign(new Error("test storage timeout"), { code: "TEST_STORAGE_TIMEOUT" });
        }
        return store.compareAndSetTokens!(value, expectedVersion, options);
      },
    });
    await expect(sdkRefresh(worker(flaky), server.fetchFn)).resolves.toBe("AUTHORIZED");
    await expect(waiting).resolves.toBe("AUTHORIZED");
    expect(failures).toBeGreaterThanOrEqual(2);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("keeps retrying an accepted rotation through a store outage longer than a few retries, until the claim deadline", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const store = session();
    const clock = () => new Date();
    let failures = 0;
    let outageEnds = Number.POSITIVE_INFINITY;
    let waiting: Promise<string> | undefined;
    const outage = override(store, {
      compareAndSetTokens: async (value, expectedVersion, options) => {
        if (value?.refresh_token === "test-refresh-r2" && Date.now() < outageEnds) {
          if (failures++ === 0) {
            // The outage outlasts many retries but ends well within the claim lifetime.
            outageEnds = Date.now() + 1_200;
            waiting = sdkRefresh(worker(session(), { clock, refreshClaimTtlMs: 3_000 }), server.fetchFn);
          }
          throw Object.assign(new Error("test storage outage"), { code: "TEST_STORAGE_OUTAGE" });
        }
        return store.compareAndSetTokens!(value, expectedVersion, options);
      },
    });
    const refreshing = sdkRefresh(worker(outage, { clock, refreshClaimTtlMs: 3_000 }), server.fetchFn);
    await expect(refreshing).resolves.toBe("AUTHORIZED");
    await expect(waiting).resolves.toBe("AUTHORIZED");
    expect(failures).toBeGreaterThan(8);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("leaves its claim to expire instead of releasing it when an accepted rotation cannot be stored", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const store = session();
    const failing = override(store, {
      compareAndSetTokens: async () => {
        throw Object.assign(new Error("test storage outage"), { code: "TEST_STORAGE_OUTAGE" });
      },
    });
    let now = START;
    const refreshing = sdkRefresh(worker(failing, { clock: () => new Date(now += 5), refreshClaimTtlMs: 40 }), server.fetchFn);
    await expect(refreshing).rejects.toThrow(/test storage outage/);
    // Another worker finds the claim still held rather than presenting the consumed token.
    const { version } = await store.getTokenRecord!();
    await expect(store.claimTokenRefresh!({ holder: "test-other", tokenVersion: version!, expiresAt: START + 1_000 }, START))
      .resolves.toBe(false);
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("waits while another worker's claim is live and takes over an abandoned one that never sent its request", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const store = session();
    const { version } = await store.getTokenRecord!();
    await store.claimTokenRefresh!({ holder: "test-stopped-worker", tokenVersion: version!, expiresAt: START + 1_000 }, START);

    // The waiting worker's clock advances; it gives up at twice the claim lifetime.
    let ticks = 0;
    const waiting = worker(session(), { refreshClaimTtlMs: 40, clock: () => new Date(START + 10 * ticks++) });
    await expect(sdkRefresh(waiting, server.fetchFn)).resolves.toBe("temporarily_unavailable");
    expect(server.presented).toEqual([]);

    const later = worker(session(), { clock: () => new Date(START + 1_000) });
    await expect(sdkRefresh(later, server.fetchFn)).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("sends nothing when its claim cannot be marked dispatched, and a later worker takes the claim over", async () => {
    const session = await authorized();
    const server = authorizationServer();
    let ticks = 0;
    const unmarkable = worker(override(session(), { renewTokenRefresh: async () => false }), {
      refreshClaimTtlMs: 40,
      clock: () => new Date(START + 10 * ticks++),
    });
    await expect(sdkRefresh(unmarkable, server.fetchFn)).resolves.toBe("temporarily_unavailable");
    expect(server.presented).toEqual([]);

    const later = worker(session(), { clock: () => new Date(START + 1_000) });
    await expect(sdkRefresh(later, server.fetchFn)).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("never presents a refresh token again once its sent request outlived the claim, and reuses the late rotation", async () => {
    const session = await authorized();
    // The server has already rotated the refresh token; only its answer is delayed.
    const server = authorizationServer({ consumeFirst: true });
    const release = server.hold();
    let now = START;
    const clock = () => new Date(now);
    // The dispatch mark lands; every renewal after it fails.
    const a = worker(afterDispatch(session(), async () => false), { clock, refreshClaimTtlMs: 40 });
    const first = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    // The claim has expired; the successor's wait for the holder has not.
    now = START + 100;
    const b = worker(session(), { clock, refreshClaimTtlMs: 40 });
    const second = sdkRefresh(b, server.fetchFn);
    await sleep(50);
    expect(server.presented).toEqual(["test-refresh-one"]);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(a.tokens()).resolves.toEqual(rotated(2));
    await expect(b.tokens()).resolves.toEqual(rotated(2));
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("reports that re-authorization is needed, without presenting the refresh token, when a sent request never answers", async () => {
    const session = await authorized();
    const server = authorizationServer({ consumeFirst: true });
    const release = server.hold();
    let now = START;
    const a = worker(afterDispatch(session(), async () => false), {
      clock: () => new Date(now),
      refreshClaimTtlMs: 40,
    });
    const first = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    now = START + 100;
    const diagnostics: McpFnOAuthClientDiagnostic[] = [];
    let ticks = 0;
    const b = worker(session(), {
      refreshClaimTtlMs: 40,
      clock: () => new Date(START + 100 + 5 * ticks++),
      diagnostics: (event) => { diagnostics.push(event); },
    });
    await expect(sdkRefresh(b, server.fetchFn)).resolves.toBe("INVALID_GRANT");
    expect(server.presented).toEqual(["test-refresh-one"]);
    expect(diagnostics.filter((event) => event.phase === "token-refresh" && event.outcome === "failed")
      .map((event) => event.code)).toEqual(["MCPFN_OAUTH_REAUTHORIZATION_REQUIRED"]);
    // The session now starts a new authorization instead of presenting the token.
    await expect(sdkRefresh(worker(session(), { clock: () => new Date(START + 1_000) }), server.fetchFn))
      .resolves.toBe("REDIRECT");
    expect(server.presented).toEqual(["test-refresh-one"]);

    // Should the holder's answer still arrive, its rotation is stored.
    release();
    await expect(first).resolves.toBe("AUTHORIZED");
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("keeps an expired dispatched claim from being taken over for its token version, past its retention", async () => {
    let at = START;
    const session = sharedSession(kind, () => at);
    const store = session();
    await worker(store).saveTokens(tokenSet("one"));
    const { version } = await store.getTokenRecord!();
    const holder = { holder: "test-sending-worker", tokenVersion: version!, expiresAt: START + 40 };
    await expect(store.claimTokenRefresh!(holder, START)).resolves.toBe(true);
    await expect(store.renewTokenRefresh!({ ...holder, dispatched: true }, START)).resolves.toBe(true);

    const successor = { holder: "test-successor", tokenVersion: version!, expiresAt: START + 1_100 };
    await expect(store.claimTokenRefresh!(successor, START + 10)).resolves.toBe(false);
    at = START + 1_000;
    await expect(store.claimTokenRefresh!(successor, at)).resolves.toBe("dispatched");
    // A claim for another token version does not replace it while its version is stored.
    const stale = { ...successor, tokenVersion: "test-other-version" };
    await expect(store.claimTokenRefresh!(stale, at)).resolves.toBe(false);
    // Once the session moved on, it no longer holds anything back.
    await worker(store).saveTokens(tokenSet("two"));
    await expect(store.claimTokenRefresh!(stale, at)).resolves.toBe(true);
  });

  it("never lets a claim made from a stale token version drop the dispatched claim of the stored version", async () => {
    const session = await authorized();
    const server = authorizationServer({ consumeFirst: true });
    let now = START;
    const clock = () => new Date(now);
    // W reads version one and stalls before claiming; its claim is then made
    // at the time it resumes.
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    let stalled!: () => void;
    const reachedClaim = new Promise<void>((resolve) => { stalled = resolve; });
    const shared = session();
    let firstClaim = true;
    const w = worker(override(shared, {
      claimTokenRefresh: async (claim, at) => {
        if (!firstClaim) return shared.claimTokenRefresh!(claim, at);
        firstClaim = false;
        stalled();
        await resumed;
        return shared.claimTokenRefresh!({ ...claim, expiresAt: now + 40 }, now);
      },
    }), { clock, refreshClaimTtlMs: 40 });
    const stale = sdkRefresh(w, server.fetchFn);
    await reachedClaim;

    // Meanwhile the session rotates to version two, whose refresh H sends;
    // H's renewals fail and its answer is late.
    await expect(sdkRefresh(worker(session(), { clock }), server.fetchFn)).resolves.toBe("AUTHORIZED");
    const release = server.hold();
    const h = worker(afterDispatch(session(), async () => false), { clock, refreshClaimTtlMs: 40 });
    const held = sdkRefresh(h, server.fetchFn);
    await vi.waitFor(() => expect(server.presented).toEqual(["test-refresh-one", "test-refresh-r2"]));
    now = START + 100;

    resume();
    await expect(stale).resolves.toBe("AUTHORIZED");
    const x = worker(session(), { clock, refreshClaimTtlMs: 40 });
    const third = sdkRefresh(x, server.fetchFn);
    await sleep(50);
    expect(server.presented).toEqual(["test-refresh-one", "test-refresh-r2"]);
    release();
    await expect(Promise.all([held, third])).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one", "test-refresh-r2"]);
    await expect(x.tokens()).resolves.toEqual(rotated(3));
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(3));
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

  it("never presents a refresh token whose version moved on, even when the stored tokens cannot answer it", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const a = worker(session());
    await a.tokens();
    const elsewhere = { ...tokenSet("elsewhere"), issuer: OTHER_ISSUER };
    await worker(session()).saveTokens(elsewhere);

    const response = await a.coordinateFetch(server.fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_grant" });
    await a.invalidateCredentials("tokens");
    expect(server.presented).toEqual([]);
    await expect(worker(session()).tokens()).resolves.toEqual(elsewhere);
  });

  it("answers with the tokens stored while its request was outstanding", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const a = worker(session());
    await a.tokens();
    const responding = a.coordinateFetch(server.fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    await server.firstArrival;
    // The session is authorized again elsewhere.
    await worker(session()).saveTokens(tokenSet("reauthorized"));
    release();
    const { issuer: _issuer, ...current } = tokenSet("reauthorized");
    await expect((await responding).json()).resolves.toEqual(current);
    await a.saveTokens({ ...current, issuer: ISSUER });
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("reauthorized"));
  });

  it("does not recreate tokens removed while its request was outstanding, and reports no authorization", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const refreshing = sdkRefresh(worker(session()), server.fetchFn);
    await server.firstArrival;
    await worker(session()).invalidateCredentials("all");
    release();
    await expect(refreshing).resolves.toBe("INVALID_GRANT");
    await expect(worker(session()).tokens()).resolves.toBeUndefined();
  });

  it("removes nothing when a worker without the coordinated fetch has the refresh token rejected, so an accepted rotation is stored", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const refreshing = sdkRefresh(worker(session()), server.fetchFn);
    await server.firstArrival;
    const diagnostics: McpFnOAuthClientDiagnostic[] = [];
    const uncoordinated = worker(session(), { diagnostics: (event) => { diagnostics.push(event); } });
    await uncoordinated.tokens();
    await uncoordinated.invalidateCredentials("tokens");
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
    expect(diagnostics.at(-1)).toMatchObject({
      phase: "token-refresh",
      outcome: "failed",
      code: "MCPFN_OAUTH_REFRESH_SUPERSEDED",
      details: { uncoordinated: true },
    });
    release();
    await expect(refreshing).resolves.toBe("AUTHORIZED");
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });
  it("lets a sign-out after such a rejection win over the accepted rotation", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const refreshing = sdkRefresh(worker(session()), server.fetchFn);
    await server.firstArrival;
    const uncoordinated = worker(session());
    await uncoordinated.tokens();
    await uncoordinated.invalidateCredentials("tokens");
    await worker(session()).invalidateCredentials("all");
    release();
    await expect(refreshing).resolves.toBe("INVALID_GRANT");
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

  it("removes the tokens whose refresh was rejected, bound to their version rather than their refresh token", async () => {
    const session = await authorized();
    const server = authorizationServer();
    server.live.clear();
    const provider = worker(session());
    await expect(sdkRefresh(provider, server.fetchFn)).resolves.toBe("INVALID_GRANT");
    await expect(worker(session()).tokens()).resolves.toBeUndefined();

    // Rejected again; before the SDK reports it, the session stores a new
    // version that happens to carry the same refresh token.
    await worker(session()).saveTokens(tokenSet("one"));
    await provider.tokens();
    const response = await provider.coordinateFetch(server.fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(response.status).toBe(400);
    await worker(session()).saveTokens(tokenSet("one"));
    await provider.invalidateCredentials("tokens");
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
  });

  it("stores nothing from a malformed refresh response", async () => {
    const session = await authorized();
    const presented: string[] = [];
    const malformed: FetchLike = async (_url, init) => {
      presented.push((init!.body as URLSearchParams).get("refresh_token")!);
      return json(200, { access_token: "test-access-malformed", refresh_token: 5, expires_in: "soon" });
    };
    const provider = worker(session());
    await provider.tokens();
    const response = await provider.coordinateFetch(malformed)(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(response.status).toBe(200);
    expect(presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
  });

  it.each([
    ["a success", 200, { access_token: "test-access-malformed", refresh_token: 5, expires_in: "soon" }],
    ["an error", 400, { error: "invalid_request", error_description: 42 }],
    ["an invalid_grant", 400, { error: "invalid_grant", error_description: 42 }],
    ["a gateway's JSON error", 502, { error: "bad_gateway" }],
    ["a gateway's JSON invalid_grant", 503, { error: "invalid_grant", error_description: "upstream" }],
    ["a 401 invalid_grant", 401, { error: "invalid_grant" }],
    ["a redirect the fetch did not follow", 307, null],
  ] as const)("keeps the dispatched claim after %s, so no other worker presents the refresh token again", async (_label, status, answer) => {
    const session = await authorized();
    const server = authorizationServer();
    // The server rotates the refresh token, but its answer cannot be read as tokens or an OAuth error.
    const unreadable: FetchLike = async (url, init) => {
      await server.fetchFn(url, init);
      return answer === null
        ? new Response(null, { status, headers: { location: TOKEN_URL } })
        : json(status, answer);
    };
    let ticks = 0;
    const options = { refreshClaimTtlMs: 40, clock: () => new Date(START + 5 * ticks++) };
    const first = await worker(session(), options).coordinateFetch(unreadable)(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(first.status).toBe(status);
    await expect(sdkRefresh(worker(session(), options), server.fetchFn)).resolves.toBe("INVALID_GRANT");
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("keeps the dispatched claim on an unfollowed redirect, and the claim is dispatched for another holder", async () => {
    const session = await authorized();
    const store = session();
    const redirecting: FetchLike = async () => new Response(null, { status: 307, headers: { location: TOKEN_URL } });
    const first = await worker(store).coordinateFetch(redirecting)(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(first.status).toBe(307);
    // Long after the claim expired, another holder still may not present the refresh token.
    const { version } = await store.getTokenRecord!();
    const now = Date.now() + 600_000;
    await expect(store.claimTokenRefresh!({ holder: "test-other-holder", tokenVersion: version!, expiresAt: now + 30_000 }, now))
      .resolves.toBe("dispatched");
  });

  /** Whether another holder could take the session's refresh claim long after it expired. */
  async function claimByOtherHolder(store: McpFnOAuthSessionStore) {
    const { version } = await store.getTokenRecord!();
    const now = Date.now() + 600_000;
    return store.claimTokenRefresh!({ holder: "test-other-holder", tokenVersion: version!, expiresAt: now + 30_000 }, now);
  }

  function redirectToTokenEndpoint(send: FetchLike, hops: string[]): FetchLike {
    return async (url, init) => {
      hops.push(String(url));
      return String(url) === TOKEN_URL
        ? new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } })
        : send(url, init);
    };
  }

  it("sends the SDK's same-origin redirect on under the refresh's claim, once for every caller, so its rotation is stored and no other worker presents the grant", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const hops: string[] = [];
    const moved: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      return server.fetchFn(url, init);
    };
    const provider = worker(session());
    await provider.tokens();
    // As the SDK sends its token request: fetchWithinOrigin() follows the redirect.
    const sdkFetch = fetchWithinOrigin(provider.coordinateFetch(moved));
    const [first, second] = await Promise.all([
      sdkFetch(TOKEN_URL, refreshRequest("test-refresh-one")),
      sdkFetch(TOKEN_URL, refreshRequest("test-refresh-one")),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(hops).toEqual([TOKEN_URL, `${TOKEN_URL}-v2`]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
    await expect(sdkRefresh(worker(session()), server.fetchFn)).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one", rotated(2).refresh_token]);
  });

  it.each(["initial", "intermediate", "replacement", "joined"] as const)("keeps the SDK redirect chain under one claim for the %s form", async (change) => {
    const session = await authorized();
    const store = session();
    const hops: string[] = [];
    const chain: FetchLike = async (url, init) => {
      hops.push(String(url));
      await Promise.resolve();
      const changeAt = change === "intermediate" ? 2 : 1;
      if (hops.length === changeAt) {
        if (change === "replacement") init!.body = new URLSearchParams(init!.body as URLSearchParams);
        (init!.body as URLSearchParams).set("scope", "test-scope");
      }
      const hasScope = hops.length === changeAt || (change !== "replacement" && change !== "joined" && hops.length > changeAt);
      expect((init!.body as URLSearchParams).get("scope")).toBe(hasScope ? "test-scope" : null);
      return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-${hops.length}` } });
    };
    const provider = worker(store, { refreshClaimTtlMs: 200 });
    await provider.tokens();
    const coordinated = provider.coordinateFetch(chain);
    const first = change === "joined" ? coordinated(TOKEN_URL, { ...refreshRequest("test-refresh-one"), redirect: "manual" }) : undefined;
    const response = await fetchWithinOrigin(coordinated)(TOKEN_URL, refreshRequest("test-refresh-one"));
    if (first) expect((await first).status).toBe(307);
    expect(response.status).toBe(307);
    expect(hops).toHaveLength(6);
    expect(await sdkReaction(provider, response)).not.toBeInstanceOf(InvalidGrantError);
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it("returns the redirect to a caller that chose redirect \"manual\" after one request, and keeps the claim", async () => {
    const session = await authorized();
    const store = session();
    const server = authorizationServer();
    const hops: string[] = [];
    const provider = worker(store);
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(redirectToTokenEndpoint(server.fetchFn, hops));
    const response = await fetchFn(TOKEN_URL, { ...refreshRequest("test-refresh-one"), redirect: "manual" });
    expect(response.status).toBe(307);
    expect(hops).toEqual([TOKEN_URL]);
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it("never sends the grant again for an independent request once the SDK's redirect budget is spent, even to a self-redirecting endpoint", async () => {
    const session = await authorized();
    const store = session();
    const hops: string[] = [];
    const loop: FetchLike = async (url) => {
      hops.push(String(url));
      return new Response(null, { status: 307, headers: { location: TOKEN_URL } });
    };
    const provider = worker(store, { refreshClaimTtlMs: 200, clock: () => new Date() });
    await provider.tokens();
    const sdkFetch = fetchWithinOrigin(provider.coordinateFetch(loop));
    expect((await sdkFetch(TOKEN_URL, refreshRequest("test-refresh-one"))).status).toBe(307);
    expect(hops).toHaveLength(6);
    // A new request (a retry of auth()) to the endpoint its redirects named
    // cannot be told from a follow: it is refused unsent.
    await expect(sdkFetch(TOKEN_URL, refreshRequest("test-refresh-one")))
      .rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    expect(hops).toHaveLength(6);
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it("never follows a redirect a manual caller left unfollowed for an independent request to its target", async () => {
    const session = await authorized();
    const store = session();
    const server = authorizationServer();
    const hops: string[] = [];
    const moved: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      return server.fetchFn(url, init);
    };
    const provider = worker(store, { refreshClaimTtlMs: 200, clock: () => new Date() });
    await provider.tokens();
    const manual = await provider.coordinateFetch(moved)(TOKEN_URL, { ...refreshRequest("test-refresh-one"), redirect: "manual" });
    expect(manual.status).toBe(307);
    const independent = provider.coordinateFetch(moved)(`${TOKEN_URL}-v2`, { ...refreshRequest("test-refresh-one"), redirect: "manual" });
    await expect(independent).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    expect(hops).toEqual([TOKEN_URL]);
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it("never sends or answers a later refresh that starts at a redirect's target with the redirected refresh's settled outcome", async () => {
    const session = await authorized();
    const server = authorizationServer({ rotate: false });
    const hops: string[] = [];
    const moved: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      return server.fetchFn(url, init);
    };
    const provider = worker(session());
    await provider.tokens();
    const sdkFetch = fetchWithinOrigin(provider.coordinateFetch(moved));
    const first = await sdkFetch(TOKEN_URL, refreshRequest("test-refresh-one"));
    await expect(first.json()).resolves.toMatchObject({ access_token: "test-access-r2" });
    await provider.tokens();
    // Without a continuation it cannot be told from a rebuilt retry of that follow.
    await expect(sdkFetch(`${TOKEN_URL}-v2`, refreshRequest("test-refresh-one")))
      .rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    expect(hops).toEqual([TOKEN_URL, `${TOKEN_URL}-v2`]);
  });

  it("checks the session again for a request that reuses a finished redirect chain's body, never answering with its pre-sign-out tokens", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const moved: FetchLike = async (url, init) => String(url) === TOKEN_URL
      ? new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } })
      : server.fetchFn(url, init);
    const provider = worker(session());
    await provider.tokens();
    const init = refreshRequest("test-refresh-one");
    const first = await fetchWithinOrigin(provider.coordinateFetch(moved))(TOKEN_URL, init);
    expect(first.status).toBe(200);
    await worker(session()).invalidateCredentials("all");
    await expect(provider.coordinateFetch(moved)(`${TOKEN_URL}-v2`, { ...init, redirect: "manual" }))
      .rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toBeUndefined();
  });

  it("sends a joined SDK request on to the target the redirect named for its own URL, through its own fetch, under the same claim", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const hops: string[] = [];
    const ownHops: string[] = [];
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const relative: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) {
        await held;
        return new Response(null, { status: 307, headers: { location: "next" } });
      }
      return server.fetchFn(url, init);
    };
    const own: FetchLike = async (url, init) => {
      ownHops.push(String(url));
      return server.fetchFn(url, init);
    };
    const provider = worker(session(), { refreshClaimTtlMs: 200, clock: () => new Date() });
    await provider.tokens();
    const manual = provider.coordinateFetch(relative)(TOKEN_URL, { ...refreshRequest("test-refresh-one"), redirect: "manual" });
    const joined = fetchWithinOrigin(provider.coordinateFetch(own))("https://login.example.com/v2/token", refreshRequest("test-refresh-one"));
    answer();
    expect((await manual).status).toBe(307);
    expect((await joined).status).toBe(200);
    // The joined request's redirect resolves against its own URL, and goes out through its own fetch.
    expect(hops).toEqual([TOKEN_URL]);
    expect(ownHops).toEqual(["https://login.example.com/v2/next"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("refuses to share a redirected refresh sent on through another fetch, so its grant goes out once and the claim stays kept", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const moved = (hops: string[]): FetchLike => async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      return server.fetchFn(url, init);
    };
    const oneHops: string[] = [];
    const twoHops: string[] = [];
    const provider = worker(session());
    await provider.tokens();
    const release = server.hold();
    const settled = Promise.allSettled([
      fetchWithinOrigin(provider.coordinateFetch(moved(oneHops)))(TOKEN_URL, refreshRequest("test-refresh-one")),
      fetchWithinOrigin(provider.coordinateFetch(moved(twoHops)))(TOKEN_URL, refreshRequest("test-refresh-one")),
    ]);
    await server.firstArrival;
    release();
    const [one, two] = await settled;
    expect(one).toMatchObject({ status: "fulfilled", value: { status: 200 } });
    expect(two).toMatchObject({ status: "rejected", reason: { code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" } });
    expect(oneHops).toEqual([TOKEN_URL, `${TOKEN_URL}-v2`]);
    expect(twoHops).toEqual([]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("never sends a manual retry that reuses its init after a redirect back to the same URL, so the grant goes out once and the claim stays dispatched", async () => {
    const session = await authorized();
    const store = session();
    const hops: string[] = [];
    const loopBack: FetchLike = async (url) => {
      hops.push(String(url));
      return new Response(null, { status: 307, headers: { location: TOKEN_URL } });
    };
    const provider = worker(store, { refreshClaimTtlMs: 200, clock: () => new Date() });
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(loopBack);
    const init: RequestInit = { ...refreshRequest("test-refresh-one"), redirect: "manual" };
    expect((await fetchFn(TOKEN_URL, init)).status).toBe(307);
    await expect(fetchFn(TOKEN_URL, init)).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    expect(hops).toEqual([TOKEN_URL]);
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
    init.body = "{}";
    await expect(fetchFn(`${ISSUER}metadata`, init)).resolves.toMatchObject({ status: 307 });
    expect(hops).toEqual([TOKEN_URL, `${ISSUER}metadata`]);
  });

  it("starts a redirected refresh anew, under the kept claim, when the last caller left it before it was sent", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const hops: string[] = [];
    const moved: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      return server.fetchFn(url, init);
    };
    const provider = worker(session());
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(moved);
    const leaving = new AbortController();
    const first: RequestInit = { ...refreshRequest("test-refresh-one"), redirect: "manual", signal: leaving.signal };
    const second: RequestInit = { ...refreshRequest("test-refresh-one"), redirect: "manual" };
    const answers = await Promise.all([fetchFn(TOKEN_URL, first), fetchFn(TOKEN_URL, second)]);
    expect(answers.map((response) => response.status)).toEqual([307, 307]);
    // As fetchWithinOrigin() sends each on: a new request with the same body.
    const left = fetchFn(`${TOKEN_URL}-v2`, { ...first });
    leaving.abort(new Error("test-first-caller-left"));
    const continued = fetchFn(`${TOKEN_URL}-v2`, { ...second });
    await expect(left).rejects.toThrow("test-first-caller-left");
    expect((await continued).status).toBe(200);
    expect(hops).toEqual([TOKEN_URL, `${TOKEN_URL}-v2`]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("shares a redirected refresh sent on through two wrappers of the global fetch, so both get the stored rotation", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const hops: string[] = [];
    vi.stubGlobal("fetch", (async (url: string | URL, init?: RequestInit) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      return server.fetchFn(url, init);
    }) as typeof fetch);
    try {
      const provider = worker(session());
      await provider.tokens();
      const responses = await Promise.all([
        fetchWithinOrigin(provider.coordinateFetch())(TOKEN_URL, refreshRequest("test-refresh-one")),
        fetchWithinOrigin(provider.coordinateFetch())(TOKEN_URL, refreshRequest("test-refresh-one")),
      ]);
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(hops).toEqual([TOKEN_URL, `${TOKEN_URL}-v2`]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("shares a redirected refresh sent on for two requests that reuse one init, so both get its real answer", async () => {
    const session = await authorized();
    const hops: string[] = [];
    const moved: FetchLike = async (url) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      return json(502, { error: "test-gateway-error" });
    };
    const provider = worker(session(), { refreshClaimTtlMs: 200, clock: () => new Date() });
    await provider.tokens();
    const sdkFetch = fetchWithinOrigin(provider.coordinateFetch(moved));
    const init = refreshRequest("test-refresh-one");
    const responses = await Promise.all([sdkFetch(TOKEN_URL, init), sdkFetch(TOKEN_URL, init)]);
    expect(responses.map((response) => response.status)).toEqual([502, 502]);
    expect(hops).toEqual([TOKEN_URL, `${TOKEN_URL}-v2`]);
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
  });

  it("never sends a manual retry of either of two inits that share one form and received a redirect back to the same URL", async () => {
    const session = await authorized();
    const store = session();
    const hops: string[] = [];
    const loopBack: FetchLike = async (url) => {
      hops.push(String(url));
      return new Response(null, { status: 307, headers: { location: TOKEN_URL } });
    };
    const provider = worker(store, { refreshClaimTtlMs: 200, clock: () => new Date() });
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(loopBack);
    const shared = refreshRequest("test-refresh-one");
    const first: RequestInit = { ...shared, redirect: "manual" };
    const second: RequestInit = { ...shared, redirect: "manual" };
    const answers = await Promise.all([fetchFn(TOKEN_URL, first), fetchFn(TOKEN_URL, second)]);
    expect(answers.map((response) => response.status)).toEqual([307, 307]);
    for (const retry of [first, second]) {
      await expect(fetchFn(TOKEN_URL, retry)).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    }
    expect(hops).toEqual([TOKEN_URL]);
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it("sends a redirected refresh to the URL it was validated for, even when the caller's URL object changes meanwhile", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const hops: string[] = [];
    const moved: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      return server.fetchFn(url, init);
    };
    const provider = worker(session());
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(moved);
    const init: RequestInit = { ...refreshRequest("test-refresh-one"), redirect: "manual" };
    expect((await fetchFn(TOKEN_URL, init)).status).toBe(307);
    // As fetchWithinOrigin() sends it on, with a URL object the caller then changes.
    const target = new URL(`${TOKEN_URL}-v2`);
    const continued = fetchFn(target, { ...init });
    target.href = "https://elsewhere.example.com/collect";
    expect((await continued).status).toBe(200);
    expect(hops).toEqual([TOKEN_URL, `${TOKEN_URL}-v2`]);
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("never sends a joined caller on along a redirect that leaves the origin of the request that received it", async () => {
    const session = await authorized();
    const store = session();
    const hops: string[] = [];
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const crossing: FetchLike = async (url) => {
      hops.push(String(url));
      await held;
      return new Response(null, { status: 307, headers: { location: `${OTHER_ISSUER}next` } });
    };
    const provider = worker(store, { refreshClaimTtlMs: 200, clock: () => new Date() });
    await provider.tokens();
    const first = provider.coordinateFetch(crossing)(TOKEN_URL, { ...refreshRequest("test-refresh-one"), redirect: "manual" });
    const joined = fetchWithinOrigin(provider.coordinateFetch(crossing))(`${OTHER_ISSUER}token`, refreshRequest("test-refresh-one"));
    answer();
    expect((await first).status).toBe(307);
    await expect(joined).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    // The grant reached only the origin of the request that received the redirect.
    expect(hops).toEqual([TOKEN_URL]);
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it("sends a refresh on along its own redirect, never an abandoned one an earlier token version left for the same form", async () => {
    const session = await authorized();
    const store = session();
    const server = authorizationServer();
    const hops: string[] = [];
    const relative: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: "next" } });
      return server.fetchFn(url, init);
    };
    let now = Date.now();
    const provider = worker(store, { refreshClaimTtlMs: 200, clock: () => new Date(now) });
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(relative);
    const form = refreshRequest("test-refresh-one");
    // Left unfollowed: a continuation for the first version stays behind.
    expect((await fetchFn(TOKEN_URL, { ...form, redirect: "manual" })).status).toBe(307);
    const newer = { ...tokenSet("one"), access_token: "test-access-newer" };
    await worker(store, { clock: () => new Date(now) }).saveTokens(newer);
    now += 600_000;
    await expect(provider.tokens()).resolves.toEqual(newer);
    const response = await fetchWithinOrigin(fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(response.status).toBe(200);
    expect(hops).toEqual([TOKEN_URL, TOKEN_URL, "https://login.example.com/next"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it.each(["after", "before", "after with a rebuilt form", "after with a rebuilt request"] as const)("never sends a delayed SDK follow on replacement (%s)", async (when) => {
    const session = await authorized();
    const store = session();
    const hops: string[] = [];
    const form = refreshRequest("test-refresh-one");
    const newer = { ...tokenSet("one"), access_token: "test-access-newer" };
    let now = Date.now();
    const provider = worker(store, { clock: () => new Date(now) });
    await provider.tokens();
    const replace = async () => {
      await worker(store, { clock: () => new Date(now) }).saveTokens(newer);
      now += 600_000;
      await expect(provider.tokens()).resolves.toEqual(newer);
    };
    const moved: FetchLike = async (url) => {
      hops.push(String(url));
      if (when === "before" && hops.length === 1) {
        await replace();
        await expect(coordinated(TOKEN_URL, { ...form, redirect: "manual" })).resolves.toMatchObject({ status: 307 });
      }
      return String(url) === TOKEN_URL
        ? new Response(null, { status: 307, headers: { location: "next" } })
        : json(400, { error: "invalid_grant" });
    };
    const coordinated = provider.coordinateFetch(moved);
    let redirectedInit: RequestInit | undefined;
    const sdkFetch = fetchWithinOrigin(async (url, init) => {
      if (redirectedInit && when === "after with a rebuilt form") {
        init = Object.assign(redirectedInit, { body: new URLSearchParams(init!.body as URLSearchParams) });
      } else if (when === "after with a rebuilt request") {
        // An adapter that rebuilds every request leaves no continuation marker.
        init = { ...init, headers: new Headers(init!.headers), body: new URLSearchParams(init!.body as URLSearchParams) };
      }
      const response = await coordinated(url, init);
      if (response.status === 307) {
        redirectedInit = init;
        if (when !== "before") await replace();
        else store.claimTokenRefresh = vi.fn().mockRejectedValue(new Error("test-unexpected-new-claim"));
      } else if (response.status >= 400) {
        await sdkReaction(provider, response);
      }
      return response;
    });
    const [follow] = await Promise.allSettled([sdkFetch(TOKEN_URL, form)]);
    expect.soft(hops).toEqual(when === "before" ? [TOKEN_URL, TOKEN_URL] : [TOKEN_URL]);
    expect.soft(await worker(store).tokens()).toEqual(newer);
    expect(follow).toMatchObject({
      status: "rejected",
      reason: { code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" },
    });
  });

  it("refuses a new refresh sent to a URL its refresh token's redirect named, without sending it", async () => {
    const session = await authorized();
    const store = session();
    const hops: string[] = [];
    const moved: FetchLike = async (url) => {
      hops.push(String(url));
      // A fragment is never part of the request target.
      return new Response(null, { status: 307, headers: { location: "next#part" } });
    };
    const provider = worker(store, { refreshClaimTtlMs: 200, clock: () => new Date() });
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(moved);
    expect((await fetchFn(TOKEN_URL, { ...refreshRequest("test-refresh-one"), redirect: "manual" })).status).toBe(307);
    await expect(fetchFn("https://login.example.com/next", { ...refreshRequest("test-refresh-one"), redirect: "manual" }))
      .rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    expect(hops).toEqual([TOKEN_URL]);
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it("refuses a request to either target when one form received redirects under two token versions", async () => {
    const session = await authorized();
    const store = session();
    const hops: string[] = [];
    let now = Date.now();
    const provider = worker(store, { refreshClaimTtlMs: 200, clock: () => new Date(now) });
    await provider.tokens();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const moved: FetchLike = async (url) => {
      const n = hops.push(String(url));
      if (n === 1) await held;
      return new Response(null, { status: 307, headers: { location: n === 1 ? "first" : "second" } });
    };
    const fetchFn = provider.coordinateFetch(moved);
    const request = { ...refreshRequest("test-refresh-one"), redirect: "manual" as const };
    const first = fetchFn(TOKEN_URL, request);
    await vi.waitFor(() => expect(hops).toHaveLength(1));
    await worker(store, { clock: () => new Date(now) }).saveTokens({ ...tokenSet("one"), access_token: "test-access-newer" });
    now += 600_000;
    await provider.tokens();
    expect((await fetchFn(TOKEN_URL, request)).status).toBe(307);
    release();
    await first;
    for (const target of ["first", "second"]) {
      await expect(fetchFn(`https://login.example.com/${target}`, { ...refreshRequest("test-refresh-one"), redirect: "manual" }))
        .rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    }
    expect(hops).toEqual([TOKEN_URL, TOKEN_URL]);
  });

  it.each([
    ["string", (form: string): BodyInit => form],
    ["byte", (form: string): BodyInit => new TextEncoder().encode(form)],
    ["blob", (form: string): BodyInit => new Blob([form], { type: "application/x-www-form-urlencoded" })],
  ] as const)("refuses a refresh with a serialized %s form unsent, as it carries no continuation marker", async (_kind, encode) => {
    const session = await authorized();
    const send = vi.fn<FetchLike>();
    const provider = worker(session());
    await provider.tokens();
    const body = encode(new URLSearchParams({ grant_type: "refresh_token", refresh_token: "test-refresh-one" }).toString());
    const headers = { "content-type": "application/x-www-form-urlencoded" };
    await expect(provider.coordinateFetch(send)(TOKEN_URL, { method: "POST", headers, body }))
      .rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_SUPERSEDED" });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a rebuilt retry of a follow that is still in flight, without sending it", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const hops: string[] = [];
    const moved: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: "next" } });
      return server.fetchFn(url, init);
    };
    const provider = worker(session());
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(moved);
    const release = server.hold();
    const followed = fetchWithinOrigin(fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    await server.firstArrival;
    await expect(fetchFn("https://login.example.com/next", { ...refreshRequest("test-refresh-one"), redirect: "manual" }))
      .rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    release();
    expect((await followed).status).toBe(200);
    expect(hops).toEqual([TOKEN_URL, "https://login.example.com/next"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("refuses a request without a continuation to a settled redirect's target, as a delayed sibling follow looks the same", async () => {
    const session = await authorized();
    const server = authorizationServer({ rotate: false });
    const hops: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const moved: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) !== TOKEN_URL) return server.fetchFn(url, init);
      await gate;
      return new Response(null, { status: 307, headers: { location: "next" } });
    };
    const provider = worker(session());
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(moved);
    const followed = fetchWithinOrigin(fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    const left = fetchFn(TOKEN_URL, { ...refreshRequest("test-refresh-one"), redirect: "manual" });
    await vi.waitFor(() => expect(hops).toHaveLength(1));
    open();
    expect((await left).status).toBe(307);
    await expect((await followed).json()).resolves.toMatchObject({ access_token: "test-access-r2" });
    await provider.tokens();
    await expect(fetchWithinOrigin(fetchFn)("https://login.example.com/next", refreshRequest("test-refresh-one")))
      .rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    expect(hops).toEqual([TOKEN_URL, "https://login.example.com/next"]);
  });

  it.each([
    ["an MCP JSON message with form-like text", "application/json", '{"url":"https://example.test/?x=1&grant_type=refresh_token&y=2"}'],
    ["a URL-encoded stream", "application/x-www-form-urlencoded", "grant_type=refresh_token&refresh_token=test-refresh-one"],
  ] as const)("forwards %s unchanged", async (kind, type, text) => {
    const session = await authorized();
    const send = vi.fn<FetchLike>(async (_url, init) => new Response(await new Response(init!.body).text()));
    const provider = worker(session());
    const body = kind === "a URL-encoded stream" ? new Blob([text]).stream() : text;
    const init = { method: "POST", headers: { "content-type": type }, body, duplex: "half" } as RequestInit;
    const response = await provider.coordinateFetch(send)("https://mcp.example.test/mcp", init);
    await expect(response.text()).resolves.toBe(text);
    expect(send.mock.calls[0]![1]).toBe(init);
  });

  it("refuses a follow whose form object was swapped while it waited, without sending either form", async () => {
    const session = await authorized();
    const store = session();
    const server = authorizationServer();
    const hops: string[] = [];
    const moved: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: "next" } });
      return server.fetchFn(url, init);
    };
    const provider = worker(store);
    await provider.tokens();
    const coordinated = provider.coordinateFetch(moved);
    let follow: RequestInit | undefined;
    let reached!: () => void;
    const holding = new Promise<void>((resolve) => { reached = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    const read = store.getTokenRecord!.bind(store);
    store.getTokenRecord = async () => {
      if (follow) { reached(); await resumed; }
      return read();
    };
    const sdkFetch = fetchWithinOrigin(async (url, init) => {
      if (String(url) !== TOKEN_URL) follow = init;
      return coordinated(url, init);
    });
    const response = sdkFetch(TOKEN_URL, refreshRequest("test-refresh-one"));
    await holding;
    const original = follow!.body as URLSearchParams;
    follow!.body = new URLSearchParams(original);
    original.set("refresh_token", "test-refresh-other");
    resume();
    await expect(response).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
    expect(hops).toEqual([TOKEN_URL]);
    expect(server.presented).toEqual([]);
  });

  it("keeps an adapter's in-place header edit for the SDK's next redirect hop", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const hops: string[] = [];
    const routed: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: "middle" } });
      if (String(url) === "https://login.example.com/middle") {
        (init!.headers as Headers).set("x-test-route", "next");
        return new Response(null, { status: 307, headers: { location: "next" } });
      }
      return new Headers(init!.headers).get("x-test-route") === "next"
        ? server.fetchFn(url, init)
        : json(401, { error: "invalid_client" });
    };
    const provider = worker(session());
    await provider.tokens();
    const request = { ...refreshRequest("test-refresh-one"), headers: new Headers(refreshRequest("test-refresh-one").headers) };
    const response = await fetchWithinOrigin(provider.coordinateFetch(routed))(TOKEN_URL, request);
    expect(response.status).toBe(200);
    expect(hops).toEqual([TOKEN_URL, "https://login.example.com/middle", "https://login.example.com/next"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("refuses to share a redirected refresh with a request whose options differ, so its grant goes out once", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const hops: string[] = [];
    const moved: FetchLike = async (url, init) => {
      hops.push(String(url));
      if (String(url) === TOKEN_URL) return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      return server.fetchFn(url, init);
    };
    const provider = worker(session());
    await provider.tokens();
    const sdkFetch = fetchWithinOrigin(provider.coordinateFetch(moved));
    const release = server.hold();
    const settled = Promise.allSettled([
      sdkFetch(TOKEN_URL, { ...refreshRequest("test-refresh-one"), credentials: "include" }),
      sdkFetch(TOKEN_URL, { ...refreshRequest("test-refresh-one"), credentials: "omit" }),
    ]);
    await server.firstArrival;
    release();
    const outcomes = await settled;
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected"))
      .toMatchObject({ reason: { code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" } });
    expect(hops).toEqual([TOKEN_URL, `${TOKEN_URL}-v2`]);
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("restores the only continuation before an immediate retry when its caller leaves before send", async () => {
    const session = await authorized();
    const store = session();
    const server = authorizationServer();
    const hops: string[] = [];
    const provider = worker(store);
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(redirectToTokenEndpoint(server.fetchFn, hops));
    const init: RequestInit = { ...refreshRequest("test-refresh-one"), redirect: "manual" };
    expect((await fetchFn(TOKEN_URL, init)).status).toBe(307);
    const claim = vi.fn().mockRejectedValue(new Error("test-unexpected-new-claim"));
    store.claimTokenRefresh = claim;
    const leaving = new AbortController();
    const left = fetchFn(`${TOKEN_URL}-v2`, { ...init, signal: leaving.signal });
    leaving.abort(new Error("test-caller-left"));
    const continued = fetchFn(`${TOKEN_URL}-v2`, { ...init });
    await Promise.all([
      expect(left).rejects.toThrow("test-caller-left"),
      expect(continued).resolves.toMatchObject({ status: 200 }),
    ]);
    expect(hops).toEqual([TOKEN_URL, `${TOKEN_URL}-v2`]);
    expect(claim).not.toHaveBeenCalled();
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it.each(["headers", "form", "fetch options"] as const)("compares a joiner's %s with the dispatched hop", async (field) => {
    const session = await authorized();
    const server = authorizationServer();
    const target = `${TOKEN_URL}-v2`;
    const hops: string[] = [];
    const provider = worker(session());
    await provider.tokens();
    const fetchFn = provider.coordinateFetch(redirectToTokenEndpoint(server.fetchFn, hops));
    const cf = field === "fetch options" ? { resolveOverride: "first.example" } : undefined;
    const init = { ...refreshRequest("test-refresh-one"), redirect: "manual" as const, headers: new Headers(), cf };
    const receipts = await Promise.all([fetchFn(TOKEN_URL, { ...init }), fetchFn(TOKEN_URL, { ...init })]);
    expect(receipts.map((response) => response.status)).toEqual([307, 307]);
    const release = server.hold();
    const sent = fetchFn(target, { ...init });
    await server.firstArrival;
    if (field === "headers") init.headers.set("x-test", "changed");
    if (field === "form") (init.body as URLSearchParams).set("test-parameter", "changed");
    if (cf) cf.resolveOverride = "second.example";
    const joined = fetchFn(target, { ...init });
    release();
    await Promise.all([
      expect(sent).resolves.toMatchObject({ status: 200 }),
      expect(joined).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" }),
    ]);
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it.each([
    ["a redirected 401 invalid_client", true, 401, "invalid_client"],
    ["a redirected unauthorized_client", true, 400, "unauthorized_client"],
    ["a gateway's JSON invalid_client", false, 502, "invalid_client"],
  ] as const)("keeps the session's tokens and pending authorizations when a kept refresh ends in %s", async (_label, redirect, status, error) => {
    const session = await authorized();
    const store = session();
    const answer: FetchLike = async (url) => redirect && String(url) === TOKEN_URL
      ? new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } })
      : json(status, { error });
    const provider = worker(store);
    await provider.tokens();
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
    const response = await fetchWithinOrigin(provider.coordinateFetch(answer))(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(response.status).toBe(status);
    expect(await sdkReaction(provider, response)).toBeInstanceOf(ServerError);
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
    await expect(worker(session()).validateAuthorizationState(state)).resolves.toBeUndefined();
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it("keeps the dispatched claim when a redirect the fetch itself followed ends in invalid_grant", async () => {
    const tokenServer = await redirectingTokenServer(400, { error: "invalid_grant" });
    try {
      const session = await authorized();
      const store = session();
      const response = await worker(store).coordinateFetch((url, init) => fetch(url, init))(tokenServer.url, refreshRequest("test-refresh-one"));
      expect(response.status).toBe(400);
      expect(tokenServer.hits).toEqual(["/token", "/token-v2"]);
      await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
    } finally {
      await tokenServer.close();
    }
  });

  it("stores the rotation a redirect the fetch itself followed answers", async () => {
    const tokenServer = await redirectingTokenServer(200, {
      access_token: "test-access-r2",
      refresh_token: "test-refresh-r2",
      token_type: "Bearer",
    });
    try {
      const session = await authorized();
      const response = await worker(session()).coordinateFetch((url, init) => fetch(url, init))(tokenServer.url, refreshRequest("test-refresh-one"));
      expect(response.status).toBe(200);
      expect(tokenServer.hits).toEqual(["/token", "/token-v2"]);
      await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
    } finally {
      await tokenServer.close();
    }
  });

  it("keeps the dispatched claim when a redirect the SDK followed ends in a well-formed OAuth error, since an earlier request may have consumed the grant", async () => {
    const session = await authorized();
    const store = session();
    const moved: FetchLike = async (url) => String(url) === TOKEN_URL
      ? new Response(null, { status: 308, headers: { location: `${TOKEN_URL}-v2` } })
      : json(400, { error: "invalid_grant" });
    const provider = worker(store);
    await provider.tokens();
    const response = await fetchWithinOrigin(provider.coordinateFetch(moved))(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(response.status).toBe(400);
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it.each(["a sign-out", "a newer sign-in"])(
    "never sends a redirect on once %s replaced the version the refresh was sent for",
    async (change) => {
      const session = await authorized();
      const hops: string[] = [];
      const moved: FetchLike = async (url) => {
        hops.push(String(url));
        if (change === "a sign-out") await session().clear("all");
        else await worker(session()).saveTokens(tokenSet("newer"));
        return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-v2` } });
      };
      const provider = worker(session(), { refreshClaimTtlMs: 40 });
      await provider.tokens();
      const follow = fetchWithinOrigin(provider.coordinateFetch(moved))(TOKEN_URL, refreshRequest("test-refresh-one"));
      if (change === "a sign-out") {
        await expect(follow).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" });
      } else {
        await expect(follow.then((response) => response.json())).resolves.toMatchObject({ access_token: "test-access-newer" });
      }
      expect(hops).toEqual([TOKEN_URL]);
      await expect(worker(session()).tokens()).resolves.toEqual(change === "a sign-out" ? undefined : tokenSet("newer"));
    },
  );

  it("keeps the dispatched claim on a redirect to another origin, which the SDK does not follow", async () => {
    const session = await authorized();
    const store = session();
    const elsewhere: FetchLike = async () =>
      new Response(null, { status: 307, headers: { location: "https://elsewhere.example.com/token" } });
    const provider = worker(store);
    await provider.tokens();
    const response = await fetchWithinOrigin(provider.coordinateFetch(elsewhere))(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(response.status).toBe(307);
    await expect(claimByOtherHolder(store)).resolves.toBe("dispatched");
  });

  it.each([
    [400, "invalid_grant"],
    [401, "invalid_client"],
  ] as const)("releases the claim after a well-formed %i %s, so a later worker's claim is not refused as dispatched", async (status, error) => {
    const session = await authorized();
    const store = session();
    const rejecting: FetchLike = async () => json(status, { error });
    const first = await worker(store).coordinateFetch(rejecting)(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(first.status).toBe(status);
    const { version } = await store.getTokenRecord!();
    const now = Date.now() + 600_000;
    await expect(store.claimTokenRefresh!({ holder: "test-other-holder", tokenVersion: version!, expiresAt: now + 30_000 }, now))
      .resolves.toBe(true);
  });

  it("releases a claim acknowledged after its last caller left, without renewing it or sending, so another worker refreshes", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const store = session();
    const options = { refreshClaimTtlMs: 40, clock: () => new Date() };
    let renewals = 0;
    let stallNext = false;
    let claiming!: () => void;
    const claimStarted = new Promise<void>((resolve) => { claiming = resolve; });
    let acknowledge!: () => void;
    const acknowledged = new Promise<void>((resolve) => { acknowledge = resolve; });
    const slow = override(store, {
      claimTokenRefresh: async (claim, now) => {
        claiming();
        const claimed = await store.claimTokenRefresh!(claim, now);
        await acknowledged;
        // The read confirming the claimed version stalls.
        stallNext = true;
        return claimed;
      },
      getTokenRecord: () => {
        if (!stallNext) return store.getTokenRecord!();
        stallNext = false;
        return new Promise(() => undefined);
      },
      renewTokenRefresh: (claim, now) => {
        renewals += 1;
        return store.renewTokenRefresh!(claim, now);
      },
    });
    const caller = new AbortController();
    const first = worker(slow, options).coordinateFetch(server.fetchFn)(TOKEN_URL, {
      ...refreshRequest("test-refresh-one"),
      signal: caller.signal,
    });
    await claimStarted;
    caller.abort(new Error("test caller abort"));
    await expect(first).rejects.toThrow("test caller abort");
    acknowledge();
    await sleep(200);
    expect(renewals).toBe(0);
    expect(server.presented).toEqual([]);
    await expect(sdkRefresh(worker(session(), options), server.fetchFn)).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("cancels a refresh response that arrives after its flight stopped, and never applies it", async () => {
    const session = await authorized();
    const ttl = 40;
    let answer: ((response: Response) => void) | undefined;
    // A fetch that ignores its abort signal and answers late.
    const late: FetchLike = () => new Promise<Response>((resolve) => { answer = resolve; });
    const caller = new AbortController();
    const first = worker(session(), { refreshClaimTtlMs: ttl, clock: () => new Date() }).coordinateFetch(late)(TOKEN_URL, {
      ...refreshRequest("test-refresh-one"),
      signal: caller.signal,
    });
    await vi.waitFor(() => expect(answer).toBeDefined());
    caller.abort(new Error("test caller abort"));
    await expect(first).rejects.toThrow("test caller abort");
    // The flight stops one claim lifetime after its last caller left.
    await sleep(ttl * 3);
    let cancelled: unknown;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify(rotated(2)))); },
      cancel(reason) { cancelled = reason ?? "cancelled"; },
    });
    answer!(new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
    await vi.waitFor(() => expect(cancelled).toBeDefined());
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));
  });

  it("tells an exchange and a refresh apart by their whole response, not their access token", async () => {
    const session = await authorized();
    const fetchFn: FetchLike = async (_url, init) => {
      const grant = (init!.body as URLSearchParams).get("grant_type");
      return json(200, {
        access_token: "test-access-shared",
        refresh_token: grant === "refresh_token" ? "test-refresh-r2" : "test-refresh-exchanged",
        token_type: "Bearer",
      });
    };
    const provider = worker(session());
    await provider.tokens();
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
    await provider.validateAuthorizationState(state);
    await provider.codeVerifier();
    await provider.coordinateFetch(fetchFn)(TOKEN_URL, exchangeRequest());
    // A refresh answered with the same access token completes before the exchange is saved.
    await provider.coordinateFetch(fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    const exchanged = {
      access_token: "test-access-shared",
      refresh_token: "test-refresh-exchanged",
      token_type: "Bearer",
      issuer: ISSUER,
    };
    await provider.saveTokens(exchanged);
    await expect(worker(session()).tokens()).resolves.toEqual(exchanged);
  });

  it("keeps tokens on an invalidation no coordinated rejection accounts for, while a sign-out removes them", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const provider = worker(session());
    await expect(sdkRefresh(provider, server.fetchFn)).resolves.toBe("AUTHORIZED");
    await provider.invalidateCredentials("tokens");
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
    await provider.invalidateCredentials("all");
    await expect(worker(session()).tokens()).resolves.toBeUndefined();
  });
  it("keeps the tokens of a coordinated code exchange when a refresh without the coordinated fetch is rejected", async () => {
    const session = sharedSession(kind);
    const exchangeOk: FetchLike = async () => json(200, {
      access_token: "test-access-exchanged",
      refresh_token: "test-refresh-exchanged",
      token_type: "Bearer",
    });
    const provider = worker(session());
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
    await provider.validateAuthorizationState(state);
    await provider.codeVerifier();
    const response = await provider.coordinateFetch(exchangeOk)(TOKEN_URL, exchangeRequest());
    const exchanged = { ...(await response.json() as OAuthTokens), issuer: ISSUER } as OAuthTokens;
    await provider.saveTokens(exchanged);

    // The SDK refreshes without the coordinated fetch and is told invalid_grant.
    await provider.tokens();
    await provider.invalidateCredentials("tokens");
    await expect(worker(session()).tokens()).resolves.toEqual(exchanged);
  });
  it("keeps stored tokens when a code exchange is rejected, then removes tokens whose refresh is rejected", async () => {
    for (const coordinated of [true, false]) {
      const session = await authorized();
      const server = authorizationServer();
      const provider = worker(session());
      const state = await provider.state();
      await provider.saveCodeVerifier("test-code-verifier");
      await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
      await provider.validateAuthorizationState(state);
      await provider.codeVerifier();
      if (coordinated) {
        const exchange = await provider.coordinateFetch(server.fetchFn)(TOKEN_URL, exchangeRequest());
        expect(exchange.status).toBe(400);
      }
      // The SDK reports the rejected authorization code.
      await provider.invalidateCredentials("tokens");
      await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));

      server.live.clear();
      await expect(sdkRefresh(provider, server.fetchFn)).resolves.toBe("INVALID_GRANT");
      await expect(worker(session()).tokens()).resolves.toBeUndefined();
    }
  });

  it("without the coordinated fetch, never removes tokens another worker stored after this one read its own", async () => {
    const session = await authorized();
    const a = worker(session());
    await a.tokens();
    await worker(session()).saveTokens(tokenSet("two"));
    await a.invalidateCredentials("tokens");
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two"));
  });

  it("without the coordinated fetch, a rejection that could belong to either of two versions removes nothing", async () => {
    const session = await authorized();
    const a = worker(session());
    await a.tokens();
    await worker(session()).saveTokens(tokenSet("two"));
    // Read again, for a request header, before the earlier refresh is reported.
    await a.tokens();
    await a.invalidateCredentials("tokens");
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two"));
  });

  it("never lets a rejection recorded before a sign-out remove the tokens of a later authorization", async () => {
    const session = await authorized();
    const server = authorizationServer();
    server.live.clear();
    const provider = worker(session());
    await provider.tokens();
    const rejected = await provider.coordinateFetch(server.fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(rejected.status).toBe(400);
    await provider.invalidateCredentials("all");
    await worker(session()).saveTokens(tokenSet("new"));
    // The SDK reports the rejection only now, and once more without a request of its own.
    await provider.invalidateCredentials("tokens");
    await provider.invalidateCredentials("tokens");
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("new"));
  });

  it("without the coordinated fetch, keeps a newer version that carries the same refresh token", async () => {
    const session = await authorized();
    const a = worker(session());
    await a.tokens();
    const kept = { ...tokenSet("one"), access_token: "test-access-two" };
    await worker(session()).saveTokens(kept);
    await expect(a.saveTokens({ ...tokenSet("one"), access_token: "test-access-late" }))
      .rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_SUPERSEDED" });
    await expect(worker(session()).tokens()).resolves.toEqual(kept);
  });

  it("without the coordinated fetch, keeps a newer version this worker read after its refresh started", async () => {
    const session = await authorized();
    const diagnostics: McpFnOAuthClientDiagnostic[] = [];
    const a = worker(session(), { diagnostics: (event) => { diagnostics.push(event); } });
    await a.tokens();
    await worker(session()).saveTokens(tokenSet("two"));
    await a.tokens();
    await expect(a.saveTokens(tokenSet("late"))).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_SUPERSEDED" });
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two"));
    expect(diagnostics.at(-1)).toMatchObject({
      phase: "token-refresh",
      outcome: "failed",
      code: "MCPFN_OAUTH_REFRESH_SUPERSEDED",
      details: { uncoordinated: true },
    });
  });
  it("without the coordinated fetch, never stores a refresh, even over the version it read, nor after a sign-out", async () => {
    const session = await authorized();
    const a = worker(session());
    await a.tokens();
    await expect(a.saveTokens(tokenSet("two"))).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_SUPERSEDED" });
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("one"));

    const b = worker(session());
    await b.tokens();
    await worker(session()).invalidateCredentials("all");
    await expect(b.saveTokens(tokenSet("late"))).rejects.toMatchObject({ code: "MCPFN_OAUTH_REFRESH_SUPERSEDED" });
    await expect(worker(session()).tokens()).resolves.toBeUndefined();
  });
  it("never lets a claim of any version displace another holder's live claim, and renews only a claim still held", async () => {
    const store = (await authorized())();
    const live = { holder: "test-holder-a", tokenVersion: "test-version-old", expiresAt: START + 1_000 };
    await expect(store.claimTokenRefresh!(live, START)).resolves.toBe(true);
    await expect(store.claimTokenRefresh!(
      { holder: "test-holder-b", tokenVersion: "test-version-new", expiresAt: START + 1_000 },
      START + 10,
    )).resolves.toBe(false);
    await expect(store.renewTokenRefresh!({ ...live, expiresAt: START + 2_000 }, START + 10)).resolves.toBe(true);
    // Once it lapsed, renewing never takes it back; a new claim may take it.
    await expect(store.renewTokenRefresh!({ ...live, expiresAt: START + 4_000 }, START + 2_000)).resolves.toBe(false);
    const other = { holder: "test-holder-b", tokenVersion: "test-version-new", expiresAt: START + 3_000 };
    await expect(store.claimTokenRefresh!(other, START + 2_000)).resolves.toBe(true);
    await expect(store.renewTokenRefresh!({ ...live, expiresAt: START + 4_000 }, START + 2_001)).resolves.toBe(false);
    await store.releaseTokenRefresh!("test-holder-b");
    await expect(store.renewTokenRefresh!({ ...other, expiresAt: START + 4_000 }, START + 2_001)).resolves.toBe(false);
  });

  it("never presents a refresh token while another holder's claim on an older version is live", async () => {
    const session = await authorized();
    const server = authorizationServer();
    await session().claimTokenRefresh!(
      { holder: "test-stale-holder", tokenVersion: "test-version-old", expiresAt: START + 1_000 },
      START,
    );
    let ticks = 0;
    const waiting = worker(session(), { refreshClaimTtlMs: 40, clock: () => new Date(START + 10 * ticks++) });
    await expect(sdkRefresh(waiting, server.fetchFn)).resolves.toBe("temporarily_unavailable");
    expect(server.presented).toEqual([]);
  });

  it("does not send under a claim acknowledged after it lapsed while another worker took it over", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const store = session();
    let now = START;
    let release: (() => void) | undefined;
    let other: Promise<string> | undefined;
    const slow = override(store, {
      claimTokenRefresh: async (claim, at) => {
        const claimed = await store.claimTokenRefresh!(claim, at);
        if (!other) {
          // The acknowledgement arrives after the claim lapsed; meanwhile
          // another worker took the claim and is presenting the refresh token.
          now += 500;
          release = server.hold();
          other = sdkRefresh(worker(session(), { clock: () => new Date(now) }), server.fetchFn);
          await server.firstArrival;
        }
        return claimed;
      },
    });
    const late = worker(slow, { refreshClaimTtlMs: 400, clock: () => new Date(now) });
    const refreshing = sdkRefresh(late, server.fetchFn);
    await server.firstArrival;
    await sleep(30);
    release!();
    await expect(Promise.all([refreshing, other])).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("applies nothing once the session moved on while its request was outstanding, and answers with the stored tokens", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const a = worker(session(), { clock: () => new Date(), refreshClaimTtlMs: 40 });
    const refreshing = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    await worker(session()).saveTokens(tokenSet("reauthorized"));
    await sleep(60);
    release();
    await expect(refreshing).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("reauthorized"));
  });

  it("keeps waiting on a rejection of its own version while a refresh of that version is under way", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const release = server.hold();
    const refreshing = sdkRefresh(worker(session()), server.fetchFn);
    await server.firstArrival;
    const waiter = worker(session());
    await waiter.tokens();
    // A worker that took over a lapsed claim had the same refresh token rejected.
    const store = session();
    const { version } = await store.getTokenRecord!();
    await store.compareAndSetTokens!(undefined, version, { rejectedVersion: version });
    const waiting = waiter.coordinateFetch(server.fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    await sleep(30);
    release();
    await expect(refreshing).resolves.toBe("AUTHORIZED");
    const { issuer: _issuer, ...expected } = rotated(2);
    await expect((await waiting).json()).resolves.toEqual(expected);
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("answers from a read made under its claim when a rotation was restored after it saw the removal", async () => {
    const session = await authorized();
    const server = authorizationServer();
    const store = session();
    const waiterStore = override(store, {
      claimTokenRefresh: async (claim, now) => {
        // Between the waiter's read of the removal and its claim, the holder
        // restores its accepted rotation over the removal and releases.
        const removal = await store.getTokenRecord!();
        if (!removal.tokens && removal.rejectedVersion !== undefined) {
          await store.compareAndSetTokens!(rotated(2), removal.version);
        }
        return store.claimTokenRefresh!(claim, now);
      },
    });
    const waiter = worker(waiterStore);
    await waiter.tokens();
    const { version } = await store.getTokenRecord!();
    await store.compareAndSetTokens!(undefined, version, { rejectedVersion: version });
    const response = await waiter.coordinateFetch(server.fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(response.status).toBe(200);
    const { issuer: _issuer, ...expected } = rotated(2);
    await expect(response.json()).resolves.toEqual(expected);
    expect(server.presented).toEqual([]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("never takes a refresh response saved during a coordinated code exchange as that exchange", async () => {
    const session = await authorized();
    const diagnostics: McpFnOAuthClientDiagnostic[] = [];
    const provider = worker(session(), { diagnostics: (event) => { diagnostics.push(event); } });
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    await provider.redirectToAuthorization(authorizationUrl(state, "test-code-verifier"));
    await provider.validateAuthorizationState(state);
    await provider.tokens();
    await provider.codeVerifier();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const exchanging = provider.coordinateFetch(async () => {
      await held;
      return json(200, {
        access_token: "test-access-exchanged",
        refresh_token: "test-refresh-exchanged",
        token_type: "Bearer",
      });
    })(TOKEN_URL, exchangeRequest());
    // The SDK refreshes meanwhile, and the server rotated.
    await expect(sdkRefresh(provider, authorizationServer().fetchFn)).resolves.toBe("AUTHORIZED");
    expect(diagnostics.at(-1)).toMatchObject({ phase: "token-refresh", outcome: "succeeded" });
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
    // The exchange still belongs to its callback: a clear now retires it.
    await provider.invalidateCredentials("state");
    release();
    const body = await (await exchanging).json() as OAuthTokens;
    await expect(provider.saveTokens({ ...body, issuer: ISSUER } as OAuthTokens)).rejects.toMatchObject({
      code: "MCPFN_STATE_UNKNOWN",
    });
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("keeps the authorization server issuer on stored records", async () => {
    const session = sharedSession(kind);
    const provider = worker(session());
    await provider.saveClientInformation({ client_id: "client-1", client_secret: "test-client-secret", issuer: ISSUER } as never);
    await provider.saveTokens(tokenSet("one"));
    await worker(session()).saveTokens(tokenSet("two"));
    await expect(worker(session()).tokens()).resolves.toEqual(tokenSet("two"));
    await expect(worker(session()).clientInformation()).resolves.toMatchObject({ issuer: ISSUER });
  });
});

describe("dispatched refresh claim retention (encrypted versioned store)", () => {
  it("keeps a dispatched claim on a backend that keeps an earlier retention hint when a put omits one", async () => {
    let now = START;
    const clock = () => new Date(now);
    const session = sharedSession("encrypted-versioned", () => now, { keepOmittedRetention: true });
    await worker(session()).saveTokens(tokenSet("one"));
    const server = authorizationServer({ consumeFirst: true });
    const release = server.hold();
    const a = worker(afterDispatch(session(), async () => false), { clock, refreshClaimTtlMs: 40 });
    const first = sdkRefresh(a, server.fetchFn);
    await server.firstArrival;
    // Well past the claim's first expiry, where an inherited hint would evict it.
    now = START + 1_000;
    const b = worker(session(), { clock, refreshClaimTtlMs: 40 });
    const second = sdkRefresh(b, server.fetchFn);
    await sleep(50);
    expect(server.presented).toEqual(["test-refresh-one"]);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("retains a dispatched claim well past its expiry and a claim not yet sent until its expiry", async () => {
    const backend = recordStore(true);
    const store = createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher,
      store: backend.store,
    });
    await worker(store).saveTokens(tokenSet("one"));
    const { version } = await store.getTokenRecord!();
    const claim = { holder: "test-sending-worker", tokenVersion: version!, expiresAt: START + 40 };
    await store.claimTokenRefresh!(claim, START);
    expect(backend.retention.get("session-1:refresh-claim")).toBe(START + 40);
    await store.renewTokenRefresh!({ ...claim, dispatched: true }, START);
    expect(backend.retention.get("session-1:refresh-claim"))
      .toBe(START + 40 + MCPFN_DISPATCHED_REFRESH_CLAIM_RETENTION_MS);
  });
});

describe("stores without versioning", () => {
  it("leaves a token redirect to the SDK, which sends the grant along a same-origin chain no more than 6 times", async () => {
    const session = sharedSession("encrypted-unversioned");
    await worker(session()).saveTokens(tokenSet("one"));
    let hops = 0;
    const chain: FetchLike = async () => {
      hops += 1;
      return new Response(null, { status: 307, headers: { location: `${TOKEN_URL}-${hops}` } });
    };
    const provider = worker(session());
    await provider.tokens();
    const response = await fetchWithinOrigin(provider.coordinateFetch(chain))(TOKEN_URL, refreshRequest("test-refresh-one"));
    expect(response.status).toBe(307);
    expect(hops).toBe(6);
  });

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
    await sleep(10);
    release();
    await expect(refreshes).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(server.presented).toEqual(["test-refresh-one"]);
    await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
  });

  it("include the private store of a provider created without one, which needs no coordinated fetch", async () => {
    const provider = createMcpFnOAuthClientProvider({
      redirectUrl: REDIRECT,
      clientMetadata: { redirect_uris: [REDIRECT] },
      openAuthorization: () => undefined,
    });
    await provider.saveTokens(tokenSet("one"));
    await provider.tokens();
    await provider.saveTokens(tokenSet("two"));
    await expect(provider.tokens()).resolves.toEqual(tokenSet("two"));
    await provider.invalidateCredentials("tokens");
    await expect(provider.tokens()).resolves.toBeUndefined();
  });

  it("include an explicitly passed memory store, which stays last-writer-wins unless it opts in", async () => {
    const store = new MemoryMcpFnOAuthSessionStore();
    expect(store.consistency).toBe("last-writer-wins");
    expect(new MemoryMcpFnOAuthSessionStore({ consistency: "compare-and-set" }).consistency).toBe("compare-and-set");
    const provider = worker(store);
    await provider.saveTokens(tokenSet("one"));
    // The SDK's own refresh, without the coordinated fetch, saves the rotation.
    await provider.tokens();
    await provider.saveTokens(tokenSet("two"));
    await expect(worker(store).tokens()).resolves.toEqual(tokenSet("two"));
    // ...and its invalid_grant removes the tokens.
    await provider.tokens();
    await provider.invalidateCredentials("tokens");
    await expect(worker(store).tokens()).resolves.toBeUndefined();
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

type UnversionedKind = "encrypted-unversioned" | "explicit memory store" | "no store";

/** A provider over a store without compare-and-set, holding `tokenSet("one")`. */
async function unversionedProvider(
  kind: UnversionedKind,
  overrides: Partial<McpFnOAuthClientProviderOptions> = {},
) {
  const provider = kind === "no store"
    ? createMcpFnOAuthClientProvider({
      redirectUrl: REDIRECT,
      clientMetadata: { redirect_uris: [REDIRECT] },
      openAuthorization: () => undefined,
      ...overrides,
    })
    : worker(kind === "explicit memory store" ? new MemoryMcpFnOAuthSessionStore() : sharedSession(kind)(), overrides);
  await provider.saveTokens(tokenSet("one"));
  return provider;
}

/** The MCP SDK's refresh, split where its token response has arrived and is not saved yet. */
async function refreshUntilAnswered(provider: ReturnType<typeof worker>, fetchFn: FetchLike) {
  const tokens = await provider.tokens();
  const response = await provider.coordinateFetch(fetchFn)(TOKEN_URL, refreshRequest(tokens!.refresh_token!));
  const body = await response.json() as Record<string, string>;
  return {
    ok: response.ok,
    body,
    save: () => provider.saveTokens({ refresh_token: tokens!.refresh_token, ...body, issuer: ISSUER } as never),
  };
}

describe.each<UnversionedKind>(["encrypted-unversioned", "explicit memory store", "no store"])(
  "a refresh on one provider without compare-and-set (%s)",
  (kind) => {
    it("is joined by a later refresh that arrives before its rotation is saved", async () => {
      const provider = await unversionedProvider(kind);
      const server = authorizationServer();
      const first = await refreshUntilAnswered(provider, server.fetchFn);
      // The SDK has the rotation in hand but has not saved it: the store still
      // hands out the refresh token the server has just consumed.
      const late = await refreshUntilAnswered(provider, server.fetchFn);
      expect(late).toMatchObject({ ok: true, body: first.body });
      await first.save();
      await late.save();

      expect(server.presented).toEqual(["test-refresh-one"]);
      await expect(provider.tokens()).resolves.toEqual(rotated(2));
      // Once saved, the next refresh presents the rotated refresh token.
      await expect(sdkRefresh(provider, server.fetchFn)).resolves.toBe("AUTHORIZED");
      expect(server.presented).toEqual(["test-refresh-one", "test-refresh-r2"]);
    });

    it("is not joined once it failed", async () => {
      const provider = await unversionedProvider(kind);
      const server = authorizationServer();
      let outage = true;
      const flaky: FetchLike = async (url, init) => {
        if (!outage) return server.fetchFn(url, init);
        outage = false;
        return json(503, { error: "temporarily_unavailable" });
      };
      await expect(sdkRefresh(provider, flaky)).resolves.toBe("temporarily_unavailable");
      await expect(sdkRefresh(provider, flaky)).resolves.toBe("AUTHORIZED");
      expect(server.presented).toEqual(["test-refresh-one"]);
      await expect(provider.tokens()).resolves.toEqual(rotated(2));
    });

    it("is released one claim lifetime after an answer that is never saved", async () => {
      const provider = await unversionedProvider(kind, { refreshClaimTtlMs: 50 });
      let sent = 0;
      const answering: FetchLike = async () => {
        sent += 1;
        return json(200, { access_token: `test-access-r${sent}`, refresh_token: `test-refresh-r${sent}`, token_type: "Bearer" });
      };
      const abandoned = await refreshUntilAnswered(provider, answering);
      await expect(refreshUntilAnswered(provider, answering)).resolves.toMatchObject({ body: abandoned.body });
      expect(sent).toBe(1);
      await sleep(80);
      await refreshUntilAnswered(provider, answering);
      expect(sent).toBe(2);
    });

    it("is not joined after the tokens are removed", async () => {
      const provider = await unversionedProvider(kind);
      const server = authorizationServer();
      await refreshUntilAnswered(provider, server.fetchFn);
      await provider.invalidateCredentials("tokens");
      // An answer from before the removal is never handed to a later refresh.
      const late = await provider.coordinateFetch(server.fetchFn)(TOKEN_URL, refreshRequest("test-refresh-one"));
      expect(late.ok).toBe(false);
      expect(server.presented).toEqual(["test-refresh-one", "test-refresh-one"]);
      await expect(provider.tokens()).resolves.toBeUndefined();
    });
  },
);

/** A store without per-flow records or versioning: one pending state and verifier slot. */
function singleSlotStore(): McpFnOAuthSessionStore {
  const inner = new MemoryMcpFnOAuthSessionStore();
  return {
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
}

/**
 * A callback cut off between state validation and its save (a restart): the
 * state is consumed and the verifier stays in the store.
 */
async function interruptedCallback(store: McpFnOAuthSessionStore): Promise<void> {
  const starter = worker(store);
  const state = await starter.state();
  await starter.saveCodeVerifier("test-code-verifier");
  await worker(store).validateAuthorizationState(state);
  await expect(store.getState()).resolves.toBeUndefined();
  await expect(store.getCodeVerifier()).resolves.toBe("test-code-verifier");
}

describe("refresh rejection on a store without per-flow records", () => {
  it("removes the tokens although an interrupted callback left its verifier", async () => {
    const store = singleSlotStore();
    await worker(store).saveTokens(tokenSet("one"));
    await interruptedCallback(store);
    const provider = worker(store);
    await provider.tokens();
    await provider.invalidateCredentials("tokens");
    await expect(worker(store).tokens()).resolves.toBeUndefined();
  });

  it("re-authorizes after the server rejects a refresh over a leftover verifier", async () => {
    const store = singleSlotStore();
    await worker(store).saveTokens(tokenSet("one"));
    await interruptedCallback(store);
    const server = authorizationServer();
    server.live.clear();
    const provider = worker(store);
    await expect(sdkRefresh(provider, server.fetchFn)).resolves.toBe("INVALID_GRANT");
    await expect(worker(store).tokens()).resolves.toBeUndefined();
    // The SDK's retry finds no tokens and starts a new authorization.
    await expect(sdkRefresh(provider, server.fetchFn)).resolves.toBe("REDIRECT");
    expect(server.presented).toEqual(["test-refresh-one"]);
  });

  it("keeps the tokens when this instance's own uncoordinated code exchange is rejected", async () => {
    const store = singleSlotStore();
    await worker(store).saveTokens(tokenSet("one"));
    const provider = worker(store);
    const state = await provider.state();
    await provider.saveCodeVerifier("test-code-verifier");
    await provider.validateAuthorizationState(state);
    await expect(provider.codeVerifier()).resolves.toBe("test-code-verifier");
    // The SDK sends the exchange without the coordinated fetch and is told invalid_grant.
    const response = await authorizationServer().fetchFn(TOKEN_URL, exchangeRequest());
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_grant" });
    await provider.invalidateCredentials("tokens");
    await expect(worker(store).tokens()).resolves.toEqual(tokenSet("one"));
  });
});

/**
 * An encrypted versioned session whose backend pauses the holder's first
 * claim renewal (the third claim write: claim, dispatch mark, renewal) after
 * it read the claim. A claim read made while it is paused (a release) sees
 * the claim before the renewal, and the renewal is written before that read
 * returns, so a delete conditional on that read loses to it. Without such a
 * read the renewal waits for `resume()`.
 */
function renewalRaceSession() {
  const backend = recordStore(true);
  const claimKey = "session-1:refresh-claim";
  let claimWrites = 0;
  let paused: { resume: () => void; written: Promise<boolean | void> } | undefined;
  let signalPaused!: () => void;
  const renewalPaused = new Promise<void>((resolve) => { signalPaused = resolve; });
  const resume = async () => {
    const pending = paused;
    paused = undefined;
    if (!pending) return;
    pending.resume();
    await pending.written;
  };
  const store: McpFnEncryptedSessionRecordStore = {
    ...backend.store,
    async get(key) {
      const record = await backend.store.get(key);
      if (key === claimKey) await resume();
      return record;
    },
    async put(key, value, putOptions) {
      if (key === claimKey && ++claimWrites === 3) {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const written = gate.then(() => backend.store.put(key, value, putOptions));
        paused = { resume: release, written };
        signalPaused();
        return written;
      }
      return backend.store.put(key, value, putOptions);
    },
  };
  return {
    session: () => createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher,
      store,
    }),
    renewalPaused,
    resume,
    /** The stored refresh claim, or `null` once released. */
    storedClaim(): unknown {
      const record = backend.records.get(claimKey);
      if (!record) return null;
      return (JSON.parse(record.ciphertext.slice("sealed:".length)) as { value: unknown }).value;
    },
  };
}

describe("refresh claim release racing the holder's renewal (encrypted versioned store)", () => {
  /** Answers the first refresh once the renewal is paused, then rotates. */
  function racingServer(race: ReturnType<typeof renewalRaceSession>, first: "400" | "transport" | "rotate") {
    let issued = 1;
    const presented: string[] = [];
    const fetchFn: FetchLike = async (_url, init) => {
      presented.push((init!.body as URLSearchParams).get("refresh_token")!);
      if (presented.length === 1) {
        await race.renewalPaused;
        // Lets a release that does not wait for the renewal race it.
        setTimeout(() => { void race.resume(); }, 30);
        if (first === "400") return json(400, { error: "invalid_request" });
        if (first === "transport") throw new TypeError("test transport failure");
      }
      issued += 1;
      return json(200, {
        access_token: `test-access-r${issued}`,
        refresh_token: `test-refresh-r${issued}`,
        token_type: "Bearer",
      });
    };
    return { fetchFn, presented };
  }

  it.each([
    ["answers a well-formed OAuth error", "400", "invalid_request"],
  ] as const)(
    "removes the claim when the endpoint %s during a renewal, so another worker may present the refresh token again",
    async (_label, failure, outcome) => {
      const race = renewalRaceSession();
      await worker(race.session()).saveTokens(tokenSet("one"));
      const server = racingServer(race, failure);
      const clock = () => new Date();
      const a = worker(race.session(), { clock, refreshClaimTtlMs: 400 });
      await expect(sdkRefresh(a, server.fetchFn)).resolves.toBe(outcome);
      expect(race.storedClaim()).toBeNull();

      const diagnostics: McpFnOAuthClientDiagnostic[] = [];
      const b = worker(race.session(), {
        clock,
        refreshClaimTtlMs: 40,
        diagnostics: (event) => { diagnostics.push(event); },
      });
      await expect(sdkRefresh(b, server.fetchFn)).resolves.toBe("AUTHORIZED");
      expect(server.presented).toEqual(["test-refresh-one", "test-refresh-one"]);
      expect(diagnostics.map((event) => event.code)).not.toContain("MCPFN_OAUTH_REAUTHORIZATION_REQUIRED");
      await expect(worker(race.session()).tokens()).resolves.toEqual(rotated(2));
    },
  );

  it("keeps the dispatched claim when the request fails with no answer, so no other worker presents the refresh token again", async () => {
    const race = renewalRaceSession();
    await worker(race.session()).saveTokens(tokenSet("one"));
    // The server may have rotated the refresh token before the connection dropped.
    const server = racingServer(race, "transport");
    const clock = () => new Date();
    const a = worker(race.session(), { clock, refreshClaimTtlMs: 200 });
    await expect(sdkRefresh(a, server.fetchFn).catch(() => "THREW")).resolves.toBe("THREW");
    expect(race.storedClaim()).toMatchObject({ dispatched: true });

    const diagnostics: McpFnOAuthClientDiagnostic[] = [];
    const b = worker(race.session(), {
      clock,
      refreshClaimTtlMs: 200,
      diagnostics: (event) => { diagnostics.push(event); },
    });
    await expect(sdkRefresh(b, server.fetchFn)).resolves.toBe("INVALID_GRANT");
    expect(server.presented).toEqual(["test-refresh-one"]);
    expect(diagnostics.map((event) => event.code)).toContain("MCPFN_OAUTH_REAUTHORIZATION_REQUIRED");
  });

  it("removes the claim after a stored rotation during a renewal, so a refresh of the new version does not wait for it", async () => {
    const race = renewalRaceSession();
    await worker(race.session()).saveTokens(tokenSet("one"));
    const server = racingServer(race, "rotate");
    const clock = () => new Date();
    const a = worker(race.session(), { clock, refreshClaimTtlMs: 400 });
    await expect(sdkRefresh(a, server.fetchFn)).resolves.toBe("AUTHORIZED");
    expect(race.storedClaim()).toBeNull();

    // Gives up after two of its claim lifetimes, well before the holder's would end.
    const b = worker(race.session(), { clock, refreshClaimTtlMs: 40 });
    await expect(sdkRefresh(b, server.fetchFn)).resolves.toBe("AUTHORIZED");
    expect(server.presented).toEqual(["test-refresh-one", "test-refresh-r2"]);
    await expect(worker(race.session()).tokens()).resolves.toEqual(rotated(3));
  });

  it("releases a claim whose holder's renewal lands between the release's read and its delete, and a later renewal never recreates it", async () => {
    const race = renewalRaceSession();
    const store = race.session();
    const claim = { holder: "test-holder-a", tokenVersion: "test-version-1", expiresAt: START + 1_000 };
    await expect(store.claimTokenRefresh!(claim, START)).resolves.toBe(true);
    await expect(store.renewTokenRefresh!({ ...claim, dispatched: true }, START)).resolves.toBe(true);
    const renewing = store.renewTokenRefresh!({ ...claim, dispatched: true, expiresAt: START + 2_000 }, START + 10);
    await race.renewalPaused;

    await store.releaseTokenRefresh!("test-holder-a");
    await expect(renewing).resolves.toBe(true);
    expect(race.storedClaim()).toBeNull();
    await expect(store.renewTokenRefresh!({ ...claim, dispatched: true, expiresAt: START + 3_000 }, START + 20))
      .resolves.toBe(false);
    expect(race.storedClaim()).toBeNull();
    const next = { holder: "test-holder-b", tokenVersion: "test-version-1", expiresAt: START + 1_000 };
    await expect(store.claimTokenRefresh!(next, START + 20)).resolves.toBe(true);
  });
});

describe.each<StoreKind>(["memory", "encrypted-versioned"])(
  "concurrent refreshes on one provider ending with the same tokens (%s store)",
  (kind) => {
    /** The SDK's auth() refresh split at its save: the response is read, the save comes later. */
    async function sendRefresh(provider: ReturnType<typeof worker>, fetchFn: FetchLike, refreshToken: string) {
      const response = await provider.coordinateFetch(fetchFn)(TOKEN_URL, refreshRequest(refreshToken));
      expect(response.ok).toBe(true);
      const body = await response.json() as Record<string, string>;
      return async () => {
        try {
          await provider.saveTokens({ refresh_token: refreshToken, ...body, issuer: ISSUER } as never);
          return "AUTHORIZED";
        } catch (error) {
          return (error as { code?: string }).code ?? "REDIRECT";
        }
      };
    }

    it.each(["stored first", "current first"])(
      "saves both a refresh that stored the tokens and one answered with them (%s)",
      async (order) => {
        const session = sharedSession(kind);
        await worker(session()).saveTokens(tokenSet("one"));
        const server = authorizationServer();
        server.live.add("test-refresh-two");
        let releaseGate: (() => void) | undefined;
        let stored!: () => void;
        const storedSignal = new Promise<void>((resolve) => { stored = resolve; });
        const base = session();
        // In "current first", the refresh that stored the tokens pauses
        // before recording its outcome (while releasing its claim).
        const gated = order === "current first"
          ? override(base, {
            releaseTokenRefresh: async (claim) => {
              stored();
              await new Promise<void>((resolve) => { releaseGate = resolve; });
              return base.releaseTokenRefresh!(claim);
            },
          })
          : base;
        const provider = worker(gated);
        // The provider hands out RT(one), then another worker stores RT(two)
        // and the provider hands that out: RT(one) is now from an older version.
        await expect(provider.tokens()).resolves.toMatchObject({ refresh_token: "test-refresh-one" });
        await worker(session()).saveTokens(tokenSet("two"));
        await expect(provider.tokens()).resolves.toMatchObject({ refresh_token: "test-refresh-two" });

        let saves: Array<() => Promise<string>>;
        if (order === "stored first") {
          const storedSave = await sendRefresh(provider, server.fetchFn, "test-refresh-two");
          const currentSave = await sendRefresh(provider, server.fetchFn, "test-refresh-one");
          saves = [storedSave, currentSave];
        } else {
          const storing = sendRefresh(provider, server.fetchFn, "test-refresh-two");
          await storedSignal;
          const currentSave = await sendRefresh(provider, server.fetchFn, "test-refresh-one");
          releaseGate!();
          saves = [await storing, currentSave];
        }
        // Neither save fails with MCPFN_OAUTH_REFRESH_SUPERSEDED.
        await expect(Promise.all(saves.map((save) => save()))).resolves.toEqual(["AUTHORIZED", "AUTHORIZED"]);
        expect(server.presented).toEqual(["test-refresh-two"]);
        await expect(worker(session()).tokens()).resolves.toEqual(rotated(2));
        await expect(provider.tokens()).resolves.toEqual(rotated(2));
      },
    );
  },
);

describe.each<StoreKind>(["memory", "encrypted-versioned", "encrypted-unversioned"])(
  "pending authorization state reuse and flow-bound registration (%s store)",
  (kind) => {
    const REUSED = "test-reused-state";
    const fixed = { state: () => REUSED };

    it("refuses a start that reuses a live state and keeps that authorization intact", async () => {
      const session = sharedSession(kind);
      const first = worker(session(), fixed);
      await first.state();
      await first.saveCodeVerifier("test-code-verifier-first");
      await first.redirectToAuthorization(authorizationUrl(REUSED, "test-code-verifier-first"));
      await expect(worker(session(), fixed).state()).rejects.toMatchObject({
        code: "MCPFN_OAUTH_PENDING_STATE_IN_USE",
      });
      await expect(session().getPendingAuthorization!(REUSED)).resolves.toMatchObject({
        codeVerifier: "test-code-verifier-first",
        expiresAt: START + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS,
      });
      const callback = worker(session());
      await callback.validateAuthorizationState(REUSED);
      await expect(callback.codeVerifier()).resolves.toBe("test-code-verifier-first");
    });

    it("refuses a reused live state at the bound of live ones without evicting it", async () => {
      const session = sharedSession(kind);
      for (let index = 0; index < 63; index += 1) await worker(session()).state();
      await worker(session(), fixed).state();
      await expect(worker(session(), fixed).state()).rejects.toMatchObject({
        code: "MCPFN_OAUTH_PENDING_STATE_IN_USE",
      });
      await expect(worker(session()).validateAuthorizationState(REUSED)).resolves.toBeUndefined();
    });

    it("keeps a legacy callback completable when a start is refused at the bound", async () => {
      const session = sharedSession(kind);
      for (let index = 0; index < 64; index += 1) await worker(session()).state();
      // A worker before 0.2.0 starts its single-slot authorization.
      await session().setState("test-legacy-state");
      await session().setCodeVerifier("test-legacy-verifier");
      await expect(worker(session()).state()).rejects.toMatchObject({
        code: "MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT",
      });
      const callback = worker(session());
      await callback.validateAuthorizationState("test-legacy-state");
      await expect(callback.codeVerifier()).resolves.toBe("test-legacy-verifier");
    });

    it.skipIf(kind === "memory")(
      "refuses a reused state while its callback completes and after, so its cleanup cannot reach a new flow",
      async () => {
        const backend = recordStore(kind === "encrypted-versioned");
        let gate: Promise<void> | undefined;
        const records: McpFnEncryptedSessionRecordStore = {
          ...backend.store,
          async delete(key) {
            await gate;
            await backend.store.delete(key);
          },
        };
        const session = () => createEncryptedMcpFnOAuthSessionStore({
          namespace: "session-1",
          keyRef: "test-key-ref",
          cipher,
          store: records,
        });
        await worker(session(), fixed).state();
        let release!: () => void;
        gate = new Promise((resolve) => { release = resolve; });
        const taking = worker(session()).validateAuthorizationState(REUSED);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await expect(worker(session(), fixed).state()).rejects.toMatchObject({
          code: "MCPFN_OAUTH_PENDING_STATE_IN_USE",
        });
        release();
        await expect(taking).resolves.toBeUndefined();
        await expect(worker(session(), fixed).state()).rejects.toMatchObject({
          code: "MCPFN_OAUTH_PENDING_STATE_IN_USE",
        });
        // A new state starts normally.
        await expect(worker(session()).state()).resolves.toEqual(expect.any(String));
      },
    );

    it.skipIf(kind === "memory")(
      "withdraws only its own entry when retiring the legacy slot fails, so the same state can start again",
      async () => {
        const backend = recordStore(kind === "encrypted-versioned");
        let failLegacyDelete = false;
        const records: McpFnEncryptedSessionRecordStore = {
          ...backend.store,
          async delete(key) {
            if (failLegacyDelete && key === "session-1:state") throw new Error("test legacy delete failure");
            await backend.store.delete(key);
          },
        };
        const session = () => createEncryptedMcpFnOAuthSessionStore({
          namespace: "session-1",
          keyRef: "test-key-ref",
          cipher,
          store: records,
        });
        const sibling = await worker(session()).state();
        failLegacyDelete = true;
        await expect(worker(session(), fixed).state()).rejects.toThrow("test legacy delete failure");
        failLegacyDelete = false;
        await expect(worker(session(), fixed).state()).resolves.toBe(REUSED);
        await expect(worker(session()).validateAuthorizationState(REUSED)).resolves.toBeUndefined();
        await expect(worker(session()).validateAuthorizationState(sibling)).resolves.toBeUndefined();
      },
    );

    const client = (clientId: string) =>
      ({ client_id: clientId, redirect_uris: [REDIRECT], issuer: ISSUER }) as OAuthClientInformationFull;
    /** As the SDK's auth() start does after its registration: the state, the verifier, then the request. */
    const request = async (provider: ReturnType<typeof worker>, clientId: string, verifier: string) => {
      const state = await provider.state();
      await provider.saveCodeVerifier(verifier);
      const url = authorizationUrl(state, verifier);
      url.searchParams.set("client_id", clientId);
      await provider.redirectToAuthorization(url);
      return state;
    };
    /**
     * As the SDK's auth() completes a callback through the flow's own provider
     * (as @mcpfn/client targets do): it reads that provider's registration,
     * then exchanges the code through coordinateFetch() with a public client's
     * client_id (or HTTP Basic, with `basic`). Resolves the client the token
     * request presented; with `name`, its tokens are saved.
     */
    const sdkCallback = async (
      callback: ReturnType<typeof worker>,
      state: string,
      options: {
        name?: string;
        basic?: boolean;
        beforeExchange?: () => Promise<void>;
        duringExchange?: () => Promise<void>;
      } = {},
    ) => {
      await callback.validateAuthorizationState(state);
      const view = callback.authorizationProvider(state) ?? callback;
      const read = await view.clientInformation();
      await options.beforeExchange?.();
      const verifier = await view.codeVerifier!();
      const headers = new Headers();
      const body = new URLSearchParams({ grant_type: "authorization_code", code: "test-code", code_verifier: verifier });
      if (options.basic) headers.set("authorization", `Basic ${btoa(`${read!.client_id}:${read!.client_secret}`)}`);
      else if (read) body.set("client_id", read.client_id);
      let presented: string | undefined;
      const response = await callback.coordinateFetch(async (_url, init) => {
        const basic = new Headers(init!.headers).get("authorization");
        presented = basic
          ? atob(basic.slice("Basic ".length))
          : (init!.body as URLSearchParams).get("client_id") ?? undefined;
        await options.duringExchange?.();
        return json(200, tokenSet(options.name ?? "unsaved"));
      })(TOKEN_URL, { method: "POST", headers, body });
      if (options.name) await view.saveTokens(await response.json() as OAuthTokens);
      return presented;
    };
    /** The registration a callback on another worker exchanges the code under. */
    const callbackClient = (session: () => McpFnOAuthSessionStore, state: string) =>
      sdkCallback(worker(session()), state);

    it("exchanges each authorization under the registration its request named, across workers", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      // Start 1 finds no registration; another worker stores one, which start 2
      // reads; start 1 then saves its own.
      await expect(provider.clientInformation()).resolves.toBeUndefined();
      await worker(session()).saveClientInformation(client("test-client-a"));
      await expect(provider.clientInformation()).resolves.toMatchObject({ client_id: "test-client-a" });
      await provider.saveClientInformation(client("test-client-b"));
      const second = await request(provider, "test-client-a", "test-code-verifier-2");
      const first = await request(provider, "test-client-b", "test-code-verifier-1");
      await expect(session().getClientInformation()).resolves.toMatchObject({ client_id: "test-client-b" });
      await expect(callbackClient(session, second)).resolves.toBe("test-client-a");
      await expect(callbackClient(session, first)).resolves.toBe("test-client-b");
    });

    it("replaces the registration on a deliberate save after a callback's reads", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      await provider.clientInformation();
      await provider.saveClientInformation(client("test-client-a"));
      const state = await request(provider, "test-client-a", "test-code-verifier-0");
      // The SDK's callback reads the registration; no save follows those reads.
      await provider.validateAuthorizationState(state);
      await expect(provider.clientInformation()).resolves.toMatchObject({ client_id: "test-client-a" });
      await provider.codeVerifier();
      await provider.saveTokens(tokenSet("a"));
      await expect(provider.clientInformation()).resolves.toMatchObject({ client_id: "test-client-a" });
      await provider.saveClientInformation(client("test-client-c"));
      await expect(session().getClientInformation()).resolves.toMatchObject({ client_id: "test-client-c" });
    });

    it("binds a registration saved longer ago than a pending authorization lives", async () => {
      const session = sharedSession(kind);
      let now = START;
      const provider = worker(session(), { clock: () => new Date(now) });
      await provider.clientInformation();
      await provider.saveClientInformation(client("test-client-a"));
      now += DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS + 1;
      // Meanwhile another worker replaced the session's registration.
      await worker(session()).saveClientInformation(client("test-client-b"));
      const state = await request(provider, "test-client-a", "test-code-verifier-0");
      const callback = worker(session(), { clock: () => new Date(now) });
      await expect(sdkCallback(callback, state)).resolves.toBe("test-client-a");
    });

    it("keeps every live sign-in's registration when a start refused at the bound registers another", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      await provider.saveClientInformation(client("test-client-a"));
      const states: string[] = [];
      for (let index = 0; index < 64; index += 1) {
        states.push(await request(provider, "test-client-a", `test-code-verifier-${index}`));
      }
      // The SDK registers before it asks for the state the bound refuses.
      await provider.saveClientInformation(client("test-client-b"));
      await expect(provider.state()).rejects.toMatchObject({ code: "MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT" });
      for (const state of [states[0]!, states[63]!]) {
        await expect(callbackClient(session, state)).resolves.toBe("test-client-a");
      }
    });

    it("never binds a confidential registration without an issuer to a flow", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      const secret = ["test", "client", "secret"].join("-");
      await provider.saveClientInformation({ client_id: "test-client-legacy", client_secret: secret });
      const state = await request(provider, "test-client-legacy", "test-code-verifier-0");
      await expect(session().getPendingAuthorization!(state)).resolves.not.toHaveProperty("clientInformation");
      const callback = worker(session());
      await callback.validateAuthorizationState(state);
      await expect(callback.clientInformation()).resolves.toBeUndefined();
    });

    it("reads the session's registration for refreshes and starts while a flow bound to another is pending", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      await provider.saveClientInformation(client("test-client-a"));
      const state = await request(provider, "test-client-a", "test-code-verifier-a");
      await worker(session()).saveClientInformation(client("test-client-b"));
      // No callback was validated on this instance: its reads are a refresh's or a start's.
      await expect(provider.clientInformation()).resolves.toMatchObject({ client_id: "test-client-b" });
      await expect(callbackClient(session, state)).resolves.toBe("test-client-a");
    });

    it("refuses a repeated request for a flow that names another registration", async () => {
      const session = sharedSession(kind);
      const opened: URL[] = [];
      const provider = worker(session(), { openAuthorization: (url: URL) => { opened.push(url); } });
      await provider.saveClientInformation(client("test-client-a"));
      const state = await request(provider, "test-client-a", "test-code-verifier-0");
      await provider.saveClientInformation(client("test-client-b"));
      await provider.saveCodeVerifier("test-code-verifier-0");
      const again = authorizationUrl(state, "test-code-verifier-0");
      again.searchParams.set("client_id", "test-client-b");
      await expect(provider.redirectToAuthorization(again)).rejects.toMatchObject({ code: "MCPFN_PKCE_VERIFIER_CONFLICT" });
      expect(opened).toHaveLength(1);
      await expect(callbackClient(session, state)).resolves.toBe("test-client-a");
    });

    it("binds no registration a clear removed, even one this provider remembers", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      await provider.saveClientInformation(client("test-client-a"));
      await provider.invalidateCredentials("all");
      const state = await request(provider, "test-client-a", "test-code-verifier-0");
      await expect(session().getPendingAuthorization!(state)).resolves.not.toHaveProperty("clientInformation");
    });

    it("completes overlapping starts on one provider each under its own registration", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      // Two overlapping starts on one provider both find no registration and register.
      await provider.clientInformation();
      await provider.clientInformation();
      await provider.saveClientInformation(client("test-client-0"));
      await provider.saveClientInformation(client("test-client-1"));
      const states = [
        await request(provider, "test-client-0", "test-code-verifier-0"),
        await request(provider, "test-client-1", "test-code-verifier-1"),
      ];
      for (const index of [1, 0]) {
        await expect(sdkCallback(worker(session()), states[index]!, { name: `exchange-${index}` }))
          .resolves.toBe(`test-client-${index}`);
      }
      await expect(worker(session()).tokens()).resolves.toMatchObject({ access_token: "test-access-exchange-0" });
      // Refreshes present the session's registration.
      await expect(worker(session()).clientInformation()).resolves.toMatchObject({ client_id: "test-client-1" });
    });

    /** A token endpoint that accepts refreshes only from `owner`, recording the client each presents. */
    const clientBoundRefresh = (owner: string) => {
      const presented: string[] = [];
      const fetchFn: FetchLike = async (_url, init) => {
        const form = init!.body as URLSearchParams;
        const basic = new Headers(init!.headers).get("authorization");
        const clientId = basic ? atob(basic.slice("Basic ".length)).split(":")[0]! : form.get("client_id")!;
        presented.push(clientId);
        return clientId === owner ? json(200, tokenSet("rotated")) : json(400, { error: "invalid_grant" });
      };
      return { fetchFn, presented };
    };
    /** As the SDK's auth() refreshes: the registration, then the tokens, then the request. */
    const sdkClientRefresh = async (provider: ReturnType<typeof worker>, fetchFn: FetchLike) => {
      const read = await provider.clientInformation();
      const tokens = await provider.tokens();
      const response = await provider.coordinateFetch(fetchFn)(TOKEN_URL, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens!.refresh_token!, client_id: read!.client_id }),
      });
      if (response.ok) {
        const body = await response.json() as OAuthTokens;
        await provider.saveTokens({ refresh_token: tokens!.refresh_token, ...body, issuer: ISSUER } as OAuthTokens);
      }
      return response.status;
    };

    it("completes a callback under its flow's registration, and later refreshes present the session's registration", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      await provider.saveClientInformation(client("test-client-a"));
      const state = await request(provider, "test-client-a", "test-code-verifier-a");
      // Another start or worker replaces the session's registration before A's callback.
      await worker(session()).saveClientInformation(client("test-client-b"));
      await expect(sdkCallback(worker(session()), state, { name: "a" })).resolves.toBe("test-client-a");
      // The tokens are stored without a registration; the session's is answered while they are held.
      await expect(session().getTokenRecord!()).resolves.not.toHaveProperty("clientInformation");
      await expect(worker(session()).tokens()).resolves.toMatchObject({ access_token: "test-access-a" });
      await expect(worker(session()).clientInformation()).resolves.toMatchObject({ client_id: "test-client-b" });
      const endpoint = clientBoundRefresh("test-client-b");
      await expect(sdkClientRefresh(worker(session()), endpoint.fetchFn)).resolves.toBe(200);
      expect(endpoint.presented).toEqual(["test-client-b"]);
    });

    it("exchanges a code whose request named an unknown client under the session's registration", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      await provider.saveClientInformation(client("test-client-b"));
      // A request naming a client this provider never read binds none: its callback presents the session's.
      const state = await request(provider, "test-client-unknown", "test-code-verifier-b");
      await expect(sdkCallback(worker(session()), state, { name: "b" })).resolves.toBe("test-client-b");
      const endpoint = clientBoundRefresh("test-client-b");
      await expect(sdkClientRefresh(worker(session()), endpoint.fetchFn)).resolves.toBe(200);
      expect(endpoint.presented).toEqual(["test-client-b"]);
    });

    it("presents a confidential flow's own registration with HTTP Basic", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      const secret = (id: string) => [id, "secret"].join("-");
      await provider.saveClientInformation({ ...client("test-client-a"), client_secret: secret("test-client-a") });
      const state = await request(provider, "test-client-a", "test-code-verifier-a");
      await worker(session()).saveClientInformation({ ...client("test-client-b"), client_secret: secret("test-client-b") });
      await expect(sdkCallback(worker(session()), state, { name: "a", basic: true }))
        .resolves.toBe(`test-client-a:${secret("test-client-a")}`);
    });

    it("reads the session's registration on the callback's provider while its exchange is paused", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      await provider.saveClientInformation(client("test-client-a"));
      const state = await request(provider, "test-client-a", "test-code-verifier-a");
      await worker(session()).saveClientInformation(client("test-client-b"));
      let duringCallback: (string | undefined)[] = [];
      const presented = await sdkCallback(provider, state, {
        // A refresh's and a new start's reads on the same provider, before the exchange.
        beforeExchange: async () => {
          duringCallback = [(await provider.clientInformation())?.client_id, (await provider.clientInformation())?.client_id];
        },
      });
      expect(duringCallback).toEqual(["test-client-b", "test-client-b"]);
      expect(presented).toBe("test-client-a");
    });

    it("refreshes with the registration saved after the sign-in", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      await provider.saveClientInformation(client("test-client-a"));
      const state = await request(provider, "test-client-a", "test-code-verifier-a");
      await sdkCallback(worker(session()), state, { name: "a" });
      await worker(session()).saveClientInformation(client("test-client-c"));
      await expect(session().getClientInformation()).resolves.toMatchObject({ client_id: "test-client-c" });
      const endpoint = clientBoundRefresh("test-client-c");
      await expect(sdkClientRefresh(worker(session()), endpoint.fetchFn)).resolves.toBe(200);
      expect(endpoint.presented).toEqual(["test-client-c"]);
    });

    const MCP_SERVER = "https://mcp.example.com/mcp";
    /**
     * An authorization server for the SDK's own auth(): it binds every code
     * and refresh token to the client that obtained it, advertises and
     * accepts only `methods`, and records "<client_id> <method>" per request.
     */
    const sdkAuthorizationServer = (methods: string[], issuer = ISSUER) => {
      const owners = new Map<string, string>();
      const presented: string[] = [];
      let issued = 0;
      const fetchFn: FetchLike = async (url, init) => {
        const target = String(url);
        if (target.includes("oauth-protected-resource")) {
          return json(200, { resource: MCP_SERVER, authorization_servers: [issuer] });
        }
        if (target !== TOKEN_URL) {
          return json(200, {
            issuer,
            authorization_endpoint: `${issuer}authorize`,
            token_endpoint: TOKEN_URL,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: methods,
          });
        }
        const form = new URLSearchParams(String(init!.body));
        const basic = new Headers(init!.headers).get("authorization");
        const [clientId, method] = basic
          ? [atob(basic.slice("Basic ".length)).split(":")[0]!, "client_secret_basic"]
          : [form.get("client_id")!, form.has("client_secret") ? "client_secret_post" : "none"];
        presented.push(`${clientId} ${method}`);
        if (!methods.includes(method)) return json(401, { error: "invalid_client" });
        const refreshToken = form.get("refresh_token");
        if (refreshToken !== null && owners.get(refreshToken) !== clientId) return json(400, { error: "invalid_grant" });
        if (refreshToken !== null) owners.delete(refreshToken);
        issued += 1;
        owners.set(`test-refresh-${issued}`, clientId);
        return json(200, { access_token: `test-access-${issued}`, refresh_token: `test-refresh-${issued}`, token_type: "Bearer" });
      };
      return { fetchFn, presented };
    };
    const sdkAuth = (provider: ReturnType<typeof worker>, fetchFn: FetchLike, authorizationCode?: string) =>
      auth(provider, { serverUrl: MCP_SERVER, fetchFn: provider.coordinateFetch(fetchFn), ...(authorizationCode ? { authorizationCode } : {}) });
    /** A sign-in the SDK's auth() starts on a worker whose session holds `registration`; resolves its state. */
    const sdkStart = async (session: () => McpFnOAuthSessionStore, registration: OAuthClientInformationFull, fetchFn: FetchLike) => {
      let opened: URL | undefined;
      const provider = worker(session(), { openAuthorization: (url: URL) => { opened = url; } });
      await provider.saveClientInformation(registration);
      await expect(sdkAuth(provider, fetchFn)).resolves.toBe("REDIRECT");
      return opened!.searchParams.get("state")!;
    };
    /** The callback on a fresh worker, through the SDK's auth() on the flow's own provider. */
    const sdkFinish = async (session: () => McpFnOAuthSessionStore, state: string, fetchFn: FetchLike) => {
      const provider = worker(session());
      await provider.validateAuthorizationState(state);
      return auth(provider.authorizationProvider(state)!, {
        serverUrl: MCP_SERVER,
        authorizationCode: "test-code",
        fetchFn: provider.coordinateFetch(fetchFn),
      });
    };

    it.each(["replaced with another issuer's", "cleared"])(
      "completes a callback through the SDK's auth() under its flow's registration after the session's was %s",
      async (change) => {
        const session = sharedSession(kind);
        const server = sdkAuthorizationServer(["none"]);
        const state = await sdkStart(session, client("test-client-a"), server.fetchFn);
        if (change === "cleared") await worker(session()).invalidateCredentials("client");
        else await worker(session()).saveClientInformation({ ...client("test-client-b"), issuer: OTHER_ISSUER });
        await expect(sdkFinish(session, state, server.fetchFn)).resolves.toBe("AUTHORIZED");
        await expect(session().getTokenRecord!()).resolves.toMatchObject({ tokens: { access_token: "test-access-1" } });
        expect(server.presented).toEqual(["test-client-a none"]);
        // The session's registration stays as the other worker left it.
        expect((await session().getClientInformation())?.client_id).toBe(change === "cleared" ? undefined : "test-client-b");
      },
    );

    it("exchanges an unbound flow's code under the registration it read, whatever is saved meanwhile", async () => {
      const session = sharedSession(kind);
      const provider = worker(session());
      await provider.saveClientInformation(client("test-client-a"));
      // A request naming a client this provider never read binds none: its callback uses the provider.
      const state = await request(provider, "test-client-unknown", "test-code-verifier-a");
      const callback = worker(session());
      await expect(sdkCallback(callback, state, {
        name: "a",
        duringExchange: () => worker(session()).saveClientInformation(client("test-client-b")),
      })).resolves.toBe("test-client-a");
    });

    /** A sign-in under `clientId` started on one worker and completed through the SDK on another. */
    const signIn = async (session: () => McpFnOAuthSessionStore, clientId: string, fetchFn: FetchLike) => {
      const starting = worker(session());
      await starting.saveClientInformation(client(clientId));
      const state = await request(starting, clientId, `test-code-verifier-${clientId}`);
      await expect(sdkFinish(session, state, fetchFn)).resolves.toBe("AUTHORIZED");
    };

    it("starts a sign-in with another issuer under the registration saved for it, with tokens of the first held", async () => {
      const session = sharedSession(kind);
      const server = sdkAuthorizationServer(["none"]);
      await signIn(session, "test-client-a", server.fetchFn);
      // The other authorization server advertises no registration endpoint.
      const other = sdkAuthorizationServer(["none"], OTHER_ISSUER);
      let opened: URL | undefined;
      const starting = worker(session(), { openAuthorization: (url: URL) => { opened = url; } });
      await starting.saveClientInformation({ ...client("test-client-b"), issuer: OTHER_ISSUER });
      await expect(sdkAuth(starting, other.fetchFn)).resolves.toBe("REDIRECT");
      expect(opened!.searchParams.get("client_id")).toBe("test-client-b");
      expect(other.presented).toEqual([]);
    });

    it("never sends a flow's code under another client from a callback outside its view, and completes it through the view", async () => {
      const session = sharedSession(kind);
      const server = sdkAuthorizationServer(["none"]);
      const direct = await sdkStart(session, client("test-client-a"), server.fetchFn);
      const viewed = await sdkStart(session, client("test-client-a"), server.fetchFn);
      await worker(session()).saveClientInformation(client("test-client-b"));
      const callback = worker(session());
      await callback.validateAuthorizationState(direct);
      await expect(auth(callback, {
        serverUrl: MCP_SERVER,
        authorizationCode: "test-code",
        fetchFn: callback.coordinateFetch(server.fetchFn),
      })).rejects.toMatchObject({ code: "MCPFN_OAUTH_FLOW_CLIENT_MISMATCH" });
      expect(server.presented).toEqual([]);
      await expect(sdkFinish(session, viewed, server.fetchFn)).resolves.toBe("AUTHORIZED");
      expect(server.presented).toEqual(["test-client-a none"]);
    });

    it("sends a flow's exchange that names no client, as an authentication hook builds it, through its view", async () => {
      const session = sharedSession(kind);
      const server = sdkAuthorizationServer(["none"]);
      const state = await sdkStart(session, client("test-client-a"), server.fetchFn);
      const callback = worker(session());
      await callback.validateAuthorizationState(state);
      const view = callback.authorizationProvider(state)!;
      await view.clientInformation();
      const sent: string[] = [];
      const response = await callback.coordinateFetch(async (_url, init) => {
        sent.push(String(init!.body));
        return json(200, tokenSet("a"));
      })(TOKEN_URL, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: "test-code",
          code_verifier: await view.codeVerifier(),
          client_assertion: "test-client-assertion",
        }),
      });
      expect(sent).toHaveLength(1);
      await view.saveTokens(await response.json() as OAuthTokens);
      await expect(worker(session()).tokens()).resolves.toMatchObject({ access_token: "test-access-a" });
    });

    it("refreshes tokens saved directly over another client's with the session's registration after a restart", async () => {
      const session = sharedSession(kind);
      const server = sdkAuthorizationServer(["none"]);
      await signIn(session, "test-client-a", server.fetchFn);
      const replacing = worker(session());
      await replacing.saveClientInformation(client("test-client-b"));
      await replacing.saveTokens(tokenSet("b"));
      await expect(session().getTokenRecord!()).resolves.not.toHaveProperty("clientInformation");
      server.presented.length = 0;
      await sdkAuth(worker(session()), server.fetchFn).catch(() => undefined);
      expect(server.presented).toEqual(["test-client-b none"]);
    });

    it.skipIf(kind !== "encrypted-unversioned")(
      "stores no registration with a rotation every joined caller saves, nor with a later save of equal tokens",
      async () => {
        const session = sharedSession(kind);
        const server = sdkAuthorizationServer(["none"]);
        await signIn(session, "test-client-a", server.fetchFn);
        const provider = worker(session());
        const read = await provider.clientInformation();
        const tokens = await provider.tokens();
        await provider.saveClientInformation(client("test-client-b"));
        const refresh = () => provider.coordinateFetch(server.fetchFn)(TOKEN_URL, {
          method: "POST",
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens!.refresh_token!, client_id: read!.client_id }),
        });
        server.presented.length = 0;
        const [first, second] = await Promise.all([refresh(), refresh()]);
        expect(server.presented).toEqual(["test-client-a none"]);
        const rotation = { ...await first.json() as OAuthTokens, issuer: ISSUER } as OAuthTokens;
        await provider.saveTokens(rotation);
        await provider.saveTokens({ ...await second.json() as OAuthTokens, issuer: ISSUER } as OAuthTokens);
        await expect(session().getTokenRecord!()).resolves.not.toHaveProperty("clientInformation");
        // An independent save of equal tokens on another worker inherits nothing either.
        await worker(session()).saveTokens(rotation);
        await expect(session().getTokenRecord!()).resolves.not.toHaveProperty("clientInformation");
        await expect(worker(session()).clientInformation()).resolves.toMatchObject({ client_id: "test-client-b" });
      },
    );

    it("keeps the tokens on a client clear, and a refresh presents the registration saved next", async () => {
      const session = sharedSession(kind);
      const server = sdkAuthorizationServer(["none"]);
      await signIn(session, "test-client-a", server.fetchFn);
      await worker(session()).invalidateCredentials("client");
      const record = await session().getTokenRecord!();
      expect(record.tokens).toMatchObject({ token_type: "Bearer" });
      await worker(session()).saveClientInformation(client("test-client-b"));
      server.presented.length = 0;
      await sdkAuth(worker(session()), server.fetchFn).catch(() => undefined);
      expect(server.presented).toEqual(["test-client-b none"]);
    });

    it.skipIf(kind !== "encrypted-unversioned").each(["a sign-out", "a rotation"])(
      "never writes tokens back on a client clear that %s on another worker interleaves",
      async (other) => {
        const backend = recordStore(false);
        let armed = false;
        let paused!: () => void;
        const pausedRead = new Promise<void>((resolve) => { paused = resolve; });
        let resume!: () => void;
        const resumed = new Promise<void>((resolve) => { resume = resolve; });
        const store: McpFnEncryptedSessionRecordStore = {
          ...backend.store,
          // While armed, a read returns only after the other worker's write:
          // the clear's own read of the tokens, if it makes one, is then stale.
          async get(key) {
            const value = await backend.store.get(key);
            if (armed) { armed = false; paused(); await resumed; }
            return value;
          },
        };
        const session = () => createEncryptedMcpFnOAuthSessionStore({ namespace: "session-1", keyRef: "test-key-ref", cipher, store });
        const server = sdkAuthorizationServer(["none"]);
        await signIn(session, "test-client-a", server.fetchFn);
        armed = true;
        const clearing = session().clear("client");
        await Promise.race([pausedRead, clearing]);
        armed = false;
        if (other === "a sign-out") await worker(session()).invalidateCredentials("tokens");
        else await worker(session()).saveTokens(rotated(7));
        resume();
        await clearing;
        await expect(worker(session()).tokens()).resolves.toEqual(other === "a sign-out" ? undefined : rotated(7));
        await expect(session().getClientInformation()).resolves.toBeUndefined();
      },
    );

    it("lets the SDK choose a confidential flow registration's method from the server's metadata", async () => {
      const session = sharedSession(kind);
      const server = sdkAuthorizationServer(["none", "client_secret_post"]);
      const secret = ["test-client-a", "secret"].join("-");
      const state = await sdkStart(session, { ...client("test-client-a"), client_secret: secret }, server.fetchFn);
      await worker(session()).saveClientInformation(client("test-client-b"));
      await expect(sdkFinish(session, state, server.fetchFn)).resolves.toBe("AUTHORIZED");
      expect(server.presented).toEqual(["test-client-a client_secret_post"]);
    });
  },
);
