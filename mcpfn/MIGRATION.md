# Migrating an MCP server to McpFn

## 1. Remove hand-written protocol dispatch

Keep domain handlers and schemas, but replace custom initialize, tools, resources, prompts, tasks, ping, stdio framing, and Streamable HTTP parsing with an `McpFnRegistry` and `McpFnServer`. The official SDK owns those protocol paths.

## 2. Register the existing public contract

Preserve tool names and descriptions unless the change is intentional. Use object JSON Schemas, declare `additionalProperties`, add accurate annotations, and add output schemas wherever consumers rely on structured results.

Handlers should return MCP `CallToolResult` values. `structuredResult` emits both `structuredContent` and an equivalent JSON text block. Existing domain errors with a string `code` retain that code. Use `handleInvalidArguments` only when a package has an established validation envelope that must remain stable.

## 3. Build trusted context

Use `createMcpFnServer({ context })` to derive principals, workspace/tenant IDs, credentials, and request metadata from authenticated transport state. Never copy these values out of tool arguments.

## 4. Adopt the shared production client

Replace private stdio/HTTP clients with `McpFnClient` targets. Use
`McpFnTestClient` for local fixtures and `runMcpFnTargetSuite` for external
targets; both route through the same production session. Assert the real
initialize and capability boundary, not `registry.callTool` or handler
functions alone.

## 5. Commit the regression contract

Generate a manifest, review it, add semantic scenarios, and run official conformance for the deployed Streamable HTTP endpoint. Put manifest diff and scenarios in required CI.

## 6. Add HTTP authorization deliberately

Wrap the Web Standard handler with `@mcpfn/auth` when the endpoint is protected.
Supply an SDK-compatible token verifier, resource identifier,
authorization-server URLs, and required scopes. Client applications use
`McpFnOAuthClientProvider`, explicitly receive both callback `code` and `state`,
and choose memory-only or encrypted persistence. Hosted authorization servers
compose their existing identity and token systems through the compatibility
handler. Do not move outbound provider OAuth flows out of
`@superfunctions/oauth-*`; MCP resource-server verification and provider
account linking are separate boundaries.

## 7. Declare host requirements

Set `clientRequirements` for roots, sampling, or elicitation used by handlers. Add extension declarations for MCP Apps, then check the manifest against the intended host profile in CI. This turns a host capability mismatch into a pre-release failure instead of a runtime surprise.

## 8. Deploy to Cloudflare Workers or other edge runtimes

`@mcpfn/core` and `@mcpfn/auth` are self-contained: the MCP SDK and a single
pinned Zod runtime are inlined into their `dist` output. Bundle them into a
Worker directly, even when your application also depends on a different root
`zod` version. You do not need a bundler alias for `zod`/`zod/v4`, an import
condition override, or any other application-local shim.

Set `compatibility_flags = ["nodejs_compat"]` (or the equivalent
`compatibility_flags` array in `wrangler.jsonc`). The official MCP SDK uses
Node built-ins such as `node:crypto`, so a Worker without that flag will fail
module startup even though schema validation itself is edge-safe.

Serve MCP over the Web Standard handler (Streamable HTTP) and wrap it with
`@mcpfn/auth` when the endpoint is protected. Do not import
`@mcpfn/client/stdio`, `@mcpfn/cli`, `@mcpfn/testing`, or `@mcpfn/inspector`
from an edge bundle; those entries depend on Node-only capabilities such as the
stdio transport's `child_process`. The remote-only `@mcpfn/client` main entry
can be bundled into a Worker to call remote MCP servers over Streamable HTTP. Tool and prompt schema validation switches to
`@cfworker/json-schema` automatically on runtimes that forbid runtime code
generation, so no configuration is required. The `cloudflare:worker-startup`
step of `npm run gate:mcpfn-release` exercises this exact deployment shape under
the `workerd` runtime, including `@mcpfn/auth` and the `nodejs_compat` flag.

## Existing Superfunctions migrations

LangFn, MemoryFn, and ProbeFn migrations are outside this release. Their existing
MCP compatibility surfaces remain unchanged until each consumer is migrated and
its own regression suite is added to the release gate.

Run `npm run gate:mcpfn-release` after changes to the shared McpFn runtime or its
current DataFn adapter. Do not treat that gate as evidence for unmigrated consumers.

## Testing an existing non-McpFn server

Runtime migration is optional for regression adoption. Pin released
`@mcpfn/testing` and `@mcpfn/cli`, point `mcpfn test-target` at the existing
Streamable HTTP URL, and supply a bearer token or API key through a named
environment variable. Add the official conformance command for a protected
loopback test deployment and retain the bounded JSON/JUnit artifacts. This path
does not introduce a second server, registry, OAuth state store, or token
authority.

## Upgrading `@mcpfn/core` from 0.3 to 0.4

0.4.0 enforces server-owned arguments as a property of the canonical tool
rather than of one client profile. Server creation now throws for some
profile setups that 0.3.x accepted:

- **Conflicting ownership.** When any profile lists an argument in
  `serverOwnedArguments` for a tool, every configured profile must list the
  same argument for that tool and provide `enrichArguments`. Align the
  declarations, hide each owned field in every projection that returns the
  tool, and have each enricher supply the fields from trusted context. If
  profiles really need different ownership for one operation, register
  separate canonical tools.
- **Owned tools registered late.** Every tool named in
  `serverOwnedArguments` must be registered before the server is created;
  otherwise creation fails with `MCPFN_SERVER_ARGUMENT_TOOL_UNKNOWN`.
  Register those tools first.
- **Profiles changed after creation.** The server keeps the profile list and
  `unmatchedServerOwnedArguments` it was created with. If the host replaces,
  adds or removes profiles, or changes a profile's `serverOwnedArguments` or
  `unmatchedServerOwnedArguments`, every later request fails with
  `MCPFN_CLIENT_PROFILES_CHANGED`. Create a new server instead of changing
  the options in place.

If you call the profile helpers yourself, pass the registered tool as
`canonicalTool` to `enrichMcpFnClientProfileCall` when `tool` comes from
`buildMcpFnEffectiveCatalog`. Without it the helper reads ownership from the
projected schema, which hides the owned fields, and rejects the call with
`MCPFN_SERVER_ARGUMENT_NOT_REQUIRED`.

## Upgrading `@mcpfn/core` from 0.4.0 to 0.4.1

0.4.1 changes what happens when a host closes a stateful Streamable HTTP
session's own server (the one `configureRequestServer` receives). It now ends
the session as closing the parent server and DELETE already did. No option or
type changes.

- **The session ends at once.** Its ID stops working as soon as the close
  starts: later requests receive HTTP 404 and are not dispatched. In 0.4.0 they
  were dispatched until the transport had closed.
- **A close that fails still ends the session.** When `close()` rejects, for
  example because a host's `protocol.close()` wrapper throws, `onsessionclosed`
  still runs and the slot is freed. In 0.4.0 the session could stay open. The
  same holds when the wrapper returns without closing the transport.
- **A close during `configureRequestServer` creates no session.** The request
  that initializes the session receives HTTP 503. In 0.4.0 it still created one.

As before, `onsessionclosed` runs once per session, also when closes and DELETE
requests overlap. A close can resolve before that hook has finished; the
session's slot stays held until it has.

## Upgrading `@mcpfn/core` from 0.4.1 to 0.4.2

Stateful Streamable HTTP session cleanup closes the transport and ends open
streams even if a host's `protocol.close()` wrapper throws or skips the close.
A transport connected after its session starts closing is also closed, and
the initialization still returns HTTP 503.
