import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Model the SDK's binding and one-shot close callback. The session lifecycle
// under test comes from server.ts, which is loaded without npm packages.
class Server {
  _requestHandlers = new Map();

  async connect(transport) {
    this.transport = transport;
    transport.onclose = () => { this.transport = undefined; };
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

  async close() {
    if (this.closeCount) return;
    this.closeCount += 1;
    this.onclose?.();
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

function wrapConnect(child, wrap) {
  const connect = child.connect.bind(child);
  child.connect = async (transport) => connect(await wrap(transport));
}

for (const [name, skip, forward] of [
  ["the normal protocol close", false, false],
  ["a skipping wrapper", true, false],
  ["a skipping wrapper and a forwarding transport", true, true],
]) {
  test(`own close releases the HTTP transport with ${name}`, async (t) => {
    let child;
    const { server, closed, initialize } = await setup((requestServer) => {
      child = requestServer;
      if (skip) child.protocol.close = async () => {};
      if (forward) wrapConnect(child, (transport) => new Proxy(transport, {}));
    });
    t.after(() => server.close());
    assert.equal((await initialize()).status, 200);
    const transport = child.protocol.transport;
    await child.close();
    await new Promise(setImmediate);
    assert.equal(transport.closeCount, 1);
    assert.equal(child.protocol.transport, undefined);
    assert.deepEqual(closed, ["session-1"]);
    assert.equal((await initialize()).status, 200);
  });
}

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

for (const forward of [false, true]) {
  const name = forward ? "a forwarding transport" : "a transport";
  test(`${name} bound after close began is closed and unbound`, async (t) => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let first;
    let transport;
    const { server, closed, initialize } = await setup((child) => {
      if (first) return;
      first = child;
      wrapConnect(child, async (late) => {
        transport = late;
        entered.resolve();
        await resume.promise;
        return forward ? new Proxy(late, {}) : late;
      });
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
    await new Promise(setImmediate);
    assert.equal(transport.closeCount, 1);
    assert.equal(first.protocol.transport, undefined);
    assert.deepEqual(closed, []);
    assert.equal((await initialize()).status, 200);
  });
}
