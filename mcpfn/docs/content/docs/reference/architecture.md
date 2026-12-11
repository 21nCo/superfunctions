---
title: Architecture
description: "How the McpFn packages are layered, and what each one is responsible for."
---

McpFn separates protocol correctness from product correctness and gives every
client-side tool one session engine.

```text
MCP client
   |
official MCP SDK transports and protocol lifecycle
   |
OAuth resource-server wrapper -> validated authInfo
   |
McpFnServer -> trusted request context and client-mediated requests
   |
verified identity -> client profile -> visibility -> projected catalog
   |                                      |
   +------ trusted argument enrichment ---+
   |
McpFnRegistry -> tools/resources/prompts/tasks -> domain handlers
   |                                      |
explicit domain tool                 DatafnExecutor
                                          |
                             DataFn auth, namespace, policy,
                             hooks, rate limits, idempotency

application / CLI / test / inspector
   |
McpFnClient capability facades and lifecycle diagnostics
   |
McpFnTarget: stdio | Streamable HTTP | custom
   |
official MCP SDK client transports and OAuth orchestration
```

## Runtime ownership

The official `@modelcontextprotocol/sdk` owns initialization, JSON-RPC dispatch, stdio framing, Streamable HTTP, capability negotiation, ping, and protocol errors. McpFn does not carry a second MCP protocol implementation.

`McpFnServer` owns server identity, capability derivation, request-context
construction, authenticated client-profile selection, effective catalog
projection, trusted call enrichment, pagination, dispatch, error
normalization, client-mediated roots/sampling/elicitation, notifications, and
transport connection lifecycle. One `McpFnServer` instance connects to one
transport. A host accepting multiple connections creates one server instance
per connection while sharing the immutable registry.

`McpFnRegistry` owns the application contract. It registers tools, exact resources, URI-template resources, prompts, completions, subscriptions, and task-capable tool handlers. Ajv validates tool and prompt inputs. URI templates are parsed once at registration. Task-capable tools require an explicit SDK `TaskStore`. MCP App links are validated across the full registry before a server or manifest is created.

`McpFnServerDeclaration` is the side-effect-free application facade. It owns a
registry, identity, transports, extensions, and client requirements; the same
declaration creates manifests and per-connection server runtimes. Existing
`McpFnServer` construction remains supported.

## Client and session ownership

`@mcpfn/client` owns target description, connection state, initialization,
complete inventory pagination, tool/resource/prompt/task facades, explicit
authorization callback completion, explicit reconnection, and bounded redacted
diagnostics. It uses official SDK transports and protocol objects. It may retry
connection establishment when configured; it never replays a caller's tool or
other capability operation.

The testing package wraps this production client for in-memory and external
targets. The inspector records its diagnostics and invokes its facades. The CLI
constructs its stdio or HTTP targets. This one-way dependency rule prevents
test-only, inspector-only, or command-line protocol forks.

An authenticated external target is URL plus credential provider, not a server
implementation contract. The provider acquires bounded headers for one target
open and may revoke and dispose them. The shared target refuses redirect
following, omits headers from descriptors and reports, releases once across
success or failure, and delegates all MCP lifecycle behavior to
`@mcpfn/client`.

Testing failures retain a machine-readable phase and classify the failing layer
as McpFn preflight, authorization server, resource server, MCP initialization,
scenario, or upstream conformance. Target-suite JSON and JUnit serializers apply redaction
and aggregate bounds after serialization and include the testing package, report
schema, and Node runtime versions.

## Authorization ownership

The official SDK owns RFC discovery, DCR, PKCE construction, token exchange,
refresh, and transport challenge handling. `@mcpfn/auth` supplies secure state
and integration policy:

- exact redirect matching with only the RFC 8252 loopback-port exception;
- callback-state correlation before token exchange;
- memory-only credentials by default or application-supplied encrypted storage;
- redacted, bounded diagnostics and read-only discovery probes;
- protected-resource verification and conversion to trusted SDK `authInfo`;
- hosted metadata, registration, and authorization-request compatibility while
  login, consent, signing, token issuance, and durable identity stay with the
  host application.

Client ID Metadata Document fetching is HTTPS-only, size-bounded, and requires
an application allow-policy before any external URL is fetched. Additional
advertised grant types do not invalidate a client that supports the requested
authorization-code flow.

## Manifest compatibility

