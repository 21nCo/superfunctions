import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpFnRegistry, createMcpFnServer, structuredResult } from "@mcpfn/core";

import {
  createMcpFnClient,
  stdioTarget as deprecatedStdioTarget,
  streamableHttpTarget,
  transportTarget,
} from "../src/index.js";
import { stdioTarget } from "../src/stdio.js";

describe("McpFn first-class transports", () => {
  const closeables: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of closeables.splice(0).reverse()) await close();
  });

  const stdioFixture = fileURLToPath(new URL("./fixtures/stdio-server.mjs", import.meta.url));

  it("runs a real stdio child-process round trip through @mcpfn/client/stdio", async () => {
    const client = createMcpFnClient({
      target: stdioTarget({ command: process.execPath, args: [stdioFixture] }),
    });
    closeables.push(() => client.close());
    await client.connect();
    await expect(client.tools.call("echo", { transport: "stdio" })).resolves.toMatchObject({
      structuredContent: { transport: "stdio" },
    });
  }, 15_000);

  it("keeps the deprecated main-entry stdioTarget working on Node.js", async () => {
    const options = { command: process.execPath, args: [stdioFixture], cwd: process.cwd() };
    const target = deprecatedStdioTarget(options);
    expect(target.describe()).toEqual(stdioTarget(options).describe());
    expect(() => deprecatedStdioTarget({ command: " " })).toThrow(
      "McpFn stdio target command is required",
    );
    const client = createMcpFnClient({ target });
    closeables.push(() => client.close());
    await client.connect();
    await expect(client.tools.call("echo", { transport: "compat" })).resolves.toMatchObject({
      structuredContent: { transport: "compat" },
    });
  }, 15_000);

  it("runs a real Streamable HTTP round trip", async () => {
    const mcp = createMcpFnServer({
      info: { name: "mcpfn-http-fixture", version: "1.0.0" },
      registry: new McpFnRegistry().register({
        name: "echo",
        description: "Echo an input over HTTP.",
        inputSchema: { type: "object" },
        handler: async (input) => structuredResult(input),
      }),
    });
    const handler = await mcp.createWebStandardHandler({ enableJsonResponse: true });
    const httpServer = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const webResponse = await handler(new Request(url, {
        method: request.method,
        headers: new Headers(
          Object.entries(request.headers).flatMap(([key, value]) =>
            Array.isArray(value)
              ? value.map((entry) => [key, entry] as [string, string])
              : value === undefined
                ? []
                : [[key, value] as [string, string]],
          ),
        ),
        ...(body.length ? { body } : {}),
      }));
      response.writeHead(webResponse.status, Object.fromEntries(webResponse.headers));
      response.end(Buffer.from(await webResponse.arrayBuffer()));
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", resolve);
    });
    closeables.push(async () => {
      await mcp.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });
    const address = httpServer.address() as AddressInfo;
    const client = createMcpFnClient({
      target: streamableHttpTarget(`http://127.0.0.1:${address.port}/mcp`),
    });
    closeables.push(() => client.close());
    await client.connect();
    await expect(client.tools.call("echo", { transport: "http" })).resolves.toMatchObject({
      structuredContent: { transport: "http" },
    });
  }, 15_000);

  it("abandons pending OAuth material only for the callback that took it", async () => {
    const invalidatePendingAuthorization = vi.fn(async (_state?: string) => undefined);
    let taken = false;
    const provider: OAuthClientProvider & {
      validateAuthorizationState(state: string | undefined): Promise<void>;
      invalidatePendingAuthorization(state?: string): Promise<void>;
    } = {
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => ({ client_id: "client" }),
      tokens: async () => undefined,
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      // The first callback takes the authorization; a retried one finds it gone.
      validateAuthorizationState: async () => {
        if (taken) throw new Error("state mismatch");
        taken = true;
      },
      invalidatePendingAuthorization,
    };
    const target = streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch: async () => new Response("unavailable", { status: 503 }),
    });
    const handle = await target.open({
      requestId: "test",
      signal: new AbortController().signal,
      diagnostic: async () => undefined,
    });
    const [first, retried] = await Promise.allSettled([
      handle.finishAuthorization!("code", "test-state"),
      handle.finishAuthorization!("code", "test-state"),
    ]);
    // The exchange of the callback that took the authorization failed: it abandons it.
    expect(first.status).toBe("rejected");
    expect(retried).toMatchObject({ status: "rejected", reason: { message: "state mismatch" } });
    expect(invalidatePendingAuthorization.mock.calls).toEqual([["test-state"]]);
    await handle.close?.();
  });

  it("runs callbacks one at a time across every target sharing an auth provider", async () => {
    const events: string[] = [];
    const provider: OAuthClientProvider & {
      validateAuthorizationState(state: string | undefined): Promise<void>;
      invalidatePendingAuthorization(state?: string): Promise<void>;
    } = {
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => ({ client_id: "client" }),
      tokens: async () => undefined,
      saveTokens: async () => undefined,
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      validateAuthorizationState: async (state) => {
        events.push(`validate:${state}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
      invalidatePendingAuthorization: async (state) => { events.push(`abandon:${state}`); },
    };
    const open = () => streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch: async () => new Response("unavailable", { status: 503 }),
    }).open({
      requestId: "test",
      signal: new AbortController().signal,
      diagnostic: async () => undefined,
    });
    const [a, b] = await Promise.all([open(), open()]);
    await Promise.allSettled([
      a.finishAuthorization!("code-a", "test-state-a"),
      b.finishAuthorization!("code-b", "test-state-b"),
    ]);
    // Each callback validates and exchanges before the other validates.
    expect(events).toEqual([
      "validate:test-state-a",
      "abandon:test-state-a",
      "validate:test-state-b",
      "abandon:test-state-b",
    ]);
    await a.close?.();
    await b.close?.();
  });

  it("exchanges a callback's code through the flow's own provider, and only while that callback runs", async () => {
    const presented: string[] = [];
    // Frozen, as a plain SDK provider may be: its methods are non-configurable.
    const provider: OAuthClientProvider & {
      validateAuthorizationState(state: string | undefined): Promise<void>;
      authorizationProvider(state?: string): OAuthClientProvider | undefined;
    } = Object.freeze({
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => ({ client_id: "test-session-client" }),
      tokens: async () => undefined,
      saveTokens: async () => undefined,
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      validateAuthorizationState: async () => undefined,
      // Only the flow of "test-state-a" bound a registration of its own.
      authorizationProvider: (state) => state === "test-state-a"
        ? { ...provider, clientInformation: async () => ({ client_id: "test-flow-client" }) }
        : undefined,
    });
    const handle = await streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch: async (_url, init) => {
        const grant = init?.body instanceof URLSearchParams ? init.body : undefined;
        if (!grant?.get("grant_type")) return new Response("not found", { status: 404 });
        presented.push(grant.get("client_id")!);
        return new Response(JSON.stringify({ error: "server_error" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      },
    }).open({
      requestId: "test",
      signal: new AbortController().signal,
      diagnostic: async () => undefined,
    });
    await expect(handle.finishAuthorization!("test-code-a", "test-state-a")).rejects.toThrow();
    await expect(handle.finishAuthorization!("test-code-b", "test-state-b")).rejects.toThrow();
    expect(presented).toEqual(["test-flow-client", "test-session-client"]);
    await handle.close?.();
  });

  it("keeps the transport's other requests on the shared provider while a callback's exchange uses the flow's", async () => {
    const reads: string[] = [];
    const presented: string[] = [];
    let reached!: () => void;
    const atExchange = new Promise<void>((resolve) => { reached = resolve; });
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let flowReads = 0;
    const provider: OAuthClientProvider & {
      validateAuthorizationState(state: string | undefined): Promise<void>;
      authorizationProvider(state?: string): OAuthClientProvider | undefined;
    } = {
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => {
        reads.push("test-session-client");
        return { client_id: "test-session-client" };
      },
      tokens: async () => undefined,
      saveTokens: async () => undefined,
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      validateAuthorizationState: async () => undefined,
      authorizationProvider: () => ({
        ...provider,
        clientInformation: async () => {
          reads.push("test-flow-client");
          // The callback's exchange pauses after its first registration read.
          if (flowReads++ === 0) {
            reached();
            await paused;
          }
          return { client_id: "test-flow-client" };
        },
      }),
    };
    const handle = await streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch: async (url, init) => {
        const grant = init?.body instanceof URLSearchParams ? init.body : undefined;
        if (grant?.get("grant_type")) {
          presented.push(grant.get("client_id")!);
          return new Response(JSON.stringify({ error: "server_error" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        if (String(url) === "https://mcp.example.com/mcp") return new Response("unauthorized", { status: 401 });
        return new Response("not found", { status: 404 });
      },
    }).open({
      requestId: "test",
      signal: new AbortController().signal,
      diagnostic: async () => undefined,
    });
    const callback = handle.finishAuthorization!("test-code-a", "test-state-a");
    await atExchange;
    // A concurrent request's 401 reads the session's registration, not the flow's.
    await expect(handle.transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow();
    expect(reads).toEqual(["test-flow-client", "test-session-client"]);
    resume();
    await expect(callback).rejects.toThrow();
    expect(presented).toEqual(["test-flow-client"]);
    await handle.close?.();
  });

  it("ends a stalled callback when its target closes, keeping callbacks on the provider one at a time", async () => {
    const events: string[] = [];
    const provider: OAuthClientProvider & {
      validateAuthorizationState(state: string | undefined): Promise<void>;
      invalidatePendingAuthorization(state?: string): Promise<void>;
    } = {
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => ({ client_id: "client" }),
      tokens: async () => undefined,
      saveTokens: async () => { events.push("save"); },
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      validateAuthorizationState: async (state) => { events.push(`validate:${state}`); },
      invalidatePendingAuthorization: async (state) => { events.push(`abandon:${state}`); },
    };
    const open = (fetch: FetchLike) => streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch,
    }).open({
      requestId: "test",
      signal: new AbortController().signal,
      diagnostic: async () => undefined,
    });
    // The first target's server answers only after its target closed, and ignores the abort.
    let answer!: () => void;
    const late = new Promise<void>((resolve) => { answer = resolve; });
    let aborted = false;
    const stalled = await open(async (_input, init) => {
      init?.signal?.addEventListener("abort", () => { aborted = true; });
      await late;
      return new Response("unavailable", { status: 503 });
    });
    const queued = await open(async () => new Response("unavailable", { status: 503 }));
    const other = await open(async () => new Response("unavailable", { status: 503 }));
    const first = stalled.finishAuthorization!("code-a", "test-state-a");
    const second = queued.finishAuthorization!("code-b", "test-state-b");
    const third = other.finishAuthorization!("code-c", "test-state-c");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await queued.close?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The next callbacks still wait for the one in progress.
    expect(events).toEqual(["validate:test-state-a"]);
    await stalled.close?.();
    await expect(first).rejects.toMatchObject({ code: "MCPFN_TARGET_CLOSED" });
    // The close also aborts the request, so one not sent yet is never sent.
    expect(aborted).toBe(true);
    // A queued callback whose target closed never takes its state.
    await expect(second).rejects.toMatchObject({ code: "MCPFN_TARGET_CLOSED" });
    await expect(third).rejects.toBeDefined();
    answer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The closed callback ended before the next one validated, and its late answer was not applied.
    expect(events).toEqual([
      "validate:test-state-a",
      "abandon:test-state-a",
      "validate:test-state-c",
      "abandon:test-state-c",
    ]);
    await other.close?.();
  });

  it("ends a callback whose token response body stalls when its target closes, and never applies that body", async () => {
    const events: string[] = [];
    const provider: OAuthClientProvider & {
      validateAuthorizationState(state: string | undefined): Promise<void>;
      invalidatePendingAuthorization(state?: string): Promise<void>;
    } = {
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => ({ client_id: "client" }),
      tokens: async () => undefined,
      saveTokens: async () => { events.push("save"); },
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      validateAuthorizationState: async (state) => { events.push(`validate:${state}`); },
      invalidatePendingAuthorization: async (state) => { events.push(`abandon:${state}`); },
    };
    const open = (fetch: FetchLike) => streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch,
    }).open({
      requestId: "test",
      signal: new AbortController().signal,
      diagnostic: async () => undefined,
    });
    // The token endpoint answers at once, but its body (which ignores the abort) arrives only later.
    let finishBody!: () => void;
    let cancelled = false;
    let tokenRequested!: () => void;
    const requested = new Promise<void>((resolve) => { tokenRequested = resolve; });
    let tokenSignal: AbortSignal | undefined;
    const stalled = await open(async (input, init) => {
      if (!String(input).endsWith("/token")) return new Response("not found", { status: 404 });
      tokenSignal = init?.signal ?? undefined;
      tokenRequested();
      const body = new ReadableStream<Uint8Array>({
        cancel() { cancelled = true; },
        start(controller) {
          finishBody = () => {
            if (cancelled) return;
            controller.enqueue(new TextEncoder().encode(JSON.stringify({
              access_token: "test-late-access-token",
              token_type: "Bearer",
            })));
            controller.close();
          };
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    });
    const other = await open(async () => new Response("unavailable", { status: 503 }));
    const first = stalled.finishAuthorization!("code-a", "test-state-a");
    const second = other.finishAuthorization!("code-b", "test-state-b");
    await requested;
    // The response's headers have arrived; only its body is outstanding.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await stalled.close?.();
    await expect(first).rejects.toMatchObject({ code: "MCPFN_TARGET_CLOSED" });
    await expect(second).rejects.toBeDefined();
    // The close cancelled the body and aborted its request; a server that sends it anyway is not read.
    expect(cancelled).toBe(true);
    expect(tokenSignal?.aborted).toBe(true);
    finishBody();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual([
      "validate:test-state-a",
      "abandon:test-state-a",
      "validate:test-state-b",
      "abandon:test-state-b",
    ]);
    await other.close?.();
  });

  it("ends a callback whose response cancel waits for the abort when its target closes, then runs the next", async () => {
    const events: string[] = [];
    const provider: OAuthClientProvider & {
      validateAuthorizationState(state: string | undefined): Promise<void>;
      invalidatePendingAuthorization(state?: string): Promise<void>;
    } = {
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => ({ client_id: "client" }),
      tokens: async () => undefined,
      saveTokens: async () => { events.push("save"); },
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      validateAuthorizationState: async (state) => { events.push(`validate:${state}`); },
      invalidatePendingAuthorization: async (state) => { events.push(`abandon:${state}`); },
    };
    const context = { requestId: "test", signal: new AbortController().signal, diagnostic: async () => undefined };
    let cancelling!: () => void;
    const cancelStarted = new Promise<void>((resolve) => { cancelling = resolve; });
    // The SDK cancels a failed discovery response's body; this source's cancel settles only on the request abort.
    const stalled = await streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch: async (_input, init) => new Response(new ReadableStream<Uint8Array>({
        cancel: () => {
          cancelling();
          return new Promise<void>((resolve) => init?.signal?.addEventListener("abort", () => resolve()));
        },
      }), { status: 404 }),
    }).open(context);
    const other = await streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch: async () => new Response("unavailable", { status: 503 }),
    }).open(context);
    const first = stalled.finishAuthorization!("code-a", "test-state-a");
    const second = other.finishAuthorization!("code-b", "test-state-b");
    first.catch(() => undefined);
    await cancelStarted;
    await stalled.close?.();
    await expect(first).rejects.toMatchObject({ code: "MCPFN_TARGET_CLOSED" });
    await expect(second).rejects.toBeDefined();
    expect(events).toEqual([
      "validate:test-state-a",
      "abandon:test-state-a",
      "validate:test-state-b",
      "abandon:test-state-b",
    ]);
    await other.close?.();
  });

  it("ends a request made during a callback when its caller aborts, whatever its body does", async () => {
    let tokenRequested!: () => void;
    const requested = new Promise<void>((resolve) => { tokenRequested = resolve; });
    const target = await streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: {
        redirectUrl: "https://client.example.com/callback",
        clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
        clientInformation: async () => ({ client_id: "client" }),
        tokens: async () => undefined,
        saveTokens: async () => undefined,
        redirectToAuthorization: async () => undefined,
        saveCodeVerifier: async () => undefined,
        codeVerifier: async () => "v".repeat(43),
      },
      fetch: async (input) => {
        if (String(input).endsWith("/token")) {
          tokenRequested();
          return new Promise<Response>(() => undefined);
        }
        if (String(input) !== "https://mcp.example.com/mcp") return new Response("not found", { status: 404 });
        // Its body ignores the abort and never arrives.
        return new Response(new ReadableStream<Uint8Array>(), { status: 200 });
      },
    }).open({ requestId: "test", signal: new AbortController().signal, diagnostic: async () => undefined });
    const callback = target.finishAuthorization!("code", "test-state");
    callback.catch(() => undefined);
    await requested;
    // A transport request while the callback runs, with the caller's own signal.
    const caller = new AbortController();
    const send = (target.transport as unknown as { _fetch: FetchLike })._fetch;
    const read = send("https://mcp.example.com/mcp", { method: "POST", signal: caller.signal })
      .then((response) => response.text());
    read.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    caller.abort(Object.assign(new Error("test caller abort"), { code: "TEST_CALLER_ABORT" }));
    await expect(read).rejects.toMatchObject({ code: "TEST_CALLER_ABORT" });
    await target.close?.();
    await expect(callback).rejects.toMatchObject({ code: "MCPFN_TARGET_CLOSED" });
  });

  it("ends a callback whose target closes as its token response headers arrive", async () => {
    const provider: OAuthClientProvider & { validateAuthorizationState(state: string | undefined): Promise<void> } = {
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => ({ client_id: "client" }),
      tokens: async () => undefined,
      saveTokens: async () => { throw new Error("a closed callback stored tokens"); },
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      validateAuthorizationState: async () => undefined,
    };
    // The close lands a few microtasks after the response resolves, covering the
    // handoff from the headers to the body, whose stream ignores the abort.
    for (let hops = 0; hops < 8; hops += 1) {
      let close: (() => unknown) | undefined;
      const target = await streamableHttpTarget("https://mcp.example.com/mcp", {
        authProvider: provider,
        fetch: async (input) => {
          if (!String(input).endsWith("/token")) return new Response("not found", { status: 404 });
          let tick: Promise<void> = Promise.resolve();
          for (let hop = 0; hop < hops; hop += 1) tick = tick.then(() => undefined);
          void tick.then(() => close?.());
          return new Response(new ReadableStream<Uint8Array>(), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }).open({ requestId: "test", signal: new AbortController().signal, diagnostic: async () => undefined });
      close = () => target.close?.();
      const settled = await Promise.race([
        target.finishAuthorization!("code", "test-state").then(() => "resolved", (error: { code?: string }) => error.code),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 1_000)),
      ]);
      expect(settled, `close after ${hops} microtasks`).toBe("MCPFN_TARGET_CLOSED");
    }
  });

  it("ends a callback whose fetch closes its own target and never settles", async () => {
    const events: string[] = [];
    const provider: OAuthClientProvider & { validateAuthorizationState(state: string | undefined): Promise<void> } = {
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => ({ client_id: "client" }),
      tokens: async () => undefined,
      saveTokens: async () => undefined,
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      validateAuthorizationState: async (state) => { events.push(`validate:${state}`); },
    };
    const context = { requestId: "test", signal: new AbortController().signal, diagnostic: async () => undefined };
    let close: (() => unknown) | undefined;
    const closing = await streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch: () => {
        void close?.();
        return new Promise<Response>(() => undefined);
      },
    }).open(context);
    close = () => closing.close?.();
    const other = await streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch: async () => new Response("unavailable", { status: 503 }),
    }).open(context);
    const first = closing.finishAuthorization!("code-a", "test-state-a");
    const second = other.finishAuthorization!("code-b", "test-state-b");
    await expect(first).rejects.toMatchObject({ code: "MCPFN_TARGET_CLOSED" });
    await expect(second).rejects.toBeDefined();
    expect(events).toEqual(["validate:test-state-a", "validate:test-state-b"]);
    await other.close?.();
  });

  it("sends HTTP requests through the auth provider's coordinated fetch", async () => {
    const sent: string[] = [];
    const base = vi.fn(async () => new Response(null, { status: 202 }));
    const coordinateFetch = vi.fn((fetchFn?: typeof base) => async (url: string | URL, init?: RequestInit) => {
      sent.push(String(url));
      return fetchFn!(url, init);
    });
    const provider: OAuthClientProvider & { coordinateFetch: typeof coordinateFetch } = {
      redirectUrl: "https://client.example.com/callback",
      clientMetadata: { redirect_uris: ["https://client.example.com/callback"] },
      clientInformation: async () => ({ client_id: "client" }),
      tokens: async () => ({ access_token: "test-access-token", token_type: "Bearer" }),
      saveTokens: async () => undefined,
      redirectToAuthorization: async () => undefined,
      saveCodeVerifier: async () => undefined,
      codeVerifier: async () => "v".repeat(43),
      coordinateFetch,
    };
    const target = streamableHttpTarget("https://mcp.example.com/mcp", {
      authProvider: provider,
      fetch: base,
    });
    const handle = await target.open({
      requestId: "test",
      signal: new AbortController().signal,
      diagnostic: async () => undefined,
    });
    await handle.transport.start();
    await handle.transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(coordinateFetch).toHaveBeenCalledWith(base);
    expect(sent).toEqual(["https://mcp.example.com/mcp"]);
    expect(base).toHaveBeenCalledOnce();
    await handle.close?.();
  });

  it("redacts HTTP descriptor userinfo and closes one-shot custom transports", async () => {
    const httpTarget = streamableHttpTarget(
      `https://test-user:test-password@mcp.example.com/mcp?${new URLSearchParams({ access_token: "test-token" })}#fragment`,
    );
    expect(httpTarget.describe()).toEqual({
      kind: "streamable-http",
      url: "https://mcp.example.com/mcp",
    });

    const close = vi.fn(async () => undefined);
    const transport = { close } as unknown as Transport;
    const handle = await transportTarget(transport).open({
      requestId: "test",
      signal: new AbortController().signal,
      diagnostic: async () => undefined,
    });
    await handle.close?.();
    expect(close).toHaveBeenCalledOnce();
  });
});
