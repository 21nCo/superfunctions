import { afterEach, describe, expect, it } from "vitest";
import {
  createEncryptedMcpFnOAuthSessionStore,
  createMcpFnOAuthClientProvider,
  createOAuthResourceServerHandler,
  DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS,
  MemoryMcpFnOAuthSessionStore,
  type McpFnEncryptedSessionRecord,
  type McpFnEncryptedSessionRecordStore,
  type McpFnOAuthClientProviderOptions,
} from "@mcpfn/auth";
import { createMcpFnClient, streamableHttpTarget } from "@mcpfn/client";
import { McpFnRegistry, createMcpFnServer, structuredResult } from "@mcpfn/core";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";

import {
  startMockOAuthAuthorizationServer,
  type McpFnStartedMockOAuthServer,
} from "../src/index.js";

/**
 * One session's records, shared by every worker; `versioned` honours
 * expectedVersion. `onPut` runs before each write lands.
 */
function sharedRecords(versioned: boolean): McpFnEncryptedSessionRecordStore & {
  onGet?: (key: string) => void;
  onPut?: (key: string) => Promise<void> | void;
} {
  const records = new Map<string, McpFnEncryptedSessionRecord>();
  let writes = 0;
  return {
    versioned,
    async get(key) {
      this.onGet?.(key);
      await Promise.resolve();
      const record = records.get(key);
      return record ? { ...record } : null;
    },
    async put(key, value, options) {
      await this.onPut?.(key);
      await Promise.resolve();
      if (versioned && options?.expectedVersion !== undefined &&
        (records.get(key)?.version ?? null) !== options.expectedVersion) {
        return false;
      }
      records.set(key, { ...value, ...(versioned ? { version: `v${++writes}` } : {}) });
      return true;
    },
    async delete(key) {
      await Promise.resolve();
      records.delete(key);
    },
  };
}

interface Fixture {
  server: McpFnStartedMockOAuthServer;
  resource: string;
  refreshTokensPresented: string[];
  /** Resolves when the first refresh request arrives. */
  firstRefresh: Promise<void>;
  /** Holds refresh requests until the returned function is called. */
  holdRefreshes(): () => void;
  close(): Promise<void>;
}

async function startFixture(): Promise<Fixture> {
  let protectedHandler: ((request: Request) => Promise<Response>) | undefined;
  const refreshTokensPresented: string[] = [];
  let hold: Promise<void> | undefined;
  let refreshArrived!: () => void;
  const firstRefresh = new Promise<void>((resolve) => { refreshArrived = resolve; });
  const server = await startMockOAuthAuthorizationServer({
    handle: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/mcp" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return protectedHandler?.(request);
      }
      if (request.method === "POST" && url.pathname === "/token") {
        const form = new URLSearchParams(await request.text());
        if (form.get("grant_type") === "refresh_token") {
          refreshTokensPresented.push(form.get("refresh_token") ?? "");
          refreshArrived();
          if (hold) await Promise.race([hold, new Promise((resolve) => setTimeout(resolve, 5_000))]);
        }
      }
      return undefined;
    },
  });
  const resource = `${server.origin}/mcp`;
  const mcp = createMcpFnServer({
    info: { name: "oauth-session-workers", version: "1.0.0" },
    registry: new McpFnRegistry().register({
      name: "identity",
      description: "Return a fixed identity.",
      inputSchema: { type: "object", additionalProperties: false },
      handler: async () => structuredResult({ ok: true }),
    }),
  });
  protectedHandler = createOAuthResourceServerHandler(
    await mcp.createWebStandardHandler({ enableJsonResponse: true }),
    {
      resource,
      authorizationServers: [server.origin],
      allowInsecureLoopbackAuthorizationServers: true,
      scopesSupported: ["mcp:read"],
      requiredScopes: ["mcp:read"],
      verifier: server.oauth,
    },
  );
  return {
    server,
    resource,
    refreshTokensPresented,
    firstRefresh,
    holdRefreshes() {
      let release!: () => void;
      hold = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
    close: async () => {
      await mcp.close();
      await server.close();
    },
  };
}

/** A worker: its own provider and encrypted-store view over the shared records. */
function worker(
  fixture: Fixture,
  records: McpFnEncryptedSessionRecordStore,
  overrides: Partial<McpFnOAuthClientProviderOptions> = {},
) {
  return createMcpFnOAuthClientProvider({
    redirectUrl: fixture.server.oauth.callbackUrl,
    clientMetadata: {
      redirect_uris: [fixture.server.oauth.callbackUrl],
      response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
      scope: "mcp:read",
    },
    store: createEncryptedMcpFnOAuthSessionStore({
      namespace: "session-1",
      keyRef: "test-key-ref",
      cipher: {
        encrypt: async (plaintext) => `sealed:${plaintext}`,
        decrypt: async (ciphertext) => ciphertext.slice("sealed:".length),
      },
      store: records,
    }),
    openAuthorization: () => undefined,
    ...overrides,
  });
}