`createManifest` emits code-unit-sorted tool, resource, template, and prompt inventories plus a SHA-256 hash over a canonically ordered JSON representation. Object-valued capabilities, client requirements, and extensions retain their supplied insertion order in the returned body; their order does not affect the hash. `diffManifests` classifies changes as:

- `breaking`: removed tools/support, removed properties when the remaining fallback schema (`additionalProperties` or a matching `patternProperties` entry) is incompatible with the old property in that direction (for inputs, the fallback no longer accepts former values; for outputs, the fallback permits values the old property excluded) or the property was a required output, narrowed input enums, widened output enums, tighter input constraints, relaxed output constraints, newly required inputs, required output additions, and any output property added to a previously closed schema;
- `additive`: added tools, optional input properties that the previous fallback schema already accepted (an optional input property that narrows the accepted fallback is breaking), optional output properties accepted by a previously open schema, widened input enums, relaxed input constraints, and added protocol/transport support;
- `behavioral`: titles, descriptions, or annotations that can alter model tool selection without changing JSON validity.

The diff is deliberately structural. Semantic scenarios are still required for authorization decisions, version resolution, idempotency, side effects, error envelopes, and result meaning.

## Authenticated client-profile compatibility

Client profiles are an opt-in production runtime contract, not a host-profile
alias or test shim. Profile selection receives only a verified identity
resolved from trusted request context. Self-reported `initialize.clientInfo`
and protocol capabilities are passed separately to projection and enrichment
hooks as compatibility inputs and cannot select a trusted profile.

The request lifecycle is fixed:

1. construct trusted context and resolve verified identity;
2. apply canonical `toolVisibility`;
3. project and deterministically sort the effective catalog;
4. require a called tool to be present in that same effective catalog;
5. reject model-supplied server-owned fields and enrich them from trusted context;
6. run canonical Ajv input validation, the handler, and output validation.

Profile projection cannot invent or rename tools. A canonical required field
removed from the model-visible schema must be declared server-owned and restored
by the profile enricher. Missing trusted context, forged fields, and asymmetric
contracts fail before handler execution. Without a matching profile, the
canonical catalog and arguments are unchanged, except that by default
(`unmatchedServerOwnedArguments: "reject"`) tools any profile gives
server-owned arguments are hidden and answer like unknown tools; `"allow"`
keeps them, with their arguments passed through.

Projection supports static references to schema locations in the input document
or its embedded `$id` resources. Draft-07 fragment-only `$id` values and modern
`$anchor` values name locations within their containing resource; they do not
become JSON Pointer roots. Dynamic or recursive references and unresolved
external resources are rejected before the catalog is advertised. Ownership
projection also rejects conditional or whole-object constraints whose behavior
cannot be preserved by removing declared root fields. This is a bounded
structural compatibility contract, not a claim of arbitrary JSON Schema
equivalence.
Draft-07 `$ref` objects with siblings evaluated by the registry's Ajv, including
`$id` resource scope, are excluded from projection: draft-07 clients ignore
those siblings while the runtime validator applies them. The MCP-required root
`type: "object"` is the only permitted assertion sibling; place other constraints
on the referenced target. Later-draft keywords and unknown extensions ignored
by the registry's draft-07 Ajv may remain beside `$ref`.

Schema failures retain bounded structural diagnostics: instance path, schema
path, validation keyword, rejected additional property, and missing required
property. Values are excluded. Optional lifecycle evidence likewise contains
only profile references, tool names, stage, result, codes, and structural
issues; evidence-sink failures cannot alter request behavior.

## OAuth sessions across workers

