# `@mcpfn/auth`

OAuth integration for MCP clients, resource servers, and hosted authorization
systems. Protocol mechanics remain in the official MCP SDK.

```ts
import { createOAuthResourceServerHandler } from "@mcpfn/auth";

const mcp = await server.createWebStandardHandler({ enableJsonResponse: true });
const fetch = createOAuthResourceServerHandler(mcp, {
  resource: "https://api.example.com/mcp",
  authorizationServers: ["https://login.example.com"],
  scopesSupported: ["mcp:read"],
  requiredScopes: ["mcp:read"],
  verifier,
});
```

The verifier's `AuthInfo` must carry an `expiresAt` in the future and a
`resource` equal to the configured resource. Tokens without `expiresAt` are
refused unless `allowTokensWithoutExpiry: true` is set.

Enterprise-managed authorization helpers advertise the stable ID-JAG grant profile in authorization-server metadata and build the request metadata used by supporting clients.

## AuthFn token authority

`createAuthFnTokenAuthority(provider)` lets an MCP endpoint accept access
tokens issued by an AuthFn OAuth provider (`@authfn/oauth-provider`). Its
`protect(mcpHandler, options)` serves RFC 9728 protected-resource metadata
naming the AuthFn issuer at the resource's well-known URL, so MCP hosts
discover, register and authorize against AuthFn, and passes requests whose
Bearer token AuthFn reports active for this resource to the MCP handler with
`authInfo` (`clientId`, the granted `scopes`, `resource`, `expiresAt` and
`extra.subject`, the AuthFn user ID).

```ts
import { verifyOAuthAccessToken } from "@authfn/oauth-provider";
import { createAuthFnTokenAuthority } from "@mcpfn/auth";

// In the AuthFn server's process, against its database:
const authority = createAuthFnTokenAuthority({
  issuer: "https://auth.example.com",
  verifyAccessToken: (token, { resource }) =>
    verifyOAuthAccessToken({ database, namespace: "authfn" }, token, { resource }),
});
// Or remotely, through RFC 7662 introspection with the resource's secret:
// createAuthFnTokenAuthority({
//   issuer: "https://auth.example.com",
//   introspection: { endpoint: "https://auth.example.com/auth/oauth/introspect", secret: env.MEMOTRON_INTROSPECTION_SECRET },
// });

const fetch = authority.protect(mcp, {
  resource: "https://memotron.example.com/mcp",
  scopesSupported: ["memotron:read", "memotron:write"],
});
```

- `resource` must be an HTTPS URL, as RFC 9728 requires. For local tests,
  `allowInsecureLoopbackResource: true` (in `protect()` or `verifier()`
  options) also allows `http://` on `localhost`, `127.0.0.1` or `[::1]`;
  plain HTTP on any other host is refused.
- `resource` must be written in its normalized form (as `new URL(resource).href`
  prints it, without credentials or a fragment), the form the metadata advertises and MCP
  clients send as RFC 8707 `resource`; configure the same string as the AuthFn
  resource. Any other spelling throws, with a message that does not repeat
  the URL.
- Every request asks AuthFn; nothing is cached, so a revoked grant or token
  stops working on the next request. A token is accepted only when AuthFn
  reports it active for exactly this resource and its `expiresAt` (or `exp`) is
  in the future (by the `clock` option in `protect()`); a token for another audience, an expired token and a token of
  a revoked grant are answered 401 `invalid_token`.
- When AuthFn cannot be asked (`verifyAccessToken` throws; introspection fails,
  times out after `timeoutMs` (a whole number of milliseconds, default 5000,
  covering the request and the body even when a custom `fetch` ignores the
  abort signal; an answer, active or not, whose reading completes later, by a
  monotonic clock, is discarded), redirects, answers other than 200
  or with a body that is not a JSON object), the endpoint answers 503
  `temporarily_unavailable` without calling the MCP handler, so clients keep
  their tokens. Introspection never follows redirects. Its endpoint must use
  HTTPS (`allowInsecureLoopback` allows `http://` loopback for local tests) and
  its secret must be an RFC 6750 `b64token`.
