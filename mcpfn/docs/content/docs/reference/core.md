---
title: Core runtime
description: "Full API reference for @mcpfn/core: declarations, registry, runtime, profiles and errors."
---

`defineMcpFnServer()` creates a side-effect-free declaration whose registry and
manifest are shared by runtime, tests, and release tooling. Call
`declaration.createServer()` once per transport connection. Existing
`createMcpFnServer()` usage remains supported.

Declare protocol capabilities on `defineMcpFnServer()`. Per-connection runtime
options provide context, visibility, task storage, and transport behavior but
cannot add capabilities, so `declaration.manifest()` and every runtime manifest
remain byte-for-byte identical. When combining a supplied registry with inline
definitions, the declaration clones the registry before adding them.

`@mcpfn/core` is the shared MCP runtime for Superfunctions. It delegates wire protocol and transport behavior to the official Model Context Protocol SDK while providing the pieces product code needs to remain stable:

- an explicit, validated tool, resource, template, and prompt registry;
- authenticated, versioned client-profile catalog projection and trusted enrichment;
- actionable, value-free JSON Schema diagnostics;
- pagination, completions, subscriptions, and task-capable tools;
- server-initiated roots, sampling, elicitation, logging, and list-change notifications;
- MCP Apps resource and tool-link contracts;
- consistent structured and text results;
- deterministic, hashed manifests;
- breaking, additive, and model-behavior compatibility classification;
- stdio, Web Standard Streamable HTTP, and in-memory transport support through the official SDK.

```ts
import {
  McpFnRegistry,
  createMcpFnServer,
  structuredResult,
} from "@mcpfn/core";

const registry = new McpFnRegistry()
  .register({
    name: "greet",
    description: "Greet one person by name.",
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
    annotations: { readOnlyHint: true, openWorldHint: false },
    handler: async ({ name }) =>
      structuredResult({ greeting: `Hello, ${String(name)}!` }),
  });

const server = createMcpFnServer({
  info: { name: "example", version: "1.0.0" },
  registry,
  transports: ["stdio", "streamable-http"],
});

await server.serveStdio();
```

Tool definitions are public contracts. Do not derive tool names, descriptions, or exposed fields from storage schemas without an explicit exposure manifest.

## Server context and errors

Build trusted context once at the server boundary:

```ts
const server = createMcpFnServer({
  info: { name: "example", version: "1.0.0" },
  registry: new McpFnRegistry<{ workspaceId: string }>(),
  context: async (extra) => ({
    workspaceId: await authenticateRequest(extra.requestInfo),
  }),
});
```

For tenant- or actor-specific discovery, use `toolVisibility`. McpFn applies
the hook to both `tools/list` and `tools/call` and passes the request in
`requestKind` (`"tools/list"` or `"tools/call"`). A tool the hook rejects for
`tools/list` is left out of that listing; a call the hook rejects for
`tools/call` returns the same protocol `MethodNotFound` response as an unknown
tool and never reaches the handler. A hook that ignores `requestKind` applies
one decision to both. The static manifest continues to describe the complete
server contract.

```ts
const server = createMcpFnServer({
  info: { name: "admin", version: "1.0.0" },
  registry,
  context: (extra) => resolvePrincipal(extra.authInfo),
  toolVisibility: ({ tool, context }) =>
    context.permissions.includes(String(tool._meta?.permission)),
});
```

A host may decide the two requests differently. Keep the authorization check
for both request kinds and add any discovery-only condition separately, for
example to keep a permitted tool out of listings while still accepting direct
calls to it:

```ts
toolVisibility: ({ tool, context, requestKind }) => {
  if (!context.permissions.includes(String(tool._meta?.permission))) {
    return false;
  }
  return requestKind === "tools/call" || tool._meta?.hideFromDiscovery !== true;
},
```

A hook that returns `true` for every `tools/call` lets any caller reach the
tool by name, so do that only when the tool handler performs the same
authorization check itself.

Do not accept workspace, tenant, actor, or credential identifiers as tool arguments. The context factory receives the official SDK request metadata and runs before every tool call.

