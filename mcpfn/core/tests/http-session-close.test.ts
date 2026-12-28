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
  useSdk: false,
}));

vi.mock(import("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"), async (importOriginal) => {
  const { WebStandardStreamableHTTPServerTransport: SdkTransport } = await importOriginal();
  class FakeTransport {
    sessionId?: string;
    onclose?: () => void;
    private closed = false;
    constructor(private readonly options: ConstructorParameters<typeof SdkTransport>[0] = {}) {}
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
        this.sessionId = this.options.sessionIdGenerator!();
        await this.options.onsessioninitialized?.(this.sessionId);
      }
      return new Response(null, { status: 200, headers: { "mcp-session-id": this.sessionId! } });
    }
  }
  return {
    WebStandardStreamableHTTPServerTransport: new Proxy(SdkTransport, {
      construct(target, [options]) {
        return fake.useSdk ? new target(options) : new FakeTransport(options);
      },
    }),
  };
});

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Fails a hang in the test instead of at the runner's time limit.
function settled(work: Promise<unknown>) {
  return Promise.race([
    work.then(() => "settled"),
    new Promise((resolve) => setTimeout(resolve, 1_000, "hung")),
  ]);
}

// A host's protocol.close() wrapper that waits for the parent server's close.
function waitForParentClose(child: McpFnServer<undefined>, order: string, closeParent: () => Promise<void>) {
  const closeProtocol = child.protocol.close.bind(child.protocol);
  child.protocol.close = async () => {
    if (order === "after") await closeProtocol();
    await closeParent();
    if (order === "before") await closeProtocol();
  };
}

function sdkRequest(method: string, sessionId?: string) {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": "2025-11-25",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const body = method === "POST" ? JSON.stringify(sessionId ? { jsonrpc: "2.0", id: 1, method: "ping" } : {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "client", version: "1.0.0" } },
  }) : undefined;
  return new Request("http://127.0.0.1:8080/mcp", { method, headers, body });
}

function wrapProtocolClose(child: McpFnServer<undefined>, throws: boolean, failures: number) {
  const closeProtocol = child.protocol.close.bind(child.protocol);
  child.protocol.close = async () => {
    if (failures-- <= 0) await closeProtocol();
    else if (throws) throw new Error("test wrapper failure");
  };
}

async function setup(options: McpFnWebStandardHandlerOptions<undefined> = {}) {
  const server = createMcpFnServer({ info: { name: "session-close", version: "1.0.0" }, registry: new McpFnRegistry() });
  const children: McpFnServer<undefined>[] = [];
  const childClosed = vi.fn();
  const onClosed = vi.fn();
  let next = 0;
  const handler = await server.createWebStandardHandler({
    maxSessions: 1,
    sessionIdGenerator: () => `session-${++next}`,
    onsessionclosed: onClosed,
    // A host can wrap close() to release what it holds for the session.
    configureRequestServer: (child) => {
      const index = children.push(child);
      const close = child.close.bind(child);
      child.close = async () => {
        childClosed(index);
        await close();
      };
    },
    ...options,
  });
  const send = (method: string, sessionId?: string) => handler(fake.useSdk ? sdkRequest(method, sessionId) : new Request("http://127.0.0.1:8080/mcp", {
    method,
    headers: sessionId ? { "mcp-session-id": sessionId } : {},
  }));
  return { server, children, childClosed, onClosed, send };
}
type Context = Awaited<ReturnType<typeof setup>>;