This is the full contract behind the [multi-worker summary in the authorization reference](/docs/reference/auth#several-workers-and-restarts). You need it when you implement your own `McpFnOAuthSessionStore` or debug a race.

Every worker that serves a session builds its own provider over the same
store, for example `createEncryptedMcpFnOAuthSessionStore()` over a shared
database table. Each `state()` call stores its own pending authorization,
keyed by a hash of the state value; the authorization request then binds the
PKCE verifier whose challenge it carries. The first binding is final: opening
the same request again is harmless, a different challenge for the same state
fails with `MCPFN_PKCE_VERIFIER_CONFLICT`, and a binding never recreates an
authorization a callback already took. Any worker can complete the callback,
including after the worker that started it restarted, and starting another
authorization does not replace it. A pending authorization expires after 10
minutes (`pendingAuthorizationTtlMs`) and is accepted once: an expired state
fails with `MCPFN_STATE_EXPIRED`, and an unknown, already completed, or
retried state with `MCPFN_STATE_UNKNOWN` (both `McpFnOAuthStateError`;
earlier versions reported a mismatched state as `MCPFN_STATE_MISMATCH`). A
failed callback leaves the session's other pending authorizations in place,
and a callback that did not take an authorization never abandons the one
another callback took. `invalidateCredentials("all")` (or `"state"` or
`"verifier"`) retires all pending authorizations on every worker; a callback
that took its authorization before then stores no tokens afterwards. Its code
is not exchanged when `codeVerifier()` runs after the clear, or when its token
request goes through `coordinateFetch()`, which checks the exchange again right
before sending it; a request already sent when the clear lands still reaches
the authorization server, and its tokens are refused. A token request sent
through `coordinateFetch()` completes the authorization whose PKCE verifier it
carries, even if the same provider started another authorization meanwhile. The record store receives `retainUntil` as a put option,
24 hours (`MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS`) after the
authorization expires, and may delete the record then; a callback later than
that is reported as unknown. The encrypted session does not depend on the
hint being honoured: it deletes expired, retired and abandoned pending records
itself (see the bound below). One provider instance completes one callback at
a time: `@mcpfn/client` targets run the callbacks of every target sharing a
provider one after another; when calling the SDK's `finishAuth()` directly,
do the same. A clear made through a provider also refuses the exchange that
provider has under way. With a versioned store an exchange writes its tokens
with one compare-and-set conditioned on both the token version and its
authorization's pending generation, so once a clear has retired the
authorization its tokens never land, even if the worker stops right after.
Without versioning, a clear that commits while an exchange writes its tokens
removes them again; it does not put back the tokens they replaced, since the
clear may have removed those.

An authorization still pending in the single state and verifier slots of a
version before 0.2.0 when the upgrade is deployed is completed once, by the
callback presenting its state; both slots are then emptied. Its verifier is
read before its state is taken, so a read that fails leaves it for a retried
callback. On a versioned store the verifier is handed over only while it is
still the one read with the state, and an authorization a pre-0.2.0 worker
starts meanwhile keeps its slots. Those slots record
no start time, so the legacy authorization stays acceptable only until the
session starts its next authorization (or clears its pending
authorizations), which empties the state slot, as starting another
authorization did before 0.2.0. Starting an authorization fails when the
slot cannot be emptied, and a clear empties the slots before it retires
pending authorizations, so a legacy callback never completes after either.

Token refresh is single-flight per session. Token requests the MCP SDK sends
through `provider.coordinateFetch()` are coordinated: concurrent refreshes
from one token version on a provider share one request, and with a versioned
store only the worker holding the session's refresh claim presents the
refresh token. The session has one claim: no worker takes it while another
holder's claim on any token version is live. The holder sends only while its
claim is held with a quarter of its lifetime to spare and renews it while its
request is outstanding (only while it still holds it), so no other worker
presents the same refresh token meanwhile. A sent request is never
abandoned: the authorization server may already have consumed the refresh
token, so its response is applied against the token version it started from
even if the claim could not be renewed. A rotation the server accepted whose
write fails is retried, with capped backoff and no attempt limit, until the
claim deadline: one claim lifetime after the response arrived, or earlier if
the claim's renewals failed and it lapses sooner. Renewal continues and the
claim is kept meanwhile; if the write still fails at the deadline, the claim
is left to expire rather than released, and the error is surfaced. Before
its request leaves, the holder records in its claim, with a conditional
update, that the request was sent; when that write fails, nothing is sent.
No worker takes over an expired claim that records a sent request for the
token version still stored, since the server may have consumed that refresh
token: it waits one more claim lifetime, re-reading the tokens, and uses the
holder's rotation if it is stored meanwhile. Otherwise it answers
`invalid_grant` and reports `MCPFN_OAUTH_REAUTHORIZATION_REQUIRED`; the
SDK's invalidation removes that token version and the session authorizes
again (a rotation the holder stores later still replaces the removal). A
claim made for an older token version never replaces such a claim while its
token version is still stored, or was removed by a rejection the holder's
rotation may still replace; that worker answers with the stored tokens
instead. Only a well-formed OAuth error from the token endpoint (status 400,
or 401 with `invalid_client`, with a non-empty `error` code and any
`error_description` and `error_uri` of RFC 6749's characters; a 400
`invalid_grant` included) releases a sent request's claim, so
another worker may present that refresh token again. Any other answer,
including one whose fields the check cannot verify, keeps the claim. A
rotation that is stored releases it, and so does a refresh that fails
before it is sent. On a compare-and-set
store a token endpoint redirect is never followed: a refresh is sent with
`redirect: "manual"`, and one answered with any 3xx, or with an answer
without tokens that a fetch following redirects anyway reached, keeps its
dispatched claim, nothing more is sent for it, and `coordinateFetch()`
rejects with `MCPFN_OAUTH_REFRESH_REDIRECTED`, which is not an OAuth error,
so the SDK clears nothing. A rotation such a fetch delivers is stored. (Binding a redirect's follow to its
original claim is not supported; on a last-writer-wins store redirects are
left to the SDK.) `coordinateFetch()` classifies and sends a copy of each
request taken when it is called: a plain copy in which each option, own
or inherited, is read once, and only the options captured then are sent: a
change the caller makes afterwards to its init, form, headers or URL object
is not sent. On a compare-and-set store, a
refresh whose form is serialized (a string, bytes or a `Blob` declared as a
URL-encoded form) is refused unsent with `MCPFN_OAUTH_REFRESH_SUPERSEDED`; a
stream body is not inspected. While a claim is kept, an `invalid_client`,
`unauthorized_client` or `invalid_grant` answer is reported to the SDK as
`server_error`, so the SDK does not clear the session's credentials. Any other answer (a malformed
body, another 401, or a gateway or proxy error, with a JSON body or not)
and a request that fails with no answer once it was sent (a transport error,
or a body that cannot be read) keep its dispatched claim: the server may have
consumed the refresh token, so no worker presents it again, and the session
needs a new authorization unless a late rotation is stored. Callers on one provider share one refresh request,
sent with a signal the request owns: a caller's abort rejects only that
caller's wait, with its own reason. Before the request is sent, it stops
(releasing its claim, or taking none while it waits on another worker's
claim) once every caller has aborted; once sent, it is read and its rotation
stored whoever stopped waiting, and it is aborted, keeping its dispatched
claim, only one claim lifetime after its last caller left. On a
last-writer-wins store the SDK saves a rotation, so one whose callers all
aborted is not stored. The holder's release first waits for its own claim
renewal still in flight (at most until the claim's held-until), so that
renewal cannot leave the claim in place. If the release still fails (a store
error), the claim lapses after one claim lifetime; when its request was
dispatched, the session then needs a new authorization, because no worker
presents that refresh token again. A response lost in transit after the server accepted the
refresh is a limit of the protocol: that rotation is lost and the session
needs a new authorization. Claim expiry compares the clocks of different
workers: keep them within a quarter of `refreshClaimTtlMs` of each other. The other workers wait until the
stored token version moves on and then use the stored tokens, whether or not
the refresh token changed, so their `auth()` also ends `AUTHORIZED` without a
second request. A worker whose token version was removed by another worker's
rejection keeps waiting while a claim is live, since the holder's accepted
rotation can still replace the removal. A response is checked against the OAuth token schema before
anything is stored, and stored only over the token version its request
started from; a response that arrives after a sign-out or a newer
authorization is not stored, and the request is answered with the session's
current tokens, or with `invalid_grant` when it holds none. When the
authorization server rejects a refresh token, only the token version that
presented it is removed; tokens stored meanwhile are kept. A rotation the
server accepted replaces a removal caused by another worker's rejection of
the same refresh token, but never a sign-out or a newer authorization.
`streamableHttpTarget()` from `@mcpfn/client` uses `coordinateFetch()`
automatically. When calling the SDK's `auth()` directly, pass
`fetchFn: provider.coordinateFetch()`, or give the transport
`fetch: provider.coordinateFetch()`. A claim lasts 30 seconds without renewal
(`refreshClaimTtlMs`); a waiting worker gives up with
`temporarily_unavailable` after twice that, and a claim left by a worker that
stopped before sending its request is taken over once it expires.

`invalidateCredentials("tokens")` is how the SDK reports a rejected grant. A
rejection that came through `coordinateFetch()` removes the version it was
rejected at, recording it so that a coordinated refresh of that version the
server accepted can still store its rotation, and a rejected code exchange
removes nothing. A rejection recorded before `invalidateCredentials("all")`
never removes the tokens of a later authorization. With a versioned store, a
call that no coordinated rejection accounts for (a refresh sent without
`coordinateFetch()`, or a direct call) removes nothing, since it cannot tell
which token version it is about (diagnostic `MCPFN_OAUTH_REFRESH_SUPERSEDED`);
without versioning it removes the stored tokens, unless this provider instance
handed out the verifier of a code exchange it sent without
`coordinateFetch()` (a verifier an interrupted callback left in the store
never counts). To remove tokens so that
nothing restores them, use `invalidateCredentials("all")`, `revoke()` or the
store's `clear("tokens")`.

Make the record store versioned: set `versioned: true`, return each record's
`version` from `get()`, and make `put(key, record, { expectedVersion })` write
only while the stored version matches (`null`: no record) and resolve `false`
otherwise. Versions must change on every write and never repeat for a key,
even after a delete. Each `put()` replaces the record's `retainUntil` hint: a
put without one keeps the record until it is deleted. Honouring the hint is
optional. The encrypted session
passes an explicit hint on every refresh-claim write, so a claim that records
a sent request is retained 24 hours
(`MCPFN_DISPATCHED_REFRESH_CLAIM_RETENTION_MS`) past its expiry even on a
backend that keeps an earlier hint when a put omits it.
`new MemoryMcpFnOAuthSessionStore({ consistency:
"compare-and-set" })` is versioned within its process; by default it is
last-writer-wins, as in 0.1.0, so the SDK's own refreshes through it need no
`coordinateFetch()`. Without compare-and-set (including a provider's private
store), a refresh that `coordinateFetch()` shares stays joinable after its
answer arrives until the SDK saves the rotated tokens, the tokens are removed,
or one claim lifetime passes: a refresh that starts on the same provider in
between gets the same answer instead of presenting the consumed refresh token
again. A refresh that fails is not shared with later ones. A versioned encrypted session keeps its pending-authorization
generation in the token record, so a token write can be conditioned on it.
A memory store, including the private one of a provider created without a
`store`, holds at most 64 pending authorizations. When it is full, starting
another drops the expired ones; if all 64 are still live, `state()` fails
with `MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT` and every sign-in in progress
stays valid. The encrypted session applies the same bound through one
encrypted index record per session (`<namespace>:pending-index`) that lists
the pending records it created. Each start deletes the records of retired
generations and of authorizations past their 24-hour retention grace, and, at
64 listed records, those that have expired; if all 64 are still live, the start
fails with the same error and no live sign-in is dropped. A clear that retires
pending authorizations (`"all"`, `"state"` or `"verifier"`) deletes every
listed record of the retired generations, and a callback, or an exchange
finished without one, reclaims its own entry. A start lists its record
before writing it and checks the index again after the write: a record whose
generation a clear retired in between is deleted, and, on a versioned store,
so is one whose entry is no longer listed. A reclaimed entry is not dropped
at once: it stays in the index, marked reclaimed, and every later change of
the index (a start, a clear, a callback) deletes its record again. A record
write still under way when its entry was reclaimed is therefore deleted by
the next change, even when the worker that wrote it lost the put's
acknowledgement or stopped before it could check the index. A reclaimed
entry is dropped, with a final delete, once its authorization is 24 hours
past its expiry (checked by starts), or once 64 newer reclaimed entries whose
record was deleted are listed (the oldest goes first). Reclaimed entries
whose record was deleted do not count toward the 64. A start whose record
write fails keeps its entry, because the record may have been stored; the
entry counts until the authorization expires and is reclaimed then. A record
whose delete fails stays listed, counts toward the 64 and is tried again by
the next change; while such records fill the bound, starts fail with the same
error rather than exceed it. The index thus holds at most 64 entries that are
live or whose record could not be deleted, plus at most 64 reclaimed entries
whose record was deleted: 128 entries. On a versioned record store the index
is written with compare-and-set, so concurrent changes on several workers keep
every entry, and at most 64 pending records exist even when the store ignores
`retainUntil`, such as one written before 0.2.0, apart from records written
after their entry was reclaimed, which last until the next change. The one
exception is a record write that lands after its reclaimed entry was dropped
(more than 24 hours past the authorization's expiry, or after 64 newer
reclaims): that record is left unlisted.
Without versioning the index is last-writer-wins: concurrent changes on
several workers can overwrite each other's entries, so more than 64 records
can exist. A start, and a binding of the PKCE verifier (which rewrites the
record without a condition), list their own record again when they find its
entry missing after the write, but an entry lost to a later concurrent index
write is not restored: if that authorization is then abandoned, its record is
never deleted by the session (a store that ignores `retainUntil` keeps it).
The authorization itself still completes.

> **Warning:** a record store without `versioned: true` is last-writer-wins.
> Refreshes on different workers can each present the refresh token and
> overwrite each other's rotation, and two workers can both accept one
> callback. Use it for a single worker only.

> **Warning:** with a store you pass in that is versioned, token refreshes
> must be sent through `coordinateFetch()`. Without it a provider cannot tell
> which token version a refresh response or rejection belongs to, so it never
> applies one: saving such a response fails with
> `MCPFN_OAUTH_REFRESH_SUPERSEDED` and keeps the stored tokens, and the SDK's
> invalidation that follows removes nothing. A provider created without a
> `store` keeps its session in a private memory store that no other worker
> can write; its refreshes are last-writer-wins among themselves, as before
> 0.2.0, with or without `coordinateFetch()`. A response saved while a code
> exchange that bypassed `coordinateFetch()` is under way is taken as that
> exchange.

A custom `McpFnOAuthSessionStore` gets these guarantees by implementing the
optional `savePendingAuthorization`, `getPendingAuthorization`,
`bindPendingAuthorization`, `takePendingAuthorization`,
`deletePendingAuthorization` and `getPendingAuthorizationGeneration`
operations (and `takeLegacyPendingAuthorization` to complete authorizations
left by an earlier version), and by declaring `consistency:
"compare-and-set"` with `getTokenRecord()`, `compareAndSetTokens()`,
`claimTokenRefresh()`, `renewTokenRefresh()` and `releaseTokenRefresh()`.
`claimTokenRefresh()` must resolve `"dispatched"`, storing nothing, while
another holder's expired claim for the same token version records
`dispatched`, and keep such a claim until it is released or replaced. It
must also resolve `false`, storing nothing, for a claim on a different token
version while another holder's expired dispatched claim names the token
version still stored (or the `rejectedVersion` of a stored removal), judged
against the current token record; `renewTokenRefresh()` must store every
field of the claim it is given, and `releaseTokenRefresh()` must remove the
holder's claim even when a write to it (such as that holder's renewal) lands
while the release runs, rejecting only when it could not remove it.
`clear("all" | "state" | "verifier")` must empty the single state/verifier
slots it covers before it retires the pending authorizations, and with
`"all"` remove the client registration before that and retire them and
remove the tokens in one write. A store that bounds its pending
authorizations must refuse a new one while it is full of live ones, never
drop a live one to make room.
`compareAndSetTokens()` must honour `pendingGeneration` atomically with its
version check. Removing tokens must write
a new version, and a removal written with `rejectedVersion` reports it from
`getTokenRecord()`. Without the pending-authorization operations it keeps one
pending authorization per session in `setState()`/`setCodeVerifier()`,
without expiry.

