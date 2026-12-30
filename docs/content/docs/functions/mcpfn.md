---
title: McpFn
description: Build, protect, and regression-test Model Context Protocol servers on top of the official MCP SDK.
---

McpFn is a TypeScript toolkit for building Model Context Protocol servers and keeping their contracts regression-free. It uses the official MCP SDK for wire protocol and transports, and adds validated tools, resources, prompts, OAuth resource protection, deterministic manifests, and contract testing. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You are building an MCP server in TypeScript and want schema-validated inputs and structured outputs.
- You need deterministic manifests, compatibility diffs, and scenario suites to catch contract regressions in CI.
- You want OAuth resource-server protection or host-profile checks against your own or an existing MCP server.

## When not to use it

- You only need plain HTTP or REST endpoints without the Model Context Protocol. Use [`@superfunctions/http`](/docs/packages/http) instead.
- You want to auto-publish an entire database schema as tools without explicit allowlists.

## Server pattern

McpFn follows [the common pattern](/docs/common-pattern) for a server without database tables. `defineMcpFnServer(...)` builds a transport-free declaration that manifest and test tooling can load, and `createServer()` creates the server instance to attach to stdio or Streamable HTTP.

## Install

Install the core package. Use the scoped names because no unscoped `mcpfn` package is published:

```sh
npm install @mcpfn/core
```

Add `@mcpfn/client`, `@mcpfn/auth`, `@mcpfn/testing`, `@mcpfn/inspector`, `@mcpfn/datafn`, or `@mcpfn/cli` as needed. Some of them depend on an older `@mcpfn/core`, so check that before passing objects between the packages. `@mcpfn/datafn` 0.3.1 needs `@mcpfn/core` 0.4.0, not the latest:

```sh
npm install --save-exact @mcpfn/datafn@0.3.1 @mcpfn/core@0.4.0 @datafn/server@0.7.0
```

## Smallest example

```js
import { McpFnRegistry, defineMcpFnServer, structuredResult } from "@mcpfn/core";

const registry = new McpFnRegistry().register({
  name: "greet",
  description: "Greet one caller by name.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: { greeting: { type: "string" } },
    required: ["greeting"],
    additionalProperties: false,
  },
  handler: async ({ name }) =>
    structuredResult({ greeting: `Hello, ${String(name)}!` }),
});

const app = defineMcpFnServer({
  info: { name: "greeter", version: "1.0.0" },
  registry,
  transports: ["stdio", "streamable-http"],
});

const server = app.createServer();
console.log(server.manifest().tools.map((tool) => tool.name));
```

## What it works with

- [DataFn](https://datafn.dev/docs) through `@mcpfn/datafn` for explicit, allowlisted tool generation.
- [AuthFn](https://authfn.com/docs) and shared OAuth packages from the [package map](/docs/packages) alongside `@mcpfn/auth`.
- [CliFn](/docs/functions/clifn) (`@clifn/core/mcp`, unreleased: not exported by `@clifn/core` 0.14.0) to expose an MCP registry as CLI commands, and [Super Console](/docs/super-console) MCP administration surfaces.

## Full documentation

Read the [McpFn documentation](https://mcpfn.com/docs) for transports, OAuth protection, testing, and the CLI, or return to [Functions](/docs/functions).