describe("HTTP session close with a fake transport (MCP-NEW-06)", () => {
  beforeEach(() => {
    fake.dispatched.length = 0;
    fake.tornDown.length = 0;
    fake.closeStarted = undefined;
    fake.closeGate = undefined;
  });
  afterEach(() => {
    fake.useSdk = false;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function expectClosedOnce({ send, onClosed }: Context, tornDown = ["session-1"]) {
    fake.dispatched.length = 0;
    expect((await send("POST", "session-1")).status).toBe(404);
    expect((await send("DELETE", "session-1")).status).toBe(404);
    expect(fake.dispatched).toEqual([]);
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledExactlyOnceWith("session-1"));
    expect(fake.tornDown).toEqual(tornDown);
    const fresh = await send("POST");
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("mcp-session-id")).toBe("session-2");
    expect((await send("POST", "session-2")).status).toBe(200);
    expect(onClosed).toHaveBeenCalledTimes(1);
  }

  it.each<[string, number, (context: Context) => Promise<unknown>]>([
    ["the parent server", 1, ({ server }) => server.close()],
    ["the request server", 2, ({ children }) => children[0]!.close()],
    ["the request server's protocol", 1, ({ children }) => children[0]!.protocol.close()],
    ["DELETE", 1, ({ send }) => send("DELETE", "session-1")],
  ])("cleans the session up once when closed by %s", async (_path, childCloses, close) => {
    const context = await setup();
    expect((await context.send("POST")).status).toBe(200);
    await close(context);
    await expectClosedOnce(context);
    // The cleanup closes the session's server too, after a direct close again.
    expect(context.childClosed).toHaveBeenCalledTimes(childCloses);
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

  it.each([
    ["always throws", true, Infinity, ["session-1"]],
    ["throws once", true, 1, ["session-1"]],
    ["always returns without closing the transport", false, Infinity, ["session-1"]],
    ["returns once without closing the transport", false, 1, ["session-1"]],
  ])("ends the session after its own close when the host's protocol.close() wrapper %s", async (_how, throws, failures, tornDown) => {
    const context = await setup({
      configureRequestServer: (child) => {
        children.push(child);
        wrapProtocolClose(child, throws, failures);
      },
    });
    const { children } = context;
    await context.send("POST");
    const closing = children[0]!.close();
    if (throws) await expect(closing).rejects.toThrow("test wrapper failure");
    else await closing;
    // The one slot is free again and the hook ran once.
    await expectClosedOnce(context, tornDown);
  });

  it.each([true, false])("closes the idle session's transport even when the host wrapper skips it (throws: %s)", async (throws) => {
    vi.useFakeTimers();
    const context = await setup({
      sessionIdleTimeoutMs: 100,
      configureRequestServer: (child) => wrapProtocolClose(child, throws, Infinity),
    });
    expect((await context.send("POST")).status).toBe(200);
    await vi.advanceTimersByTimeAsync(100);
    await expectClosedOnce(context);
    await context.server.close();
  });

  it.each([false, true])("closes and unbinds a late transport even when the connect wrapper rejects after binding (%s)", async (throws) => {
    const entered = signal();
    const resume = signal();
    const context = await setup({
      configureRequestServer: (child) => {
        if (children.push(child) !== 1) return;
        const connect = child.connect.bind(child);
        child.connect = async (transport) => {
          entered.resolve();
          await resume.promise;
          await connect(transport);
          if (throws) throw new Error("test connect failure");
        };
      },
    });
    const { children, send, onClosed, server } = context;
    const pending = send("POST");
    await entered.promise;
    try {
      await children[0]!.close();
      expect((await pending).status).toBe(503);
      expect((await send("POST")).status).toBe(503);
    } finally {
      resume.resolve();
    }
    await vi.waitFor(async () => expect((await send("POST")).status).toBe(200));
    expect(fake.tornDown).toEqual([undefined]);
    expect(children[0]!.protocol.transport).toBeUndefined();
    expect(onClosed).not.toHaveBeenCalled();
    await server.close();
  });

  it.each([
    ["own", true, Infinity],
    ["own", false, Infinity],
    ["idle", true, Infinity],
    ["idle", false, Infinity],
    ["own", false, 2],
  ] as const)("ends an SDK GET stream after %s close (throws: %s, skips: %s)", async (trigger, throws, failures) => {
    fake.useSdk = true;
    vi.useFakeTimers();
    const { server, children, send, onClosed } = await setup({
      enableJsonResponse: true,
      sessionIdleTimeoutMs: 100,
      configureRequestServer: (child) => {
        children.push(child);
        wrapProtocolClose(child, throws, failures);
      },
    });
    expect((await send("POST")).status).toBe(200);
    const [child] = children;
    const closeTransport = vi.spyOn(child!.protocol.transport!, "close");
    const stream = await send("GET", "session-1");
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    try {
      if (trigger === "idle") await vi.advanceTimersByTimeAsync(100);
      else if (throws) await expect(child!.close()).rejects.toThrow("test wrapper failure");
      else await child!.close();
      expect((await reader.read()).done).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(closeTransport).toHaveBeenCalledTimes(1);
      expect(child!.protocol.transport).toBeUndefined();
      expect(onClosed).toHaveBeenCalledExactlyOnceWith("session-1");
      expect((await send("POST")).status).toBe(200);
    } finally {
      await reader.cancel();
      await server.close();
    }
  });

  it.each([false, true])("ends an SDK GET stream when a substitute transport only reports closure (skipping wrapper: %s)", async (skips) => {
    fake.useSdk = true;
    const { server, children, send, onClosed } = await setup({
      enableJsonResponse: true,
      configureRequestServer: (child) => {
        if (children.push(child) !== 1) return;
        if (skips) wrapProtocolClose(child, false, Infinity);
        const connect = child.connect.bind(child);
        child.connect = (transport) => connect(new Proxy(transport, {
          get(target, property) {
            if (property === "close") return async () => target.onclose?.();
            const value: unknown = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
          set: (target, property, value) => Reflect.set(target, property, value, target),
        }));
      },
    });
    expect((await send("POST")).status).toBe(200);
    const stream = await send("GET", "session-1");
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    try {
      await children[0]!.close();
      const ended = (async () => { while (!(await reader.read()).done); })();
      expect(await settled(ended)).toBe("settled");
      expect(children[0]!.protocol.transport).toBeUndefined();
      expect(onClosed).toHaveBeenCalledExactlyOnceWith("session-1");
      expect((await send("POST")).status).toBe(200);
    } finally {
      await reader.cancel();
      await server.close();
    }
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
    await expectClosedOnce(context);
  });

  it("releases the handler's session state from a closed request server", async () => {
    const { children, send } = await setup();
    await send("POST");
    const [child] = children;
    expect(child).toHaveProperty("stopRouting", expect.any(Function));
    await child!.close();
    await vi.waitFor(() => expect(child).toHaveProperty("stopRouting", undefined));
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

  it("makes a parent close wait for the cleanup of a session whose own close it overlaps", async () => {
    const cleanup = signal();
    const cleanupStarted = signal();
    const onsessionclosed = vi.fn(async () => {
      cleanupStarted.resolve();
      await cleanup.promise;
    });
    const { server, children, send } = await setup({ onsessionclosed });
    await send("POST");
    const childClosing = children[0]!.close();
    let parentClosed = false;
    const parentClosing = server.close().then(() => { parentClosed = true; });
    await cleanupStarted.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(parentClosed).toBe(false);
    cleanup.resolve();
    await Promise.all([childClosing, parentClosing]);
    expect(onsessionclosed).toHaveBeenCalledTimes(1);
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
    await vi.waitFor(async () => expect((await send("POST")).status).toBe(200));
    expect(onsessionclosed).toHaveBeenCalledTimes(1);
  });

  it("lets the cleanup hook close the parent while a parent close waits for it", async () => {
    const onsessionclosed = vi.fn(async () => { await server.close(); });
    const { server, children, send } = await setup({ onsessionclosed });
    await send("POST");
    await Promise.all([children[0]!.close(), server.close()]);
    expect(onsessionclosed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["before", "no other caller"],
    ["after", "no other caller"],
    ["before", "another caller first"],
  ])("lets a host's protocol.close() wrapper wait for the parent's close %s the transport closes, with %s closing the parent", async (order, other) => {
    const transport = signal();
    const transportClosing = signal();
    const cleanup = signal();
    const cleanupStarted = signal();
    fake.closeGate = transport.promise;
    fake.closeStarted = transportClosing.resolve;
    const onsessionclosed = vi.fn(async () => {
      cleanupStarted.resolve();
      await cleanup.promise;
    });
    const transportsClosed: number[] = [];
    const { server, children, send } = await setup({
      onsessionclosed,
      configureRequestServer: (child) => {
        children.push(child);
        waitForParentClose(child, order, async () => {
          transportsClosed.push(fake.tornDown.length);
          await server.close();
        });
      },
    });
    await send("POST");
    const closing = [children[0]!.close()];
    let otherClosed = false;
    if (other === "another caller first") closing.push(server.close().then(() => { otherClosed = true; }));
    expect(await settled(transportClosing.promise)).toBe("settled");
    transport.resolve();
    expect(await settled(cleanupStarted.promise)).toBe("settled");
    // The wrapper waited for the parent at the moment this case names.
    expect(transportsClosed[0]).toBe(order === "after" ? 1 : 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(otherClosed).toBe(false);
    expect((await send("POST")).status).toBe(503);
    cleanup.resolve();
    expect(await settled(Promise.all(closing))).toBe("settled");
    expect(onsessionclosed).toHaveBeenCalledExactlyOnceWith("session-1");
    await vi.waitFor(async () => expect((await send("POST")).status).toBe(200));
  }, 5_000);

  it.each(["before", "after"].flatMap((order) => [
    [order, "both by their own server", ["own", "own"]],
    [order, "one by its own server, then one by DELETE", ["own", "DELETE"]],
    [order, "one by DELETE, then one by its own server", ["DELETE", "own"]],
  ] as const))("closes two sessions at once whose wrappers wait for the parent's close %s the transport closes, %s", async (order, _how, closes) => {
    const { server, children, onClosed, send } = await setup({
      maxSessions: 2,
      configureRequestServer: (child) => {
        children.push(child);
        waitForParentClose(child, order, () => server.close());
      },
    });
    await send("POST");
    await send("POST");
    const closing = closes.map((how, i) => how === "own" ? children[i]!.close() : send("DELETE", `session-${i + 1}`));
    expect(await settled(Promise.all(closing))).toBe("settled");
    await vi.waitFor(() => expect(onClosed.mock.calls.flat().sort()).toEqual(["session-1", "session-2"]));
    // Both places are free again.
    await vi.waitFor(async () => expect((await send("POST")).status).toBe(200));
    await vi.waitFor(async () => expect((await send("POST")).status).toBe(200));
    expect(onClosed).toHaveBeenCalledTimes(2);
  }, 5_000);
});
