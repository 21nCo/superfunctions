---
title: DataFn adapter
description: "Full API reference for @mcpfn/datafn: expose approved DataFn operations as MCP tools."
---

`@mcpfn/datafn` turns explicitly approved DataFn operations into stable MCP tools. It is deny-by-default:

- no resource is exposed unless named in `expose`;
- every read uses a fixed output projection;
- filters and sort fields are allowlisted;
- create and update require explicit writable fields; all writes require a caller-supplied idempotency key;
- principal and namespace context comes from the server, never tool arguments;
- all calls execute through `DatafnExecutor`, preserving DataFn validation, permissions, hooks, authorization, namespace isolation, rate limits, and idempotency.

```ts
import { createMcpFnServer } from "@mcpfn/core";
import { createDatafnMcpRegistry } from "@mcpfn/datafn";

const registry = createDatafnMcpRegistry({
  executor: datafnServer.executor,
  context: (mcpContext) => ({
    workspaceId: mcpContext.workspaceId,
    actorId: mcpContext.actorId,
  }),
  clientId: (mcpContext) => `mcp:${mcpContext.credentialId}`,
  expose: {
    skills: {
      fields: ["id", "slug", "name", "updatedAt"],
      list: {
        filterFields: ["slug", "name"],
        sortFields: ["updatedAt", "id"],
        maxLimit: 50,
      },
      get: true,
    },
  },
});

const server = createMcpFnServer({
  info: { name: "skills-data", version: "1.0.0" },
  registry,
  context: async (extra) => authenticateMcpRequest(extra.requestInfo),
  transports: ["stdio", "streamable-http"],
});

await server.serveStdio();
```

`transports` only declares the supported transports in the manifest; it does not bind one. The example serves stdio; for Streamable HTTP, create a server instance per connection and use its `createWebStandardHandler()` as described in [Build a server](/docs/server).

Mutation tools need the function form of `clientId`, returning a value per
credential: DataFn keys idempotency records by namespace, client ID and the
model-supplied `mutationId`, so with one fixed string two users could share
records. A fixed string is accepted for read-only exposure, or with
`allowSharedClientId: true`. List filters accept scalar values only; `object`
and `array` fields are left out of the default filters and refused in an
explicit `filterFields`.

This adapter is appropriate for bounded data operations. Domain workflows with additional authorization, auditing, asset grants, or version-resolution semantics should remain explicit McpFn tools.

## Exposure reference

- `fields` is the fixed list/get projection and must be non-empty, unique, and allowed by DataFn read policy.
- `list` and `get` default to enabled after the resource itself is explicitly present in `expose`; pass `false` to disable either one.
- `list.filterFields` defaults to `fields`; `sortFields` defaults to `id`; `defaultLimit` defaults to `min(50, maxLimit)`; `maxLimit` defaults to `100`.
- `create`, `update`, and `delete` default off. Create/update require a writable `fields` allowlist. All writes require `mutationId` and use the trusted `clientId` resolver.
- Default names are `datafn_<resource>_<operation>`; `toolPrefix`, per-operation `name`, and descriptions can be overridden.

Adapter construction fails before serving if a resource is unknown, a read field is unknown or unreadable, or a mutation field is unknown, read-only, or not writable under the resolved DataFn capabilities.