- Scopes are passed through, not enforced at the endpoint: gate tools on
  `extra.authInfo.scopes`, for example with `@mcpfn/datafn`'s `sessionScopes`,
  which understands `<app>:*` and `*`.
- Give the issuer exactly as AuthFn publishes it (`environment.issuer`, or a
  region's `issuer`), for example `https://auth.example.com` or
  `https://auth.example.com/`. It is advertised verbatim in
  `authority.issuer` and the metadata's `authorization_servers`, because
  RFC 8414 clients compare it exactly with AuthFn's metadata. It must be an
  HTTPS URL (or `http://` loopback with
  `allowInsecureLoopbackAuthorizationServers`) spelled in full: `https://` or
  `http://`, a host and an optional path, without credentials, a query or a
  fragment. Spellings that URL parsing would repair, such as
  `https:auth.example.com` or `https://@auth.example.com/`, are refused.
- `authority.verifier(resource, { invalidTokenError })` returns the MCP SDK
  `OAuthTokenVerifier` for hosts that use the SDK's `requireBearerAuth`. Pass
  `InvalidTokenError` from the same `@modelcontextprotocol/sdk` copy as that
  middleware: it recognizes only its own class, and `@mcpfn/auth` inlines a
  separate SDK copy. An inactive, other-audience, expired or revoked token
  rejects with that class (401 `invalid_token`); a provider that cannot be
  asked rejects with its own error.

  ```ts
  import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
  import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";

  app.use("/mcp", requireBearerAuth({
    verifier: authority.verifier("https://memotron.example.com/mcp", {
      invalidTokenError: InvalidTokenError,
    }),
  }));
  ```

## Client provider

`createMcpFnOAuthClientProvider()` implements the official
`OAuthClientProvider`. It validates the requested redirect against registered
metadata before opening a browser, correlates callback state, stores PKCE and
tokens in memory unless an encrypted store is supplied, classifies token
exchange/refresh/revocation diagnostics, and redacts credentials.
Stored tokens and client information keep the `issuer` the MCP SDK records,
so refresh tokens and client secrets are only presented to that authorization
server during OAuth. The access token itself is sent to the MCP server the
provider is used with, so give each MCP resource its own credential store (or
encrypted-store namespace). Tokens saved without an
`issuer` (by an earlier version) are returned without their refresh token, so
the client authorizes again when the access token expires, and confidential
client information (with a `client_secret`) saved without an `issuer` is not
returned, so the client registers again; neither secret is presented to
whichever authorization server an MCP server names. Store pre-registered
confidential clients with their `issuer`. Callback `state` is checked by this provider's
`validateAuthorizationState()`; a plain SDK provider without that method gets
PKCE protection only.

```ts
const provider = createMcpFnOAuthClientProvider({
  redirectUrl: "http://127.0.0.1/callback",
  clientMetadata: {
    redirect_uris: ["http://127.0.0.1/callback"],
    response_types: ["code"],
    grant_types: ["authorization_code", "refresh_token"],
  },
  openAuthorization: (url) => browser.open(url),
});
```

Pass it to `streamableHttpTarget`. Complete interactive authorization with
`client.completeAuthorization({ code, state })`; a missing or mismatched state
fails before token exchange. Dynamic loopback ports are accepted only when the
registered URI omits the port. Other redirect URIs require exact equality.

### Several workers and restarts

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
fails with the same error and no live sign-in is dropped. A start whose state
(from the `state` option) names a live pending authorization fails with
`MCPFN_OAUTH_PENDING_STATE_IN_USE` and leaves that authorization intact; the
encrypted session also refuses a state whose earlier record is still listed
(within its retention grace after it was completed, cleared or expired), so
cleanup of the earlier flow can never remove the new one. Use a new state for
each authorization. A saved client registration replaces the session's (last
writer wins). Each authorization request binds the registration it names to its
pending authorization. A callback validated with
`validateAuthorizationState(state)` completes its code exchange through
`authorizationProvider(state)`, a view of the provider whose
`clientInformation()` answers that bound registration: the SDK checks its
issuer, chooses its client authentication method from the server's metadata
and exchanges the code with it on any worker, however the session's
registration changed meanwhile (replaced, also for another issuer, or
cleared).
`@mcpfn/client` targets use it automatically, for the callback's exchange
only; with the SDK directly, a validated callback must pass it to `auth()`
(or the transport's `finishAuth()`) for that exchange. A code exchange that
presents another client than the registration its flow bound (the SDK's
`finishAuth()` on the provider itself after the session's registration
changed, say) is never sent: it fails with `MCPFN_OAUTH_FLOW_CLIENT_MISMATCH`.
An HTTP Basic `client_id` is read as the SDK sends it, unencoded; with an
`addClientAuthentication` hook it is form-url-decoded first, as RFC 6749
section 2.3.1 has the hook send it. A Basic header that cannot be decoded
never matches.
Outside such a callback, `clientInformation()` answers the session's
registration: starts and refreshes present it, and tokens are stored without
a registration. Tokens obtained under a registration the session no longer
holds are refreshed with the session's registration, which the authorization
server may refuse (`invalid_grant`), and the session then authorizes again.
Token requests go
out as the SDK built them. A request naming a client the provider never read
or saved binds none, and its callback uses the registration
`clientInformation()` answers, as one started before 0.2.0 does.
A clear that retires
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

Native private-use redirects use RFC 8252's reverse-domain scheme policy by
default, accepting values such as `com.example.app:/oauth/callback`. Hosts can
set `redirectPolicy.privateUseSchemePolicy: "disabled"` to reject all native
schemes, or opt into `"compatible"` for well-formed non-web schemes used by
native clients and name those schemes explicitly, for example
`compatiblePrivateUseSchemes: ["cursor"]` for
`cursor://anysphere.cursor-mcp/oauth/callback`. Compatibility mode still rejects
web, network, launcher, and dangerous schemes, non-loopback HTTP, credentials,
fragments, wildcards, and malformed or opaque callbacks. Authorization always
requires exact matching; dynamic-port matching remains restricted to loopback
HTTP. Successful dynamic
registrations expose compatibility scheme names and counts through the hosted
authorization diagnostics hook so hosts can audit use without recording callback
queries.

The deprecated `allowPrivateUseSchemes` boolean remains accepted for 0.0.3
callers: `false` maps to `disabled` and `true` maps to `rfc8252`. When neither
field is provided, 0.0.4 defaults to `rfc8252`.

## Hosted compatibility

`createMcpAuthorizationCompatibilityHandler()` publishes authorization-server
metadata and composes DCR, pre-registration, Client ID Metadata Documents,
authorization-code + PKCE request validation, typed token exchange, serialized
refresh rotation, and revocation endpoints. Metadata is derived from the token
authority callbacks and declared client-auth methods, so unsupported grants or
methods are never advertised. McpFn parses and validates endpoint requests;
the host application's callbacks remain authoritative for login, consent,
durable clients, code issuance, signing, token values, and revocation state.
External Client ID Metadata Documents require an explicit URL allow-policy.
McpFn disables automatic redirects, reapplies that policy at every redirect,
streams responses through a byte cap, and applies a ten-second deadline by
default. `maxBytes`, `timeoutMs`, and `maxRedirects` can tighten those bounds.
A Client ID Metadata Document must contain a `client_id` equal to its URL, be
served with a single `application/json` media type, and use
`token_endpoint_auth_method` `none`. Per the draft, when
`token_endpoint_auth_methods_supported` is present it must be a nonempty list of
strings containing any declared method, and `none` is selected whenever it is
listed; without a list, an omitted method means `none`. Neither field may
name a shared-secret method (`client_secret_basic`, `client_secret_post`,
`client_secret_jwt`). Anything else is refused with `invalid_client_metadata`. Stored self-registered clients have unsafe link fields dropped
before their metadata is used. In registrations and documents, `client_uri`, `logo_uri`,
`tos_uri` and `policy_uri` may be omitted or `null`; any other value must be an
absolute `https://` URL without credentials, or the client is refused with
`invalid_client_metadata`. The `allow` policy sees only the URL: reject
private, loopback and link-local hosts there.

When a request fails with anything other than `McpFnHostedAuthorizationError`
(a host callback that throws, or a network failure while fetching a Client ID
Metadata Document), the client gets HTTP 500 with a generic `server_error` and
an opaque `mcpfn_error_id`. The `diagnostics` event for that failure carries the
same value as `details.errorId`, and `details.cause` with the error's class
(`name`) and, for known runtime failures such as `ECONNREFUSED`, an `errorCode`.
The original message and stack are never included. To log them, catch and
rethrow in the callback, or in the `clientMetadataDocuments.fetch` you pass.
`mcpfn_error_id` is optional: it extends the standard OAuth error fields,
appears only on these responses, and clients must not depend on it. A
`diagnostics` callback that throws does not change the response.

The AuthFn adapter uses a structural provider contract. `@superfunctions/auth`
is an optional peer: installing or importing AuthFn is not required for other
client, resource-server, or hosted authorization features.

`createMcpFnAuthProviderAdapter()` maps a generic `@superfunctions/auth`
session into official MCP `authInfo`, keeping identity, tenant, scopes, and
resources out of model-controlled tool arguments. Bearer credentials are
required. A bearer-specific provider can implement
`authenticateBearer(token, request)` directly; a standard AuthFn
`authenticate(request)` provider is invoked with a credential-isolated request
containing only that exact Bearer token. An AuthProvider's `authorize()` hook
receives the normalized MCP resource URL before trusted context is created.
Without that hook, the principal's `resourceIds` must contain the resource,
compared exactly as an identifier (the configured `resource`, which must be
given in its normalized form, the identifier `createProtectedResourceMetadata`
advertises, such as a lowercase host; any other spelling throws unless the
provider has an `authorize()` hook;
the default mapping copies `resourceIds` from the
session, and a custom `map()` must return them); otherwise the credential is
refused. Expiry is checked again right before the MCP handler runs, and a
non-finite `expiresAt` counts as expired. `allowUnboundCredentials: true` accepts
credentials with no `resourceIds` at all (without setting `authInfo.resource`);
a credential bound to other resources is always refused. Sessions
past their `expiresAt` (or a mapped principal's) are refused. The default
mapping sets `authInfo.clientId` to the session's `metadata.clientId`, or else
`<actorType>:<actorId>`; it never uses the session ID. `auth-diagnose` and
`diagnoseMcpAuthorization()` perform read-only discovery without browser or
credential actions.

### Authorization endpoint errors

Unknown clients and unregistered `redirect_uri` values always get a JSON error
from the authorization server, never a redirect. Once the `redirect_uri`
matches, later validation errors (for example a missing `code_challenge` or
`state`, an unsupported `response_type`, or a disallowed `resource`) are
redirected to that URI with `error`, `error_description`, and `state` (echoed
only when the request supplied a single valid `state`), only for clients whose
`source` is listed in
`authorizationErrors.redirectSources`. The default is
`["pre-registered", "enterprise"]`, the clients whose redirect URIs the operator
provisioned.

Dynamically registered and Client ID Metadata Document clients choose their
own redirect URIs without authentication, so redirecting their errors would
make the issuer an open redirector (RFC 9700 §4.11.2). For them the endpoint
returns an HTTP 400 `text/html` page with `cache-control: no-store`, showing
the HTML-escaped OAuth error code and description, with no link to the
redirect URI and no reflected `state`. `renderMcpAuthorizationErrorPage(error)`
builds that default page.

```ts
createMcpAuthorizationCompatibilityHandler({
  // ...
  authorizationErrors: {
    // Optional: replace the default page for non-redirected errors.
    render: ({ error, client, request }) => renderHostErrorPage(error, client, request),
  },
});
```

Since 0.0.7 this is the default; earlier versions redirected errors for every
client source. To restore that behaviour, pass all four sources:
`authorizationErrors: { redirectSources: ["pre-registered", "enterprise",
"dynamic", "client-metadata-document"] }`.
