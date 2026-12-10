import { InMemoryTaskStore } from "@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js";
import { describe, expect, it } from "vitest";

import { McpFnRegistry, defineMcpFnServer, structuredResult } from "../src/index.js";

describe("McpFn server declarations", () => {
  it("preserves schema registration order when extending a registry", () => {
    const handler = async () => structuredResult({ ok: true });
    const registry = new McpFnRegistry()
      .register({ name: "z_dependency", description: "Schema provider", inputSchema: { type: "object", $id: "https://test.invalid/shared", properties: { value: { type: "string" } } }, handler })
      .register({ name: "a_consumer", description: "Schema consumer", inputSchema: { type: "object", properties: { nested: { $ref: "https://test.invalid/shared" } } }, handler });
    const declaration = defineMcpFnServer({ info: { name: "extended", version: "1" }, registry, tools: [{ name: "extra", description: "Added", inputSchema: { type: "object" }, handler }] });
    expect(declaration.registry.listTools().map(tool => tool.name)).toEqual(["a_consumer", "extra", "z_dependency"]);
    expect(registry.has("extra")).toBe(false);
  });

  it("uses one declaration for manifests and runtime construction", () => {
    const declaration = defineMcpFnServer({
      info: { name: "minimal", version: "1.0.0" },
      transports: ["stdio", "streamable-http"],
      tools: [{
        name: "ping",
        description: "Return a pong.",
        inputSchema: { type: "object", additionalProperties: false },
        handler: async () => structuredResult({ pong: true }),
      }],
    });

    expect(declaration.manifest()).toMatchObject({
      server: { name: "minimal", version: "1.0.0" },
      transports: ["stdio", "streamable-http"],
      tools: [{ name: "ping" }],
    });
    expect(declaration.createServer().registry.listTools()).toMatchObject([
      { name: "ping" },
    ]);
    expect(declaration.createServer().manifest()).toEqual(declaration.manifest());
  });

  it("keeps declared capabilities identical in manifest and runtime", () => {
    const declaration = defineMcpFnServer({
      info: { name: "capable", version: "1.0.0" },
      capabilities: { logging: {} },
    });

    expect(declaration.manifest().capabilities).toEqual({ logging: {} });
    expect(declaration.createServer().manifest()).toEqual(declaration.manifest());
  });

  it.each([
    ["own", { additionalCapabilities: { completions: {} } }],
    ["inherited additionalCapabilities", new class {
      get additionalCapabilities() { return { completions: {} }; }
    }()],
    ["inherited capabilities", new class {
      get capabilities() { return { completions: {} }; }
    }()],
  ])("rejects %s runtime capabilities", (_source, runtime) => {
    const declaration = defineMcpFnServer({ info: { name: "capable", version: "1.0.0" } });
    expect(() => declaration.createServer(runtime as never)).toThrow(/configured on defineMcpFnServer/);
  });

  it("does not mutate a supplied registry when declaration definitions are added", () => {
    const registry = new McpFnRegistry().register({
      name: "existing",
      description: "An existing tool.",
      inputSchema: { type: "object" },
      handler: async () => structuredResult({ ok: true }),
    });
    const declaration = defineMcpFnServer({
      info: { name: "composed", version: "1.0.0" },
      registry,
      tools: [{
        name: "added",
        description: "An added tool.",
        inputSchema: { type: "object" },
        handler: async () => structuredResult({ ok: true }),
      }],
    });

    expect(registry.listTools().map(({ name }) => name)).toEqual(["existing"]);
    expect(declaration.registry.listTools().map(({ name }) => name)).toEqual([
      "added",
      "existing",
    ]);
  });

  it("keeps its own copy of a supplied registry", () => {
    const registry = new McpFnRegistry().register({
      name: "existing",
      description: "An existing tool.",
      inputSchema: { type: "object" },
      handler: async () => structuredResult({ ok: true }),
    });
    const declaration = defineMcpFnServer({ info: { name: "shared", version: "1.0.0" }, registry });
    registry.register({
      name: "late",
      description: "Registered after the declaration.",
      inputSchema: { type: "object" },
      handler: async () => structuredResult({ ok: true }),
    });

    expect(declaration.registry.listTools().map(({ name }) => name)).toEqual(["existing"]);
    expect(declaration.createServer().manifest()).toEqual(declaration.manifest());
  });

  it("retains a supplied schema compiler when declaration definitions are added", () => {
    let compiled = 0;
    const registry = new McpFnRegistry({
      compileSchema: () => {
        compiled += 1;
        return () => true;
      },
    });
    const declaration = defineMcpFnServer({
      info: { name: "runtime-safe", version: "1.0.0" },
      registry,
      tools: [{
        name: "ping",
        description: "Return a pong.",
        inputSchema: { type: "object" },
        handler: async () => structuredResult({ pong: true }),
      }],
    });
    expect(compiled).toBe(1);
    expect(declaration.registry.listTools().map(({ name }) => name)).toEqual(["ping"]);
    expect(registry.listTools()).toEqual([]);
  });

  it("reuses a supplied registry's validators instead of calling its schema compiler again", () => {
    const compiledSchemas: object[] = [];
    const inputSchema = { type: "object" };
    const registry = new McpFnRegistry({
      compileSchema: (schema) => {
        compiledSchemas.push(schema);
        return () => true;
      },
    }).register({
      name: "existing",
      description: "An existing tool.",
      inputSchema,
      handler: async () => structuredResult({ ok: true }),
    });
    const declaration = defineMcpFnServer({ info: { name: "copied", version: "1.0.0" }, registry });
    expect(compiledSchemas).toEqual([inputSchema]);
    expect(declaration.registry.clone().listTools().map(({ name }) => name)).toEqual(["existing"]);
    expect(compiledSchemas).toHaveLength(1);
  });

  it("keeps task-store capability flags identical in manifest and runtime", () => {
    const declaration = defineMcpFnServer({
      info: { name: "tasks", version: "1.0.0" },
      tools: [{
        name: "deferred",
        description: "Run work through a task.",
        inputSchema: { type: "object" },
        execution: { taskSupport: "required" },
        handler: async () => structuredResult({ ok: true }),
        taskHandler: {
          createTask: async (_input, _context, extra) => {
            const task = await extra.taskStore.createTask({ pollInterval: 1 });
            return { task };
          },
        },
      }],
    });

    const server = declaration.createServer({ taskStore: new InMemoryTaskStore() });
    expect(declaration.manifest().capabilities.tasks).toMatchObject({
      requests: { tools: { call: {} } },
      list: {},
      cancel: {},
    });
    expect(server.manifest()).toEqual(declaration.manifest());
  });
});