async function approve(url: URL): Promise<URL> {
  const approval = new URL(url);
  approval.searchParams.set("decision", "approve");
  const response = await fetch(approval, { redirect: "manual" });
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location")!);
}

describe("OAuth sessions across workers and restarts", () => {
  const fixtures: Fixture[] = [];
  afterEach(async () => {
    await Promise.allSettled(fixtures.splice(0).map((fixture) => fixture.close()));
  });

  async function setup(): Promise<Fixture> {
    const fixture = await startFixture();
    fixtures.push(fixture);
    return fixture;
  }

  for (const versioned of [true, false]) {
    it(`completes on worker B a callback that worker A started, after A is discarded (${versioned ? "versioned" : "unversioned"} store)`, async () => {
      const fixture = await setup();
      const records = sharedRecords(versioned);
      let callback: URL | undefined;
      let providerA: ReturnType<typeof worker> | undefined = worker(fixture, records, {
        openAuthorization: async (url) => { callback = await approve(url); },
      });
      await providerA.saveClientInformation({ client_id: fixture.server.oauth.clientId });
      let clientA: ReturnType<typeof createMcpFnClient> | undefined = createMcpFnClient({
        target: streamableHttpTarget(fixture.resource, { authProvider: providerA }),
      });
      await expect(clientA.connect()).rejects.toMatchObject({ code: "MCPFN_AUTHORIZATION_REQUIRED" });
      await clientA.close();
      clientA = undefined;
      providerA = undefined;
      expect(callback?.searchParams.get("state")).toBeTruthy();

      // Worker B starts its own authorization first, as a fresh worker serving
      // the session would, then receives A's callback.
      const opened: URL[] = [];
      const providerB = worker(fixture, records, { openAuthorization: (url) => { opened.push(url); } });
      const clientB = createMcpFnClient({
        target: streamableHttpTarget(fixture.resource, { authProvider: providerB }),
      });
      try {
        await expect(clientB.connect()).rejects.toMatchObject({ code: "MCPFN_AUTHORIZATION_REQUIRED" });
        expect(opened).toHaveLength(1);
        expect(opened[0].searchParams.get("state")).not.toBe(callback!.searchParams.get("state"));
        await clientB.completeAuthorization({
          code: callback!.searchParams.get("code")!,
          state: callback!.searchParams.get("state")!,
        });
        await expect(clientB.tools.call("identity")).resolves.toMatchObject({
          structuredContent: { ok: true },
        });
      } finally {
        await clientB.close();
      }

      // A retried callback is not accepted a second time.
      await expect(worker(fixture, records).validateAuthorizationState(callback!.searchParams.get("state")!))
        .rejects.toMatchObject({ code: "MCPFN_STATE_UNKNOWN" });
    });
  }

  it("refreshes through the plain SDK with an explicitly passed memory store, as before versioned records", async () => {
    const fixture = await setup();
    const store = new MemoryMcpFnOAuthSessionStore();
    let callback: URL | undefined;
    const provider = worker(fixture, sharedRecords(false), {
      store,
      openAuthorization: async (url) => { callback = await approve(url); },
    });
    await provider.saveClientInformation({ client_id: fixture.server.oauth.clientId });
    await expect(auth(provider, { serverUrl: fixture.resource })).resolves.toBe("REDIRECT");
    await provider.validateAuthorizationState(callback!.searchParams.get("state")!);
    await expect(auth(provider, {
      serverUrl: fixture.resource,
      authorizationCode: callback!.searchParams.get("code")!,
    })).resolves.toBe("AUTHORIZED");
    const issued = (await provider.tokens())!;

    // The SDK's own refresh, without coordinateFetch(), stores the rotation.
    await expect(auth(provider, { serverUrl: fixture.resource })).resolves.toBe("AUTHORIZED");
    expect(fixture.refreshTokensPresented).toEqual([issued.refresh_token]);
    const current = (await store.getTokens())!;
    expect(current.refresh_token).toBeTruthy();
    expect(current.refresh_token).not.toBe(issued.refresh_token);
    await expect(fixture.server.oauth.verifyAccessToken(current.access_token)).resolves.toMatchObject({
      clientId: fixture.server.oauth.clientId,
    });

    // A refresh token the server no longer accepts is removed on invalid_grant.
    await store.setTokens({ ...current, refresh_token: issued.refresh_token });
    await expect(auth(provider, { serverUrl: fixture.resource })).resolves.toBe("REDIRECT");
    await expect(store.getTokens()).resolves.toBeUndefined();
  });

  it("rejects an expired and an unknown callback state with distinct errors", async () => {
    const fixture = await setup();
    const records = sharedRecords(true);
    let callback: URL | undefined;
    const starter = worker(fixture, records, {
      openAuthorization: async (url) => { callback = await approve(url); },
    });
    await starter.saveClientInformation({ client_id: fixture.server.oauth.clientId });
    await expect(auth(starter, { serverUrl: fixture.resource })).resolves.toBe("REDIRECT");

    const late = worker(fixture, records, {
      clock: () => new Date(Date.now() + DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS + 1_000),
    });
    const clientB = createMcpFnClient({
      target: streamableHttpTarget(fixture.resource, { authProvider: late }),
    });
    const unknownClient = createMcpFnClient({
      target: streamableHttpTarget(fixture.resource, { authProvider: worker(fixture, records) }),
    });
    try {
      await expect(clientB.connect()).rejects.toMatchObject({ code: "MCPFN_AUTHORIZATION_REQUIRED" });
      await expect(clientB.completeAuthorization({
        code: callback!.searchParams.get("code")!,
        state: callback!.searchParams.get("state")!,
      })).rejects.toMatchObject({
        code: "MCPFN_AUTH_CALLBACK_FAILED",
        cause: { code: "MCPFN_STATE_EXPIRED" },
      });
      await expect(unknownClient.connect()).rejects.toMatchObject({ code: "MCPFN_AUTHORIZATION_REQUIRED" });
      await expect(unknownClient.completeAuthorization({
        code: callback!.searchParams.get("code")!,
        state: "test-unknown-state",
      })).rejects.toMatchObject({
        code: "MCPFN_AUTH_CALLBACK_FAILED",
        cause: { code: "MCPFN_STATE_UNKNOWN" },
      });
    } finally {
      await clientB.close();
      await unknownClient.close();
    }
    await expect(worker(fixture, records).tokens()).resolves.toBeUndefined();
  });

  it("uses exactly one refresh-token rotation when two workers race a refresh", async () => {
    const fixture = await setup();
    const records = sharedRecords(true);
    let callback: URL | undefined;
    const a = worker(fixture, records, {
      openAuthorization: async (url) => { callback = await approve(url); },
    });
    await a.saveClientInformation({ client_id: fixture.server.oauth.clientId });
    await expect(auth(a, { serverUrl: fixture.resource })).resolves.toBe("REDIRECT");
    await a.validateAuthorizationState(callback!.searchParams.get("state")!);
    await expect(auth(a, {
      serverUrl: fixture.resource,
      authorizationCode: callback!.searchParams.get("code")!,
    })).resolves.toBe("AUTHORIZED");
    const issued = (await a.tokens())!;
    expect(issued.refresh_token).toBeTruthy();

    // Worker B starts refreshing the same refresh token while A's refresh is
    // still unanswered; A's answer is released once B has found A's claim.
    // A reads the claim to take it and again to mark it dispatched before it
    // sends; B's attempt to take it is the third read.
    const b = worker(fixture, records);
    const release = fixture.holdRefreshes();
    let claimReads = 0;
    records.onGet = (key) => {
      if (key.endsWith(":refresh-claim") && ++claimReads === 3) release();
    };
    const first = auth(a, { serverUrl: fixture.resource, fetchFn: a.coordinateFetch() });
    await fixture.firstRefresh;
    const results = await Promise.all([
      first,
      auth(b, { serverUrl: fixture.resource, fetchFn: b.coordinateFetch() }),
    ]);
    records.onGet = undefined;

    expect(results).toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(fixture.refreshTokensPresented).toEqual([issued.refresh_token]);
    const current = (await a.tokens())!;
    await expect(b.tokens()).resolves.toEqual(current);
    expect(current.refresh_token).toBeTruthy();
    expect(current.refresh_token).not.toBe(issued.refresh_token);
    await expect(fixture.server.oauth.verifyAccessToken(current.access_token)).resolves.toMatchObject({
      clientId: fixture.server.oauth.clientId,
    });

    // The worker whose refresh lost calls the MCP server with the current tokens
    // and spends no further rotation.
    const clientB = createMcpFnClient({
      target: streamableHttpTarget(fixture.resource, { authProvider: b }),
    });
    try {
      await clientB.connect();
      await expect(clientB.tools.call("identity")).resolves.toMatchObject({
        structuredContent: { ok: true },
      });
    } finally {
      await clientB.close();
    }
    expect(fixture.refreshTokensPresented).toHaveLength(1);
  });
  it("uses exactly one rotation when a refresh on the same worker starts before the first one's tokens are saved (unversioned store)", async () => {
    const fixture = await setup();
    const records = sharedRecords(false);
    let callback: URL | undefined;
    const provider = worker(fixture, records, {
      openAuthorization: async (url) => { callback = await approve(url); },
    });
    await provider.saveClientInformation({ client_id: fixture.server.oauth.clientId });
    await expect(auth(provider, { serverUrl: fixture.resource })).resolves.toBe("REDIRECT");
    await provider.validateAuthorizationState(callback!.searchParams.get("state")!);
    await expect(auth(provider, {
      serverUrl: fixture.resource,
      authorizationCode: callback!.searchParams.get("code")!,
    })).resolves.toBe("AUTHORIZED");
    const issued = (await provider.tokens())!;
    expect(issued.refresh_token).toBeTruthy();

    // The first refresh has its rotation in hand; while its save is held, a
    // second refresh on the same worker reads the refresh token the server
    // has just consumed and sends its token request.
    let second: Promise<string> | undefined;
    let secondSent!: () => void;
    const secondSending = new Promise<void>((resolve) => { secondSent = resolve; });
    const coordinated = provider.coordinateFetch();
    const secondFetch: typeof coordinated = (url, init) => {
      if (init?.body instanceof URLSearchParams && init.body.get("grant_type") === "refresh_token") secondSent();
      return coordinated(url, init);
    };
    records.onPut = async (key) => {
      if (!key.endsWith(":tokens") || second) return;
      second = auth(provider, { serverUrl: fixture.resource, fetchFn: secondFetch });
      await Promise.race([secondSending, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    };
    const first = await auth(provider, { serverUrl: fixture.resource, fetchFn: coordinated });
    expect(second).toBeDefined();
    const results = [first, await second!];
    records.onPut = undefined;

    expect(results).toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect(fixture.refreshTokensPresented).toEqual([issued.refresh_token]);
    const current = (await provider.tokens())!;
    expect(current.refresh_token).toBeTruthy();
    expect(current.refresh_token).not.toBe(issued.refresh_token);
    await expect(fixture.server.oauth.verifyAccessToken(current.access_token)).resolves.toMatchObject({
      clientId: fixture.server.oauth.clientId,
    });
  });

  it("ends a callback whose token body stalls in the provider's coordinated fetch when its target closes, then completes the next", async () => {
    const fixture = await setup();
    const records = sharedRecords(true);
    const callbacks: URL[] = [];
    const provider = worker(fixture, records, {
      openAuthorization: async (url) => { callbacks.push(await approve(url)); },
    });
    await provider.saveClientInformation({ client_id: fixture.server.oauth.clientId });
    for (let index = 0; index < 2; index += 1) {
      const client = createMcpFnClient({ target: streamableHttpTarget(fixture.resource, { authProvider: provider }) });
      await expect(client.connect()).rejects.toMatchObject({ code: "MCPFN_AUTHORIZATION_REQUIRED" });
      await client.close();
    }
    expect(callbacks).toHaveLength(2);
    const context = { requestId: "test", signal: new AbortController().signal, diagnostic: async () => undefined };
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let tokenRequested!: () => void;
    const requested = new Promise<void>((resolve) => { tokenRequested = resolve; });
    const stalled = await streamableHttpTarget(fixture.resource, {
      authProvider: provider,
      // The token endpoint answers at once; its body arrives only later, whatever the abort.
      fetch: async (input, init) => {
        const response = await fetch(input, { ...init, signal: undefined });
        if (!String(input).endsWith("/token")) return response;
        tokenRequested();
        const text = await response.text();
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            await released;
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        }), { status: response.status, headers: response.headers });
      },
    }).open(context);
    const first = stalled.finishAuthorization!(
      callbacks[0].searchParams.get("code")!,
      callbacks[0].searchParams.get("state")!,
    );
    first.catch(() => undefined);
    await requested;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await stalled.close?.();
    await expect(first).rejects.toMatchObject({ code: "MCPFN_TARGET_CLOSED" });
    // The provider's next callback runs and stores its tokens.
    const next = await streamableHttpTarget(fixture.resource, { authProvider: provider }).open(context);
    try {
      await expect(next.finishAuthorization!(
        callbacks[1].searchParams.get("code")!,
        callbacks[1].searchParams.get("state")!,
      )).resolves.toBeUndefined();
      const stored = await worker(fixture, records).tokens();
      expect(stored?.access_token).toEqual(expect.any(String));
      // The closed callback's late body never replaces them.
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await expect(worker(fixture, records).tokens()).resolves.toEqual(stored);
    } finally {
      await next.close?.();
    }
  });
});