Invalid input returns `MCPFN_INVALID_ARGUMENTS`; invalid declared output returns
`MCPFN_INVALID_OUTPUT`; other handler failures return `MCPFN_TOOL_ERROR`.
Error objects that already expose a string `code` keep it. Schema issues retain
`instancePath`, `schemaPath`, `keyword`, and safe keyword-specific names
such as `rejectedProperty` and `missingProperty`; rejected values are never
included. `handleInvalidArguments` is available for existing domain packages
that must map schema failures into a stable legacy envelope.

When a tool declares a success `outputSchema`, error details remain in its JSON text content and `structuredContent` is omitted so the official SDK does not validate an error envelope against the success schema. Tools without an output schema retain both structured and text error envelopes.

In a tool result, only `McpFnError` (and its subclasses), the SDK's `McpError` (as code `MCPFN_TOOL_ERROR`, its JSON-RPC code not kept, with its message and its `data` as `details`) and a thrown plain `{ code, message }` object reach the client with their code, message and details. Resource, prompt, completion, subscription and other request handlers keep only `McpFnError` and `McpError`; a thrown plain object is withheld there too. Any other thrown value, such as a filesystem, database or upstream
HTTP error, becomes `{ code: "MCPFN_TOOL_ERROR", message: "The tool failed",
details: { errorId } }`; resource, prompt, completion and subscription handlers
answer such errors with a JSON-RPC `InternalError` carrying the same `errorId`.
This covers errors from context factories, visibility hooks and task creation
as well. The original error goes to the server's `onError({ error, errorId,
method, tool })` sink, which is not awaited. An `McpError` from another copy of the SDK (such as the application's own) is recognised by its `McpError` name and `MCP error <code>:` message; a renamed subclass of it is withheld, so throw `McpFnError` for domain errors that must reach the client. `exposeErrors: true` restores verbatim error text. Argument validation
stops at the first failure where the schema allows it: a large array whose
`items` fail stops at the first bad item, while a failing `anyOf` or `oneOf`
still reports each branch and, on `@cfworker/json-schema`, a tuple with
`additionalItems: false` reports each extra item (responses keep at most 100
issues), and tool arguments with more than 100,000 values in total are refused before any schema validation. Each client may hold at most `maxResourceSubscriptions` (default 1000) resource
subscriptions.

One `McpFnServer` instance connects to one transport. Create a new instance per concurrent connection and share the registry.

## Authenticated client profiles

Use `clientProfiles` only when an authenticated client needs a projected
catalog and server-owned required arguments. Profile matching receives a
`McpFnVerifiedClientIdentity` produced from trusted context; reported client
name/version and capabilities are available to hooks separately and cannot
select the profile.

```ts
const server = createMcpFnServer({
  info: { name: "example", version: "1.0.0" },
  registry,
  context: (extra) => authenticateRequest(extra.authInfo),
  clientProfiles: {
    resolveVerifiedIdentity: ({ context }) => ({
      subject: context.authenticatedClientId,
    }),
    profiles: [{
      id: "consumer/trusted",
      version: "1",
      matches: ({ subject }) => subject === "trusted-client-id",
      serverOwnedArguments: { lookup: ["workspaceId"] },
      projectCatalog: ({ tools }) => tools.map((tool) => {
        if (tool.name !== "lookup") return tool;
        const { workspaceId: _hidden, ...properties } =
          tool.inputSchema.properties ?? {};
        return {
          ...tool,
          inputSchema: {
            ...tool.inputSchema,
            properties,
            required: tool.inputSchema.required?.filter(
              (name) => name !== "workspaceId",
            ),
          },
        };
      }),
      enrichArguments: ({ arguments: args, context }) => ({
        ...args,
        workspaceId: context.workspaceId,
      }),
    }],
  },
});
```

McpFn applies canonical visibility before projection, checks calls against the
same effective catalog, rejects model-supplied server-owned fields, enriches
from trusted context, and only then invokes the canonical schema validator (Ajv,
or `@cfworker/json-schema` on Cloudflare Workers and other runtimes that forbid
code generation). Declared
server-owned fields must be canonical required properties, must be absent from
the projected schema, and must be supplied by the enricher. A profile cannot
invent or duplicate tools or mutate model-owned arguments.

Ownership is tool-wide. When any profile declares a canonical argument
server-owned, every configured profile must declare that argument for the
same tool and provide an enricher. Server creation rejects conflicting
registrations before running profile hooks. Request-dependent projections
are checked when the server builds the catalog for discovery or invocation.

If you call `buildMcpFnEffectiveCatalog` and `enrichMcpFnClientProfileCall`
directly, resolve the profile with `resolveMcpFnClientProfile` or pass the same
profile options to both helpers. If you supply only a resolved profile,
both helpers validate it as the sole configured profile. Discovery checks
the complete tool inventory (pass `knownTools` if the catalog is already
filtered). Invocation checks ownership against the requested tool's
canonical schema and validates bindings for every configured owned tool.
When the called tool comes from the effective catalog, pass it as `tool` and
the registered tool as `canonicalTool`: the projection hides the owned
fields, so ownership is read from the canonical schema, and the projected
tool must hide every owned field.
Pass `schemaResources` in registration order when ownership checks depend on
schemas outside the supplied tools. Invocation defaults to the requested
tool's input and output schemas. Validate the enriched arguments against
the canonical schema before dispatch.

Register every tool named in `serverOwnedArguments` before creating the
server. The server compiles its ownership policy once at creation and keeps
the profile list and `unmatchedServerOwnedArguments` it was created with.
If the host later replaces, adds or removes profiles, changes a profile's
`serverOwnedArguments`, or changes `unmatchedServerOwnedArguments`, every
later request fails with `MCPFN_CLIENT_PROFILES_CHANGED`; create a new
server to apply the change.
To migrate conflicting profiles, align their ownership declarations, hide
each owned field in every projection that returns the tool, and have each
enricher supply those fields from trusted context. If profiles need different
ownership for the same operation, register separate canonical tools.

A client that matches no profile (no verified identity, or one no profile
accepts) sees the canonical catalog without the tools that any profile gives
server-owned arguments: it could never call them, since it may not supply
those arguments and they are required. Calling such a tool answers like an
unknown tool, so a client cannot pick a tenant or workspace by not matching a
profile. Set `unmatchedServerOwnedArguments: "allow"` to list those tools and
pass their arguments through unchanged, as before; the handler must then
derive the value from trusted context itself.

The optional `evidence` sink receives only bounded structural lifecycle
events. It is observational: a sink failure cannot fail or change a request.

## Resources, prompts, and client features

Use `registerResource`, `registerResourceTemplate`, and `registerPrompt` on the same registry. Resource-template and prompt completers advertise the completions capability automatically. Resource subscription handlers advertise `resources.subscribe`. List calls use stable `mcpfn:<offset>` cursors and a configurable server page size.

Task support is declared with `execution.taskSupport` and a `taskHandler`; a task-capable server must receive an official SDK `TaskStore`. `server.listRoots()`, `server.sample()`, and `server.elicit()` invoke matching client capabilities. Declare required client features in `clientRequirements` so manifests and host-profile tests can reject incompatible hosts before deployment.

`createWebStandardHandler()` accepts the official SDK `HandleRequestOptions`, including validated `authInfo`. Use `@mcpfn/auth` to publish OAuth protected-resource metadata and produce that trusted value. In stateless mode, McpFn creates and disposes an isolated SDK server and transport for every request. Attach protocol instrumentation with `configureRequestServer`; it receives the live isolated server before transport connection and runs once per request, or once per session initialization attempt. Because configuration precedes SDK request validation, a rejected attempt can invoke the hook without retaining a session. Supply a cryptographically secure `sessionIdGenerator` when the server uses sampling, elicitation, or another server-to-client request that must be correlated across HTTP requests; session-enabled handlers retain their transport across the session.

The stateless handler resolves pending requests with HTTP 503 on `server.close()` and HTTP 499 on client abort. Both paths dispose the request's isolated server and transport.

HTTP task storage requires a `sessionIdGenerator`. Use a `TaskStore` that scopes task records and listing to the SDK session ID when the handler serves multiple callers.

HTTP security defaults: a request carrying an `Origin` header is refused with
HTTP 403 unless `allowedOrigins` lists it or it is a loopback origin equal to the
request's `Host`; a browser may omit `Origin` on a same-origin GET, so local servers should also accept only their own `Host` names (`originPolicy: "off"` disables this; setting
`enableDnsRebindingProtection` hands Host and Origin checks to the SDK
transport). A session belongs to the principal that created it
(`sessionPrincipal`, by default the `authInfo.extra.subject` and client ID, with `extra.issuer` and `extra.tenantId` when the verifier reports them, or the token itself when the verifier sets no subject, so set `extra.subject` for sessions to outlive token refresh; a server that trusts more than one issuer must also set `extra.issuer`, since subjects from verifiers that leave it unset share one namespace); a request
from another principal, including GET and DELETE, gets the same 404 as an
unknown session. In sessionful mode a configured `eventStore` is scoped per
session, so `Last-Event-ID` resumption only replays the session's own events; a
stateless handler has no session to scope it to, so don't share an event store
between principals there.

## Cloudflare Workers and edge runtimes

`@mcpfn/core` is a self-contained bundle: the official MCP SDK and a single
pinned Zod runtime are inlined into `dist`. Bundle it into a Cloudflare Worker
next to your application's own root `zod` dependency without adding a bundler
alias for `zod`/`zod/v4`, an import condition override, or any other
application-local shim. Enable Cloudflare's `nodejs_compat` compatibility flag,
which provides Node built-ins such as `node:crypto` used by the official MCP
SDK, and serve MCP through `createWebStandardHandler()`. Schema validation uses
Ajv draft-07 on Node and `@cfworker/json-schema` with the same dialect on
Cloudflare Workers and other runtimes that forbid runtime code generation. See
[ADR-0001](https://github.com/21nCo/superfunctions/blob/dev/mcpfn/ADR-0001-COMPATIBILITY.md)
for the compatibility policy.

See the [architecture](https://github.com/21nCo/superfunctions/blob/dev/mcpfn/ARCHITECTURE.md), [testing guide](https://github.com/21nCo/superfunctions/blob/dev/mcpfn/TESTING.md), and runnable [calculator example](https://github.com/21nCo/superfunctions/blob/dev/mcpfn/examples/calculator-server.ts).

Profile hooks that consume initialization metadata require a sessionful HTTP
handler (`sessionIdGenerator`). Stateless handlers accept only profiles explicitly
marked `requiresReportedClient: false`; their hooks must depend solely on verified
identity and request context. Model-owned property schemas retain their canonical
types and constraints. Projection may hide server-owned required fields, but does
not replace the canonical validator.

Projected input schemas may use static references within the document or an
embedded `$id` resource. Named draft-07 `$id` fragments and modern anchors are
aliases in their containing resource, so `#` and `#/...` still address that
resource's root. Dynamic, recursive, and unresolved external references fail
closed during catalog validation. Server-owned fields may only be hidden where
the root object contract can be compared without conditional or whole-object
ownership-sensitive constraints.
Draft-07 `$ref` siblings evaluated by the registry's Ajv, including `$id`
resource scope, are rejected during catalog validation because draft-07 clients
can ignore them while the runtime validator evaluates them.
The MCP-required root `type: "object"` is permitted; place other assertions on
the referenced target. Later-draft keywords and unknown extensions ignored by
the registry's draft-07 Ajv may remain beside `$ref`.

Structural diagnostics retain exact unknown property names and instance paths;
consumer report sinks must apply an aggregate size cap (the testing suite defaults
to one MiB) rather than silently shortening property names.

Task profile evidence distinguishes the creation handler from result persistence.
`handler` reports the creation callback's outcome; `task-result-storage: failed`
reports the first observed persistence failure for that request, including delayed
writes after creation returns. Retries do not repeat that failure event. It does
not reverse handler success or claim a final task status. Output validation still
runs for each attempted result before persistence.

Lifecycle evidence retains only recognized framework error codes; application-defined codes become `MCPFN_TOOL_ERROR`. Protocol error responses preserve the original application code and details.
