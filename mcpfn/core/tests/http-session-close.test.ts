import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  McpFnRegistry,
  createMcpFnServer,
  type McpFnServer,
  type McpFnWebStandardHandlerOptions,
} from "../src/index.js";

// MCP-NEW-06 with a fake transport, so each test decides when a transport
// reports its closure. The same paths run on the SDK transport in
// http-session-security.test.ts.

const fake = vi.hoisted(() => ({
  dispatched: [] as string[],
  // Teardowns that ran, not close() calls: like the SDK, a repeat does nothing.
  tornDown: [] as (string | undefined)[],
  closeStarted: undefined as (() => void) | undefined,
  closeGate: undefined as Promise<void> | undefined,
}));

vi.mock("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js", () => ({
  WebStandardStreamableHTTPServerTransport: class {
    sessionId?: string;
    onclose?: () => void;
    private closed = false;
    constructor(private readonly options: {
      sessionIdGenerator: () => string;
      onsessioninitialized?: (id: string) => Promise<void>;
      onsessionclosed?: (id: string) => Promise<void>;
    }) {}
    async start() {}
    async send() {}
    async close() {
      if (this.closed) return;
      this.closed = true;
      fake.tornDown.push(this.sessionId);
      fake.closeStarted?.();
      await fake.closeGate;
      this.onclose?.();
    }
    async handleRequest(request: Request) {
      fake.dispatched.push(request.method);
      if (request.method === "DELETE") {
        await this.options.onsessionclosed?.(this.sessionId!);
        await this.close();
      } else if (!this.sessionId) {
        this.sessionId = this.options.sessionIdGenerator();
        await this.options.onsessioninitialized?.(this.sessionId);
      }
      return new Response(null, { status: 200, headers: { "mcp-session-id": this.sessionId! } });
    }
  },
}));

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function setup(options: McpFnWebStandardHandlerOptions<undefined> = {}) {
  const server = createMcpFnServer({ info: { name: "session-close", version: "1.0.0" }, registry: new McpFnRegistry() });
  const children: McpFnServer<undefined>[] = [];
  const childClosed = vi.fn();
  const protocolClosed = vi.fn();
  const onClosed = vi.fn();
  let next = 0;
  const handler = await server.createWebStandardHandler({
    maxSessions: 1,
    sessionIdGenerator: () => `session-${++next}`,
    onsessionclosed: onClosed,
    // A host can wrap close() to release what it holds for the session.
    configureRequestServer: (child) => {
      const index = children.push(child);
      const closeProtocol = child.protocol.close.bind(child.protocol);
      child.protocol.close = async () => {
        protocolClosed(index);
        await closeProtocol();
      };
      const close = child.close.bind(child);
      child.close = async () => {
        childClosed(index);
        await close();
      };
    },
    ...options,
  });
  const send = (method: string, sessionId?: string) => handler(new Request("http://127.0.0.1:8080/mcp", {
    method,
    headers: sessionId ? { "mcp-session-id": sessionId } : {},
  }));
  return { server, children, childClosed, protocolClosed, onClosed, send };
}
type Context = Awaited<ReturnType<typeof setup>>;