## DataFn integration

`DatafnServer.executor` is an in-process boundary over the same query, mutation, transaction, and search handlers used by HTTP. It preserves authorization callbacks, namespace and actor derivation, schema permissions, plugins, rate limits, payload limits, and DataFn error envelopes.

`@mcpfn/datafn` consumes that executor. It never accepts tenant, principal, namespace, or DataFn `clientId` values as tool arguments. Reads default on only after a resource is explicitly exposed; writes never default on.

## Security invariants

- Treat names, descriptions, annotations, schemas, and output shapes as versioned public contracts.
- Build trusted context from the transport/authentication layer, not model-provided arguments.
- Select client profiles only from verified identity; client names and capabilities are forgeable compatibility inputs.
- Reject forged server-owned arguments before canonical validation and fail closed when enrichment lacks trusted context.
- Keep `additionalProperties: false` unless unknown keys are an intentional contract.
- Prefer explicit output schemas for stable consumers.
- Mark destructive and read-only annotations accurately; they influence client UX but do not replace server authorization.
- Do not expose DataFn fields that its resolved read/write capabilities reject.
- Require OAuth resource indicators and scopes at the HTTP boundary; never infer identity from model arguments.
- Treat MCP Apps as untrusted HTML and declare the narrowest CSP and permissions.
- Never write authorization codes, states, verifiers, tokens, cookies, or URL
  credentials to diagnostic, inspection, or test artifacts.
