import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Model the SDK's binding and one-shot close callback. The session lifecycle
// under test comes from server.ts, which is loaded without npm packages.
class Server {
  _requestHandlers = new Map();

  async connect(transport) {
    this.transport = transport;
    const onclose = transport.onclose;
    transport.onclose = () => {
      onclose?.();
      this.transport = undefined;
    };
  }

  async close() { await this.transport?.close(); }
}

class WebStandardStreamableHTTPServerTransport {
  closeCount = 0;

  constructor(options) { this.options = options; }

  async handleRequest() {
    this.sessionId = this.options.sessionIdGenerator();
    await this.options.onsessioninitialized(this.sessionId);
    return new Response(null, { headers: { "mcp-session-id": this.sessionId } });
  }

  // Counts every call, also one that has nothing left to close.
  async close() {
    this.closeCount += 1;
    if (this.closeCount === 1) this.onclose?.();
  }
}

const sdk = "@modelcontextprotocol/sdk";
const unused = (names) => `export let ${names.join(", ")};`;
const modules = new Map([
  [`${sdk}/server/index.js`, `export ${Server}`],
  [`${sdk}/server/webStandardStreamableHttp.js`, `export ${WebStandardStreamableHTTPServerTransport}`],
  [`${sdk}/server/stdio.js`, unused(["StdioServerTransport"])],
  [`${sdk}/types.js`, `export const ClientRequestSchema = { options: [] }; export class McpError extends Error {}\n${unused([
    "CallToolRequestSchema", "CompleteRequestSchema", "CreateMessageResultSchema", "CreateMessageResultWithToolsSchema",
    "ElicitResultSchema", "ErrorCode", "GetPromptRequestSchema", "ListPromptsRequestSchema", "ListResourceTemplatesRequestSchema",
    "ListResourcesRequestSchema", "ListRootsResultSchema", "ListToolsRequestSchema", "ReadResourceRequestSchema",
    "SubscribeRequestSchema", "UnsubscribeRequestSchema",
  ])}`],
  ["./client-profiles.js", unused([
    "buildMcpFnEffectiveCatalogWithPolicy", "compileMcpFnServerOwnedArgumentPolicy", "enrichMcpFnClientProfileCallWithPolicy",
    "resolveMcpFnClientProfile", "snapshotMcpFnClientProfiles", "validateMcpFnClientProfiles",
  ])],
  ["./manifest.js", unused(["createManifest"])],
]);
const src = new URL("../src/", import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(src.href)) {
      if (modules.has(specifier)) {
        return { url: `data:text/javascript,${encodeURIComponent(modules.get(specifier))}`, shortCircuit: true };
      }
      if (specifier.startsWith("./") && specifier.endsWith(".js")) {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
const { createMcpFnServer } = await import("../src/server.ts").finally(() => hooks.deregister());

async function setup(configure) {
  const registry = { capabilities: () => ({}), resourceDefinitions: () => [], definitions: () => [] };
  const server = createMcpFnServer({ info: { name: "session-close", version: "1.0.0" }, registry });
  const closed = [];
  let index = 0;
  const handle = await server.createWebStandardHandler({
    maxSessions: 1,
    sessionIdGenerator: () => `session-${++index}`,
    configureRequestServer: configure,
    onsessionclosed: (id) => { closed.push(id); },
  });
  const initialize = () => handle(new Request("http://127.0.0.1:8080/mcp", { method: "POST" }));
  return { server, closed, initialize };
}

// The transport closed once and is unbound, the hook ran once and the slot is free.
async function expectReleased(child, transport, closed, initialize) {
  await new Promise(setImmediate);
  assert.equal(transport.closeCount, 1);
  assert.equal(child.protocol.transport, undefined);
  assert.deepEqual(closed, ["session-1"]);
  assert.equal((await initialize()).status, 200);
}

function wrapConnect(child, wrap, connected) {
  const connect = child.connect.bind(child);
  child.connect = async (transport) => {
    const bound = await wrap(transport);
    await connect(bound);
    connected?.(bound);
  };
}

for (const [name, skip, forward, reject] of [
  ["the normal protocol close", false, false],
  ["a skipping wrapper", true, false],
  ["a skipping wrapper and a forwarding transport", true, true],
  ["a skipping wrapper and a rejecting forwarding transport", true, true, true],
]) {
  test(`own close releases the HTTP transport with ${name}`, async (t) => {
    let child;
    const { server, closed, initialize } = await setup((requestServer) => {
      child = requestServer;
      if (skip) child.protocol.close = async () => {};
      if (forward) wrapConnect(child, (transport) => new Proxy(transport, {
        get(target, property, receiver) {
          if (reject && property === "close") return async () => { throw new Error("wrapper close failed"); };
          return Reflect.get(target, property, receiver);
        },
      }));
    });
    t.after(() => server.close());
    assert.equal((await initialize()).status, 200);
    const transport = child.protocol.transport;
    await child.close();
    await expectReleased(child, transport, closed, initialize);
  });
}

for (const skip of [false, true]) {
  test(`own close releases the HTTP transport when a substitute only reports closure (skipping wrapper: ${skip})`, async (t) => {
    let first;
    let owned;
    const { server, closed, initialize } = await setup((child) => {
      if (first) return;
      first = child;
      if (skip) child.protocol.close = async () => {};
      wrapConnect(child, (transport) => {
        owned = transport;
        return { async close() { this.onclose?.(); } };
      });
    });
    t.after(() => server.close());
    assert.equal((await initialize()).status, 200);
    await first.close();
    await expectReleased(first, owned, closed, initialize);
  });
}

for (const skip of [false, true]) {
  for (const [name, { reject, clear, receiver }] of [
    ["never reports closure", {}],
    ["rejects its close", { reject: true }],
    ["clears its callback and rejects its close", { reject: true, clear: true }],
    ["needs the receiver of its callback", { receiver: true }],
  ]) {
    test(`own close unbinds a substitute that ${name} (skipping wrapper: ${skip})`, async (t) => {
      const closeError = new Error("substitute close failed");
      let first;
      let owned;
      let notified = 0;
      let closeCalls = 0;
      const { server, closed, initialize } = await setup((child) => {
        if (first) return;
        first = child;
        if (skip) child.protocol.close = async () => {};
        wrapConnect(child, (transport) => {
          owned = transport;
          return {
            onclose: () => { notified += 1; },
            async close() {
              closeCalls += 1;
              if (clear) this.onclose = undefined;
              if (reject) throw closeError;
            },
          };
        }, (substitute) => {
          if (!receiver) return;
          const { onclose } = substitute;
          substitute.onclose = function () {
            assert.equal(this, substitute);
            onclose();
          };
        });
      });
      t.after(() => server.close());
      assert.equal((await initialize()).status, 200);
      if (reject && !skip) await assert.rejects(first.close(), (error) => error === closeError);
      else await first.close();
      await expectReleased(first, owned, closed, initialize);
      assert.equal(notified, 1);
      assert.equal(closeCalls, 1);
    });
  }
}

test("a host close before the transport is bound does not stop the session's own close", async (t) => {
  let first;
  let owned;
  const { server, closed, initialize } = await setup((child) => {
    if (first) return;
    first = child;
    wrapConnect(child, async (transport) => {
      owned = transport;
      // This close comes before the binding, so it does not count.
      await transport.close();
      transport.closeCount = 0;
      return transport;
    });
  });
  t.after(() => server.close());
  assert.equal((await initialize()).status, 200);
  await first.close();
  await expectReleased(first, owned, closed, initialize);
});

test("a delayed fallback close does not free the slot before the HTTP transport closes", async (t) => {
  const resume = Promise.withResolvers();
  let first;
  let owned;
  const { server, closed, initialize } = await setup((child) => {
    if (first) return;
    first = child;
    child.protocol.close = async () => {};
    wrapConnect(child, (transport) => {
      owned = transport;
      const close = transport.close.bind(transport);
      transport.close = async () => {
        await resume.promise;
        await close();
      };
      return transport;
    });
  });
  t.after(() => server.close());
  assert.equal((await initialize()).status, 200);
  try {
    // The caller's close does not wait for the host's delay.
    await first.close();
    await expectReleased(first, owned, closed, initialize);
  } finally {
    resume.resolve();
  }
  await new Promise(setImmediate);
  assert.equal(owned.closeCount, 1);
  assert.deepEqual(closed, ["session-1"]);
});

test("a synchronous fallback close error leaves the hook and slot available", async (t) => {
  const closeError = new Error("host protocol close failed");
  let first;
  let attempts = 0;
  const { server, closed, initialize } = await setup((child) => {
    if (first) return;
    first = child;
    child.protocol.close = async () => { throw closeError; };
    wrapConnect(child, (transport) => {
      transport.close = () => {
        attempts += 1;
        throw new Error("transport close failed synchronously");
      };
      return transport;
    });
  });
  t.after(() => server.close());
  assert.equal((await initialize()).status, 200);
  await assert.rejects(first.close(), (error) => error === closeError);
  await new Promise(setImmediate);
  assert.equal(attempts, 1);
  assert.deepEqual(closed, ["session-1"]);
  assert.equal((await initialize()).status, 200);
});

for (const [name, forward, waitForClose] of [
  ["a transport bound after close began", false, false],
  ["a forwarding transport bound after close began", true, false],
  ["a late transport whose connect wrapper waits for closure", false, true],
]) {
  test(`${name} is closed and unbound`, async (t) => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const transportClosed = Promise.withResolvers();
    let first;
    let transport;
    const { server, closed, initialize } = await setup((child) => {
      if (first) return;
      first = child;
      const connect = child.connect.bind(child);
      child.connect = async (late) => {
        transport = late;
        late.onclose = transportClosed.resolve;
        entered.resolve();
        await resume.promise;
        await connect(forward ? new Proxy(late, {}) : late);
        if (waitForClose) await transportClosed.promise;
      };
    });
    t.after(() => server.close());
    const pending = initialize();
    await entered.promise;
    try {
      await first.close();
      assert.equal((await pending).status, 503);
      assert.equal(transport.closeCount, 0);
    } finally {
      resume.resolve();
    }
    try {
      await new Promise(setImmediate);
      assert.equal(transport.closeCount, 1);
      assert.equal(first.protocol.transport, undefined);
      assert.deepEqual(closed, []);
      assert.equal((await initialize()).status, 200);
    } finally {
      transportClosed.resolve();
    }
  });
}

test("a connect wrapper that returns during parent teardown does not start a second transport close", async (t) => {
  const bound = Promise.withResolvers();
  const returnFromConnect = Promise.withResolvers();
  const startClose = Promise.withResolvers();
  const finishClose = Promise.withResolvers();
  let first;
  let attempts = 0;
  const { server, closed, initialize } = await setup((child) => {
    if (first) return;
    first = child;
    const connect = child.connect.bind(child);
    child.connect = async (transport) => {
      const close = transport.close.bind(transport);
      transport.close = async () => {
        attempts += 1;
        startClose.resolve();
        await finishClose.promise;
        await close();
      };
      await connect(transport);
      bound.resolve();
      await returnFromConnect.promise;
    };
  });
  t.after(() => server.close());
  const pending = initialize();
  await bound.promise;
  const closing = server.close();
  try {
    await startClose.promise;
    assert.equal((await pending).status, 503);
    returnFromConnect.resolve();
    await new Promise(setImmediate);
    assert.equal(attempts, 1);
  } finally {
    returnFromConnect.resolve();
    finishClose.resolve();
    await closing;
  }
  assert.equal(first.protocol.transport, undefined);
  assert.deepEqual(closed, []);
  assert.equal((await initialize()).status, 200);
});