describe("HTTP session close with a fake transport (MCP-NEW-06)", () => {
  beforeEach(() => {
    fake.dispatched.length = 0;
    fake.tornDown.length = 0;
    fake.closeStarted = undefined;
    fake.closeGate = undefined;
  });
  afterEach(() => { vi.restoreAllMocks(); });

  async function expectClosedOnce({ send, onClosed }: Context) {
    fake.dispatched.length = 0;
    expect((await send("POST", "session-1")).status).toBe(404);
    expect((await send("DELETE", "session-1")).status).toBe(404);
    expect(fake.dispatched).toEqual([]);
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledExactlyOnceWith("session-1"));
    expect(fake.tornDown).toEqual(["session-1"]);
    const fresh = await send("POST");
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("mcp-session-id")).toBe("session-2");
    expect((await send("POST", "session-2")).status).toBe(200);
    expect(onClosed).toHaveBeenCalledTimes(1);
  }

  it.each<[string, (context: Context) => Promise<unknown>]>([
    ["the parent server", ({ server }) => server.close()],
    ["the request server", ({ children }) => children[0]!.close()],
    ["the request server's protocol", ({ children }) => children[0]!.protocol.close()],
    ["DELETE", ({ send }) => send("DELETE", "session-1")],
  ])("closes the request server once when closed by %s", async (_path, close) => {
    const context = await setup();
    expect((await context.send("POST")).status).toBe(200);
    await close(context);
    await expectClosedOnce(context);
    expect(context.childClosed.mock.calls).toEqual([[1]]);
  });

  it("drops the route before the transport reports the closure", async () => {
    const context = await setup();
    await context.send("POST");
    const gate = signal();
    fake.closeGate = gate.promise;
    fake.dispatched.length = 0;
    const closing = context.children[0]!.close();
    expect((await context.send("POST", "session-1")).status).toBe(404);
    expect(fake.dispatched).toEqual([]);
    expect(context.onClosed).not.toHaveBeenCalled();
    gate.resolve();
    await closing;
    await expectClosedOnce(context);
  });

  it("cleans up once when server closes overlap a DELETE teardown", async () => {
    const context = await setup();
    await context.send("POST");
    const gate = signal();
    const started = signal();
    fake.closeGate = gate.promise;
    fake.closeStarted = started.resolve;
    const removing = context.send("DELETE", "session-1");
    await started.promise;
    expect(context.onClosed).not.toHaveBeenCalled();
    const closing = Promise.all([context.server.close(), context.children[0]!.close()]);
    gate.resolve();
    expect((await removing).status).toBe(200);
    await closing;
    // DELETE's close and the direct one above share a single server teardown.
    expect(context.childClosed.mock.calls).toEqual([[1], [1]]);
    expect(context.protocolClosed.mock.calls).toEqual([[1]]);
    await expectClosedOnce(context);
  });

  it("releases the handler's session state from a closed request server", async () => {
    const { children, send } = await setup();
    await send("POST");
    const [child] = children;
    expect(child).toHaveProperty("closeSession", expect.any(Function));
    await child!.close();
    await vi.waitFor(() => expect(child).toHaveProperty("closeSession", undefined));
    await child!.close();
    expect(fake.tornDown).toEqual(["session-1"]);
  });

  it("does not retain a closed session through a timer its cleanup hook started", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    let timer: ReturnType<typeof setInterval> | undefined;
    let closedServer: WeakRef<McpFnServer<undefined>> | undefined;
    const { send } = await setup({
      configureRequestServer: (child) => { closedServer = new WeakRef(child); },
      onsessionclosed: () => { timer = setInterval(() => undefined, 60_000); },
    });
    try {
      await send("POST");
      expect((await send("DELETE", "session-1")).status).toBe(200);
      expect(timer).toBeDefined();
      await vi.waitFor(() => {
        collect();
        // Compare first: a failed expect() would itself hold on to the server.
        expect(closedServer!.deref() === undefined).toBe(true);
      }, { timeout: 4_000 });
    } finally {
      clearInterval(timer);
    }
  });

  it("frees the session's slot before a request server's close resolves", async () => {
    const cleanup = signal();
    const cleanupStarted = signal();
    const onsessionclosed = vi.fn(async () => {
      cleanupStarted.resolve();
      await cleanup.promise;
      throw new Error("test cleanup failure");
    });
    const { children, send } = await setup({ onsessionclosed });
    await send("POST");
    const closing = children[0]!.close();
    await cleanupStarted.promise;
    expect((await send("POST")).status).toBe(503);
    cleanup.resolve();
    // A failing hook does not fail the close, as when the parent closes.
    await closing;
    expect((await send("POST")).status).toBe(200);
    expect(onsessionclosed).toHaveBeenCalledTimes(1);
  });

  it("settles a DELETE when the host's close() wrapper closes the server twice", async () => {
    const context = await setup({
      configureRequestServer: (child) => {
        const close = child.close.bind(child);
        child.close = async () => {
          await close();
          await close();
        };
      },
    });
    await context.send("POST");
    expect((await context.send("DELETE", "session-1")).status).toBe(200);
    await expectClosedOnce(context);
  });

  it("makes parent and direct closes wait for the cleanup of a session that is closing", async () => {
    const cleanup = signal();
    const cleanupStarted = signal();
    const onsessionclosed = vi.fn(async () => {
      cleanupStarted.resolve();
      await cleanup.promise;
    });
    const { server, children, send } = await setup({ onsessionclosed });
    await send("POST");
    let childClosed = false;
    const childClosing = children[0]!.close().then(() => { childClosed = true; });
    let parentClosed = false;
    const parentClosing = server.close().then(() => { parentClosed = true; });
    await cleanupStarted.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(childClosed).toBe(false);
    expect(parentClosed).toBe(false);
    cleanup.resolve();
    await Promise.all([childClosing, parentClosing]);
    expect(onsessionclosed).toHaveBeenCalledTimes(1);
  });

  it.each(["server teardown", "cleanup hook"])("makes a direct close during a DELETE's %s wait for the slot", async (stage) => {
    const teardown = signal();
    const teardownStarted = signal();
    const cleanup = signal();
    const cleanupStarted = signal();
    const { children, send, protocolClosed } = await setup({
      onsessionclosed: async () => {
        cleanupStarted.resolve();
        await cleanup.promise;
      },
    });
    await send("POST");
    fake.closeGate = teardown.promise;
    fake.closeStarted = teardownStarted.resolve;
    const removing = send("DELETE", "session-1");
    await teardownStarted.promise;
    if (stage === "cleanup hook") {
      teardown.resolve();
      await cleanupStarted.promise;
    }
    let childClosed = false;
    const childClosing = children[0]!.close().then(() => { childClosed = true; });
    teardown.resolve();
    await cleanupStarted.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(childClosed).toBe(false);
    expect((await send("POST")).status).toBe(503);
    cleanup.resolve();
    await childClosing;
    expect((await send("POST")).status).toBe(200);
    expect((await removing).status).toBe(200);
    expect(protocolClosed.mock.calls).toEqual([[1]]);
  });

  it.each(["DELETE", "a direct close"])("lets the cleanup hook close its own session server after %s", async (path) => {
    const onsessionclosed = vi.fn(async () => {
      await Promise.resolve();
      await children[0]!.close();
    });
    const { children, send } = await setup({ onsessionclosed });
    await send("POST");
    if (path === "DELETE") expect((await send("DELETE", "session-1")).status).toBe(200);
    else await children[0]!.close();
    expect(onsessionclosed).toHaveBeenCalledTimes(1);
    expect((await send("POST")).status).toBe(200);
  });

  it("lets the cleanup hook close the parent while a parent close waits for it", async () => {
    const onsessionclosed = vi.fn(async () => { await server.close(); });
    const { server, children, send } = await setup({ onsessionclosed });
    await send("POST");
    await Promise.all([children[0]!.close(), server.close()]);
    expect(onsessionclosed).toHaveBeenCalledTimes(1);
  });
});
