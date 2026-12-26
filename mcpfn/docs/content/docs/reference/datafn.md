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

`@mcpfn/datafn` 0.3.1 depends on exactly `@mcpfn/core` 0.4.0. Install that core version with it so the adapter and your server share one `McpFnRegistry` type; with another core version next to it, such as 0.4.1, passing `adapter.registry` to `createMcpFnServer` fails to typecheck. `@datafn/server` is a peer dependency: install a version in `>=0.7.0 <0.8.0`.

```sh
npm install --save-exact @mcpfn/datafn@0.3.1 @mcpfn/core@0.4.0 @datafn/server@0.7.0
```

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

## Scope-aware tools

`createDatafnMcpAdapter` takes the same options plus `sessionScopes`, and gates tools by the scopes the session was granted. Declare on each exposed resource the scopes its read tools (list, get) and write tools (create, update, delete) need. Your own authentication supplies the scope strings. A needed `<owner>:<action>` scope is granted by the same string, by `<owner>:*` or by `*`.

```ts
import { createMcpFnServer, structuredResult } from "@mcpfn/core";
import { createDatafnMcpAdapter } from "@mcpfn/datafn";

// What your authentication resolves for each MCP request.
type McpSession = { actorId: string; credentialId: string; scopes: string[] };

const adapter = createDatafnMcpAdapter({
  executor: datafnServer.executor,
  context: (session: McpSession) => ({ actorId: session.actorId }),
  clientId: (session: McpSession) => `mcp:${session.credentialId}`,
  sessionScopes: (session: McpSession) => session.scopes,
  expose: {
    notes: {
      fields: ["id", "title", "updatedAt"],
      scopes: { read: ["notes:read"], write: ["notes:write"] },
      create: { fields: ["title"] },
      update: { fields: ["title"] },
    },
  },
});

// Domain tools sit beside the generated ones; `scopes` gates them the same way.
adapter.registerTool({
  name: "notes_summarize",
  description: "Summarize the session's notes.",
  inputSchema: { type: "object" },
  handler: async (_args, session: McpSession) => structuredResult(await summarize(session)),
}, { scopes: ["notes:read"] });

const server = createMcpFnServer({
  info: { name: "notes", version: "1.0.0" },
  registry: adapter.registry,
  toolVisibility: adapter.toolVisibility,
  context: async (extra) => authenticateMcpRequest(extra),
});
```

The adapter returns `registry`, `toolVisibility`, `registerTool(definition, { scopes })` and `requiredScopes(toolName)`.

- `tools/list` omits a gated tool the session's scopes do not allow.
- A call to such a tool, listed or not, returns a tool error with code `insufficient_scope` (`DATAFN_INSUFFICIENT_SCOPE`) and `details: { requiredScopes, missingScopes, lifecycleStage }` before any DataFn operation runs. `lifecycleStage` is `"handler"`, or `"invalid-arguments-handler"` when the arguments failed validation. McpFn's own earlier request checks, such as its argument size limit and client-profile argument enrichment, run before the scope check and can reject a call first with their own error. The error is a plain `{ code, message, details }` object (`DatafnInsufficientScopeError`), not an `McpFnError`.
- The session's scopes are resolved once per `tools/list` and afresh for every call. A resolver result that is not an array grants nothing.
- The handlers check scopes even without the visibility hook, so a server that omits `toolVisibility` (or uses `createDatafnMcpRegistry`) still refuses the calls but lists every tool. Tools the adapter does not gate are always visible to its hook; combine it with your own as `toolVisibility: async (input) => (await adapter.toolVisibility(input)) && mine(input)`.
- A tool with `scopes` cannot support task execution: registering one with a `taskHandler`, or a `taskSupport` other than `"forbidden"`, fails.
- With `sessionScopes`, every enabled operation needs a non-empty, unique list of concrete `<owner>:<action>` scopes, each part 1 to 64 characters that start with a lowercase letter or digit and continue with lowercase letters, digits, `_`, `.` or `-` (no `*` or `<owner>:*`). Without `sessionScopes`, declaring scopes fails.

## Exposure reference

- `fields` is the fixed list/get projection and must be non-empty, unique, and allowed by DataFn read policy.
- `list` and `get` default to enabled after the resource itself is explicitly present in `expose`; pass `false` to disable either one.
- `list.filterFields` defaults to `fields`; `sortFields` defaults to `id`; `defaultLimit` defaults to `min(50, maxLimit)`; `maxLimit` defaults to `100`.
- `create`, `update`, and `delete` default off. Create/update require a writable `fields` allowlist. All writes require `mutationId` and use the trusted `clientId` resolver.
- Default names are `datafn_<resource>_<operation>`; `toolPrefix`, per-operation `name`, and descriptions can be overridden.
- `scopes.read` covers list and get; `scopes.write` covers create, update and delete.

Adapter construction fails before serving if a resource is unknown, a read field is unknown or unreadable, or a mutation field is unknown, read-only, or not writable under the resolved DataFn capabilities.
