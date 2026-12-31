---
title: Canonical-gateway multi-region
description: One stable AuthFn authority, canonical identity placement, signed cell forwarding, migrations, and an operator runbook.
---

# Canonical-gateway multi-region

Use this mode when every browser, OAuth provider, native app, and API client must see one authority such as `https://account.example.com`, while identity state remains pinned to a regional cell.

## Trust boundaries

The gateway, placement directory, cell registry, dispatcher, and signing-key resolver are server-side infrastructure. Never accept an identity key, region, epoch, cell URL, or internal routing header as a trusted client hint.

The gateway:

1. Classifies the route and derives a stable identity key from trusted request material. Email/password and OTP flows may use a normalized, keyed email digest; session, refresh, revoke, API-key, OAuth-callback, handoff, deletion, and email-change flows should use a verified opaque routing handle.
2. Reads or atomically claims `{ identityKey, regionId, epoch, state }` in the placement directory.
3. Resolves the region through a private cell registry. The registry owns the destination handle; placement never contains a URL or service binding.
4. Removes every incoming `x-authfn-routing-*` and `x-authfn-caller-*` header (see [Reserved headers](#reserved-headers)) and creates a short-lived HMAC assertion bound to identity, region, epoch, request id, method, audience, and nonce. The path, query, and body are bound by a keyed request MAC instead of appearing in the assertion (see [Request binding](#request-binding)).
5. Dispatches internally. A cell verifies the assertion, atomically claims its nonce, and rereads placement before rate limiting, authentication hooks, database reads/writes, OTP delivery, token issuance, or any other auth side effect.

The cell returns a signed mismatch only when it can prove `executionStarted: false`. The gateway refreshes placement and retries exactly once. Other failures, an unsigned mismatch, a second mismatch, or any response after execution began are returned without retry.

### Reserved headers

Only a gateway may set request headers that start with `x-authfn-routing-` or `x-authfn-caller-`. The TypeScript and Python gateways remove every such header a client sends, in any letter case and with `_` in place of any `-` (`x_authfn_caller_key_id`), before the identity resolver, the global handler or a cell sees the request. There is no setting to turn this off. If your clients or an ingress proxy already send a header of your own under either prefix, rename it, or it will not reach the cell. This removal touches no other header: `authorization`, `x-api-key`, cookies and `x-authfn-csrf` still reach the cell.

The two gateways differ in what they set: when its identity resolver returns a verified caller and the cell's region is [trusted](#trusted-backends), the TypeScript gateway sends `x-authfn-caller-identity`, plus `x-authfn-caller-key-id` when the caller used an API key and `x-authfn-caller-scopes` when it has scopes, while the Python gateway only removes these headers and never sets them.

### Trusted backends

By default the TypeScript gateway sends the caller headers to no backend. Name the regions whose backends may trust them in `callerIdentity`:

```ts
const gateway = createAuthFnCanonicalGateway({
  // ...the options from the TypeScript setup below
  callerIdentity: {
    regions, // every region, as given to authFnMultiRegionEnvironment
    trustedRegionIds: ['us-east-1'],
  },
});
```

- A region covers everything `dispatch` can reach in it. If `dispatch` picks between several services in one region, trust the region only when all of them may see the caller.
- A backend in any other region receives the request without the three headers. The gateway decides for each dispatch, so a stale-placement retry that moves from a trusted region to another one carries no caller header.
- Without `callerIdentity`, or with an empty `trustedRegionIds`, no backend receives them, even when the resolver returns a verified caller.
- `createAuthFnCanonicalGateway` throws `AuthFnConfigError` when either list is not an array or holds an empty or non-string region ID, and when `trustedRegionIds` repeats a region or names one that is not in `regions`. `regions` itself may repeat a region ID, as it does with one entry per product domain.

The routing assertion carries a digest of the caller headers sent with it (`callerSha256`). A backend that something other than the gateway can reach must read them as [Direct backend access](#direct-backend-access) describes, never from the headers alone.

A `dispatch` built on `fetch` must not follow redirects: pass `redirect: 'manual'`. A followed redirect sends the request's headers, the caller headers included, to wherever the backend points.

### Direct backend access

A request sent straight to a backend can carry any `x-authfn-caller-*` header its sender likes. `createAuthFnVerifiedCallerReader` tells such a request from one the gateway sent. Give it the same settings as the cell and branch on the result:

```ts
import { createAuthFnVerifiedCallerReader } from '@authfn/multi-region';

const readVerifiedCaller = createAuthFnVerifiedCallerReader({
  regionId: process.env.REGION_ID!,
  audience: `authfn-cell:${process.env.REGION_ID}`, // what resolveCell returns for this region
  keyring,
  replayStore, // atomic, and shared by everything that verifies this audience
});

export async function handleNotes(request: Request): Promise<Response> {
  const result = await readVerifiedCaller(request);
  if (result.status !== 'verified') return new Response(null, { status: 401 });
  const { actorId, scopes } = result.caller.session;
  if (!scopes?.includes('notes:read')) return new Response(null, { status: 403 });
  return listNotes(actorId);
}
```

| Request | Result |
| --- | --- |
| From the gateway, with the caller headers it sent | `{ status: 'verified', caller }`: the routing key, the decoded `actorId`, the API key as `credential` when there is one, and the scopes |
| From the gateway, which sent no caller | `{ status: 'none' }` |
| No routing assertion, with or without caller headers | `{ status: 'refused', reason: 'assertion-missing' }` |
| An assertion that is forged, expired, replayed, or belongs to another request or cell | `{ status: 'refused', reason: 'assertion-invalid' }` |
| A valid assertion, but a caller header was added, removed or changed, or the gateway did not sign the headers | `{ status: 'refused', reason: 'caller-mismatch' }` |
| The replay store failed, or the body was already read, is over the size limit or did not arrive within 5 seconds | `{ status: 'refused', reason: 'unavailable' }` |

- The function never throws for a request and never returns part of a caller. Refuse the request on `refused`; whether `none` is allowed is up to the route.
- Without the cell middleware, call it once per request, before you read the body. It claims the assertion's nonce, so a second call for the same request is refused as a replay. The body of an accepted request stays readable. Bodies over 64 KiB are refused; pass `{ maxBodyBytes }` as the second argument when the gateway's `resourceRoutes.maxBodyBytes` is higher.
- Behind `createAuthFnCellPlacementMiddleware`, call it in the handler with the same `Request` object the middleware passed on. You can call it again until the handler finishes, also after reading the body. The middleware has already claimed the nonce, so a copy of the request is refused as a replay.
- Use the `audience` the gateway's `resolveCell` returns for the region. A gateway signs one audience per region, whichever service `dispatch` picks there, so every service it reaches in a region must share one replay store, the cell included. With separate stores, each service would accept the same assertion once. Everything that shares a store must also use the same clock skew (`clockSkewSeconds`, in Python `clock_skew_seconds`): a claim lasts only as long as the skew of whoever made it, so a service with a larger skew could accept the assertion again. A service that cannot share the store needs its own gateway configuration with its own audience.
- On its own it does not read the placement directory. Use the cell middleware as well when the backend must refuse an identity that has moved to another region.

Roll it out in this order, after the [request binding](#request-binding) steps:

1. Upgrade every gateway to a release that signs the caller headers. Cells of earlier releases, TypeScript and Python, ignore the added field and keep accepting the assertion.
2. Upgrade every Python cell that shares a replay store with a backend. A Python cell of an earlier release keeps a claim one second less than the reader needs. TypeScript cells need no upgrade for this.
3. Switch the backends to `createAuthFnVerifiedCallerReader`. A backend switched earlier refuses caller headers from a gateway that does not sign them yet with `caller-mismatch`.

Roll back in the reverse order: the backends first, then the Python cells and the gateways. A backend that no longer uses the reader must not trust the caller headers unless only the gateway can reach it.

## TypeScript setup

```ts
import {
  authFnMultiRegionEnvironment,
  authFnMultiRegionPlugin,
  createAuthFnCanonicalGateway,
  createInMemoryAuthFnRoutingReplayStore,
} from '@authfn/multi-region';
import { authFnPlugins, authfn } from 'authfn';
import { createDynamoDbIdentityPlacementDirectory } from '@authfn/lookup-dynamodb';
import type { Adapter } from '@superfunctions/db';

const placementWriterRegion = process.env.AUTHFN_PLACEMENT_WRITER_REGION!;
const placementDirectory = createDynamoDbIdentityPlacementDirectory({
  tableName: process.env.AUTHFN_PLACEMENT_TABLE!,
  consistencyModel: 'single-writer-strong',
  writerRegion: placementWriterRegion,
  region: placementWriterRegion,
});

const keyring = {
  active: {
    keyId: process.env.AUTHFN_ROUTING_KEY_ID!,
    secret: await secrets.resolve(process.env.AUTHFN_ROUTING_KEY_ID!),
  },
  previous: await secrets.resolveVerificationKeys(),
};

// Configure this independently in each regional cell.
const environment = authFnMultiRegionEnvironment({
  regions,
  routing: {
    mode: 'gateway',
    publicAuthority: 'https://account.example.com',
    canonicalCookie: { prefix: 'authfn', domain: '.example.com', sameSite: 'lax' },
    canonicalOAuth: oauthConfig,
    placementDirectory,
    identityKeyForIdentifier: identityKeys.fromEmail,
    identityKeyForUserId: identityKeys.fromUserId,
    cell: {
      regionId: process.env.REGION_ID!,
      audience: `authfn-cell:${process.env.REGION_ID}`,
      keyring,
      replayStore: createInMemoryAuthFnRoutingReplayStore(), // use an atomic shared store per cell in production
    },
  },
});

export function createRegionalCell(database: Adapter) {
  return authfn({
    plugins: authFnPlugins(authFnMultiRegionPlugin()),
  }).createServer({ database, environment });
}

const gateway = createAuthFnCanonicalGateway({
  publicAuthority: 'https://account.example.com',
  basePath: '/auth',
  placementDirectory,
  keyring,
  resolveIdentity: resolveTrustedIdentity, // set allowInitialPlacement only for approved first-use routes
  selectInitialRegion: placementPolicy.select,
  resolveCell: cellRegistry.resolve, // { regionId, audience, target: opaqueBinding }
  dispatch: (target, request) => internalTransport.fetch(target, request),
  handleGlobal: globalAuthMetadata.handle,
});
```

The internal dispatcher must preserve cookies, CSRF headers, and the signed `x-request-id`. Normalize `Forwarded`, `X-Forwarded-For`, and equivalent client-IP headers at the canonical ingress according to one documented trusted-proxy policy; do not accept an arbitrary client-provided forwarding chain.

An AuthFn runtime configured for gateway mode without `routing.cell` is gateway-only: discovery and the non-enumerating lookup route may execute there, while every identity-scoped route fails closed. Regional runtimes add `routing.cell` and are reachable only through a valid signed assertion.

`createCloudflareIdentityPlacementDirectory` provides the same placement contract over a key-named Durable Object. The DynamoDB convenience adapter deliberately requires `consistencyModel: 'single-writer-strong'` and forces consistent reads: every cell and gateway must address the same writer region. Local DynamoDB Global Table replicas are eventually consistent with one another and do not, by themselves, provide globally atomic first claims or epoch moves. Global Tables may replicate the directory for recovery or shadow reads, but routing decisions must not use a local replica until a stronger coordinator establishes ownership. `createStoreBackedAuthFnPlacementDirectory` composes placement over another `ConditionalKVStoreAdapter` only when that adapter implements atomic `compareAndSet` across every writer.

Python exposes the equivalent `CanonicalGateway`, `CanonicalRoutingConfig`, `InMemoryIdentityPlacementDirectory`, `InMemoryRoutingReplayStore`, `RoutingKeyring`, `create_cell_routing_middleware`, and `move_identity_placement` contracts from `authfn.plugins.gateway_routing`.

After a request is authenticated at the canonical authority, trusted application code can derive placement-bound context for a downstream data plane. See [Placement-bound auth context](./placement-bound-auth-context). AuthFn still does not mint DataFn tickets or expose regional AuthFn URLs to clients.

## Protected routes

The gateway can also stand in front of backends of your own that have nothing to do with regions or identity placement. Declare each route and the backend that serves it:

```ts
const gateway = createAuthFnCanonicalGateway({
  // ...the options from the TypeScript setup above
  protectedRoutes: {
    backends: {
      notes: { baseUrl: 'http://notes.internal:8080' },
      billing: { baseUrl: 'https://billing.internal' },
    },
    routes: [
      { path: '/v1/notes/**', backend: 'notes' },
      { path: '/v1/billing/*', methods: ['GET', 'POST'], backend: 'billing' },
    ],
    admit: async ({ request, route }) => ({ admitted: await mayUse(request, route) }),
    maxBodyBytes: 1024 * 1024, // default 64 KiB
  },
});
```

**Admission.** A declared route is served only when `admit` answers `{ admitted: true }`. The gateway calls it once per request, before it reads the body, with the method, the public URL and the headers the gateway would send. The runtime's `fetch` can add its own, such as `user-agent`. Throw an `AuthFnError` to choose the refusal; any other answer is refused with `AUTHFN_UNAUTHENTICATED` (401), and any other error with `AUTHFN_INTERNAL_ERROR` (500). For `AUTHFN_RATE_LIMITED`, a whole number of seconds in `details.retryAfterSeconds` also becomes the `Retry-After` header. An answer can name request headers the backend must not get: `{ admitted: true, dropHeaders: ['authorization'] }`. To check AuthFn's API keys, use the [`admit` that AuthFn makes](#api-keys-and-rate-limits). An answer can also carry a function that hears how the request ended, [`onOutcome`](#the-outcome-of-a-request). `admit` also gets the declared `route` and, as `peerAddress`, what the [option of that name](#permissions-and-addresses) gave. `admit` is required: without it, or with any invalid or unknown setting, `createAuthFnCanonicalGateway` throws `AuthFnConfigError`.

**Matching.**

- A path segment is literal text, `*` for any one segment, or a final `**` for any number of segments, none included. The most specific path wins, whatever the order: from the left, literal text comes before `*`, which comes before `**`.
- `methods` lists upper-case methods; leave it out for all of them. The most specific path owns the request, so a method it does not declare is refused with `AUTHFN_METHOD_NOT_ALLOWED` (405) and falls through to no other route. `HEAD` and `OPTIONS` are methods like any other.
- Paths are compared percent-decoded, without regard to letter case, one trailing slash or `;parameters`. The backend receives the path as the request's URL has it. Dot segments are resolved before matching, as in every URL.
- A path that can be read as a declared route in some other way is refused, as the next part says. An ID that contains an encoded slash, `?` or `#` cannot be used in a protected route.
- AuthFn's own routes come first: everything under `basePath`, and `GET /environment`, `GET /discovery`, `GET /.well-known/*` and `POST /regions/lookup`. A declaration that names one is refused. Any path that no declaration owns is served as without this option, `resourceRoutes` included.

**What the gateway guarantees.**

1. A declared backend is reached only through a route declared for it, and only after `admit` has admitted the request. This holds for every request.
2. A path is matched as a declared route, or refused with `AUTHFN_VALIDATION_ERROR` (400), if any of these readings turns it into one:
   - percent-decoding, up to four layers;
   - dot segments, repeated slashes and a trailing slash;
   - path parameters after `;`;
   - an encoded `/`, `\`, `?` or `#`;
   - ASCII upper and lower case.

**A path declared as protected must not also be served from the host's own public routes**, a cell or `resourceRoutes`: serve it only from its backend. A host that breaks this rule can answer the spellings below publicly, without `admit`.

The list is closed: a server that reads paths in any other way is not covered. The gateway also folds Unicode characters, so a Kelvin sign reads as `k`, but only as extra protection, not as a guarantee. With `/v1/notes/**` declared, two spellings are known to pass as public paths:

- a full-width percent sign, which folding turns into a percent escape: `/v1/%EF%BC%856eotes/1`;
- an invisible character that Unicode's comparison folding drops, such as a soft hyphen: `/v1/not%C2%ADes/1`.

AuthFn's own routes are decided first and are not covered either: `/auth/..%2Fv1/notes` goes to the cell.

With `protectedRoutes` set, a path outside AuthFn's own routes is always refused if it has an encoded control character, an ASCII character under more than four layers of encoding, or percent-encoded bytes that are not valid UTF-8. The check leans towards refusing, so it can also refuse a public path: with `/catalog/*/index` declared, the public path `/catalog/summer/collection%2Findex` gets 400.

**What the backend receives.** The request goes to the configured `baseUrl`, an `http` or `https` origin without a path; nothing in a request can change that. The gateway:

- removes the [reserved headers](#reserved-headers), hop-by-hop headers and those named in `Connection`, `Sec-Fetch-Mode`, `X-Forwarded-Port`, `X-Forwarded-Prefix`, the headers some frameworks route by instead of the URL (`X-Original-URL`, `X-Rewrite-URL`, `X-HTTP-Method-Override` and its variants), and those with which an edge offers to [assemble pages](#protected-routes);
- sets `X-Forwarded-Host` and `X-Forwarded-Proto` from `publicAuthority`, `x-request-id`, and `Accept-Encoding: identity`, plus `Cache-Control: max-age=0` on a conditional request that has no `Cache-Control`;
- removes the headers that `admit` names in `dropHeaders`, which for [`createAuthFnGatewayKeyAdmission`](#api-keys-and-rate-limits) are the ones that can hold the API key;
- passes every other header, other credentials and cookies included. Normalize `Forwarded` and `X-Forwarded-For` at the ingress, as described above;
- sends no routing assertion and no `x-authfn-caller-*` header, so a backend cannot yet tell the gateway from another sender. Make it reachable only through the gateway.

**Responses.** Request bodies are read in full, up to `maxBodyBytes`, before they are sent; response bodies are streamed. A backend that compresses all the same may use `gzip`, in lower case, which reaches the client uncompressed; any `Content-Encoding` other than `gzip` or `identity` is not a usable response. Redirects go to the client as they are, so a backend should build them from a relative path or the forwarded host. WebSocket upgrades are not supported.

When a backend cannot be reached, closes the connection early or sends something that is not a valid response, the client gets `AUTHFN_BACKEND_UNAVAILABLE` (502) without any detail, and `onEvent` receives `authfn.routing.backend_unavailable` with the backend's ID and the runtime's error code. The backend may have executed the request, so do not repeat it blindly. If the backend breaks off after the response has started, the status is already sent: the body then fails with the same error instead of ending as if it were complete.

**Caches in front of the gateway.** A shared cache, such as a CDN, that follows the HTTP caching rules ([RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.html)) does not store an answer or a refusal of a protected route. Otherwise it could give them to clients that `admit` has not seen, and a backend cannot prevent that, because it is not told that the request was checked. Whatever the backend says, the gateway:

- adds `private` to `Cache-Control` and takes out `public`, `s-maxage` and `proxy-revalidate`. Other directives stay, so `public, max-age=60` becomes `private, max-age=60`, which the client's own cache may still use. An answer without `Cache-Control` gets `private`, and one whose `Cache-Control` the gateway cannot read gets `private, no-store` instead;
- removes the headers that well-known caches obey ahead of `Cache-Control`: `CDN-Cache-Control` and every other name that ends in `-Cache-Control`, `Surrogate-Control`, `Edge-Control` and `X-Accel-Expires`. `Expires` stays, because `private` comes before it;
- sends its own refusals and errors on these routes, those of `admit` included, with `private, no-store`.

The gateway cannot read a malformed `Cache-Control`, and neither one with an escaped quote, non-ASCII text, an empty list member or a wrong value for a known directive, such as `max-age=soon`. The client's own cache then does not keep the answer either.

**Purge the shared cache when you declare a path as protected.** It keeps what it stored while the path was public, and gives that out without asking the gateway until the entry expires.

Not covered is a cache that its operator has configured to ignore or override these headers, because no response header can prevent that. Examples are Akamai with its "Honor private" option off, a lifetime forced by a rule, and a custom header that the backend and the cache have agreed on. With such a setup, let protected paths bypass the shared cache.

Two things follow for a backend of a protected route:

- Edge includes (ESI or SSI) are not available. The gateway removes `Surrogate-Capability`, `X-LSCACHE` and `X-LITEMAGE` from the request, so a backend that looks for them assembles the page itself. One that writes include tags without looking must not do so here.
- A backend that signs its responses should leave `Cache-Control` and the removed headers above out of the signature, because the gateway changes them.

No setting turns this off for a route. Answers on public paths are not changed.

The gateway sets no time limit of its own on a backend. Node's `fetch` gives up when no response headers arrive for 300 seconds, which counts as a failure as above; on Cloudflare Workers the platform's limits apply.

### The outcome of a request

`{ admitted: true, onOutcome }` gives the gateway a function that it calls once for this request, as soon as the outcome is known and before the client gets its answer:

| `outcome` | When |
| --- | --- |
| `{ type: 'answered', status }` | The backend's status and headers have arrived. The body is still to come. |
| `{ type: 'refused' }` | The gateway refused the request after `admit`, for the size of its body for example. The backend got nothing. |
| `{ type: 'failed' }` | The backend gave no usable answer, or none in time. It may have done the work. |
| `{ type: 'abandoned' }` | The client left after the gateway had called the backend and before the backend answered or failed. The backend may have done the work. |

The function gets nothing else of the request or the answer, and cannot change the answer. Its second argument is a `deadline`, a time of `performance.now()` just before the gateway stops waiting. If your `admit` wraps the one that AuthFn makes and has an `onOutcome` of its own, call AuthFn's with both arguments: it does not ask BillFn after the deadline, and not without one. A request to BillFn that was on its way by then can still take effect. The client waits for it, and for the event about its failure, at most 3 seconds together (`AUTHFN_GATEWAY_OUTCOME_TIMEOUT_MS`), because some platforms stop work that nothing waits for. When it fails or takes longer, the client gets the same answer, `onEvent` receives `authfn.routing.outcome_failed` with the backend's ID and the error's code, and the gateway does not call it again. It is not called for a request that was not admitted. An `onOutcome` that is no function refuses the request with `AUTHFN_INTERNAL_ERROR` (500) before the backend gets it.

### API keys and rate limits

`createAuthFnGatewayKeyAdmission` makes an `admit` that lets a request through when its [API key](../plugins/api-keys) may act now. It verifies the key in the gateway's own process, against the database that holds the keys, and runs your [admission step](../plugins/api-keys#admit-each-request) as part of that verification. With the [rate limit step](../plugins/api-keys#enforcing-it):

```ts
import { createApiKeyRateLimitAdmission } from 'authfn/core/api-key-limit-admission';
import { createAuthFnCanonicalGateway, createAuthFnGatewayKeyAdmission } from '@authfn/multi-region';

const apiKeyRateLimit = { maxLimit: 1000, minWindowSeconds: 60, default: { limit: 100, windowSeconds: 60 } };
const keys = { database, namespace, scopes, observability, apiKeyRateLimit };

const gateway = createAuthFnCanonicalGateway({
  // ...the options from the TypeScript setup above
  protectedRoutes: {
    backends,
    routes,
    admit: createAuthFnGatewayKeyAdmission({
      ...keys,
      apiKeyAdmission: createApiKeyRateLimitAdmission(keys, { atomicStore }),
    }),
  },
});
```

- **Use the settings of the server that issues the keys**: the same `database` and `namespace`, and the same `scopes` if you set them. Several gateways that share `atomicStore` share each key's count, also with servers that verify the key with the same step.
- **Without `apiKeyAdmission` no limit applies**, and without a [`policy`](#permissions-and-addresses) either, every key that may act is let through on a route that declares no `permission`. A config with `apiKeyRateLimit` and no `apiKeyAdmission` is refused with `AuthFnConfigError`. The step is taken from the config once, when `admit` is created.
- **Without a [policy](#permissions-and-addresses) it says which key may act, not what for.** The key's scopes are not compared with the route: on a protected route that declares no `permission`, only your limits can refuse a valid key.
- **Whose keys.** By default all customer keys of the installation. `rootScope: { type: 'tenant', userId, externalIdentity }` accepts only one tenant's; the others are then unknown keys. `rootScope: undefined` is refused with `AuthFnConfigError`, so a tenant you failed to look up does not open the installation. The gateway needs no root key, and a root key that a client presents is an unknown key. One database is read, so on a multi-region deployment the keys of other regions are unknown too.
- **Where the key is read.** From `Authorization`, as `Bearer <key>` or `Api-Key <key>`. `headers: ['x-api-key']` reads another header, which holds the key alone; with several names, a request must use exactly one of them. A header sent twice is malformed, and one that `Connection` names is removed first, so it does not count. A header that the gateway itself sets or removes, such as `x-request-id`, cannot be chosen. The URL is never searched for a key.
- **The backend does not get the key.** All the headers in `headers` are removed before the request is sent. The backend is not told who the caller is either.
- **One evaluation per request.** Each request for a protected route is verified once, and your step is asked at most once, with or without the [verification cache](../plugins/api-keys#verification-cache). A missing or malformed key is refused without a lookup. Public paths, and requests refused for their path or method, are not evaluated. A request that is admitted and then refused for the size of its body, or fails at the backend, has still used its unit of the limit.
- **Usage is settled for you.** With the [quota step](../plugins/api-keys#quota-from-billfn), the gateway [counts the reserved usage or gives it back](#usage-of-a-quota) when the backend has answered. It does not pass the reservation on to the backend or the client.

The client gets the usual error envelope, without the ID, the owner or any other detail of a key:

| The key | Answer |
| --- | --- |
| Missing, malformed, unknown, or outside `rootScope` | 401 `AUTHFN_UNAUTHENTICATED`, the same for all |
| Neither revoked nor expired, but disabled, or its owner is disabled or missing | 401 `AUTHFN_API_KEY_DISABLED` |
| Expired and not revoked | 401 `AUTHFN_API_KEY_EXPIRED` |
| Revoked | 401 `AUTHFN_API_KEY_REVOKED` |
| Refused by your [policy](#permissions-and-addresses), whatever the reason, unless the policy could not decide or the key expired meanwhile | 403 `AUTHFN_FORBIDDEN`, the same for all |
| Refused by the step with `rate_limited` | 429 `AUTHFN_RATE_LIMITED`. When known, `Retry-After` and `details.retryAfterSeconds` say how long to wait, and `details.rateLimit` has the key's limit |
| Refused by the [quota step](../plugins/api-keys#quota-from-billfn), or one of your own, with `usage_exceeded` | 429 `AUTHFN_USAGE_EXCEEDED` |
| Refused with `operation_repeated`, because an earlier request with the same [operation key](#usage-of-a-quota) holds its units or was counted | 409 `AUTHFN_CONFLICT`, with `active` or `committed` as `details.state` |
| Sent with an operation key that is empty, malformed or there twice | 400 `AUTHFN_VALIDATION_ERROR`, before the key is looked up |
| Could not be verified: the database, the limiter, your policy or your step failed or gave an unknown answer, or there was no answer within 5 seconds. Your step has 3 of them, so it is not started when the lookup of the key and your policy took 2 seconds or more | 500 `AUTHFN_INTERNAL_ERROR`, which can be retried. With the verification cache on, a failure to store only the key's time of last use [does not refuse the request](../plugins/api-keys#verification-cache) |

None of these requests reaches a backend, and their bodies are not read. A 500 can come after your step has counted the request, for example when the store or the event sink is slow, so a retry can use another unit of the limit. Each completed verification emits `authfn.api_key.verified` through `observability` of the config, with `gateway` as its `rootKeyId`; your step gets `gateway` as `root.keyId`.

### Permissions and addresses

A `policy` decides whether a key may be used for this route and from this address. AuthFn asks it once per request, when it has found that the key may act and before your admission step, so a request that the policy refuses is not counted, holds no quota and does not mark the key as used. AuthFn has no such policy of its own. This one uses `@secfn/server`, which AuthFn does not depend on:

```ts
import { hasScopes } from 'authfn';
import { createApiKeyRateLimitAdmission } from 'authfn/core/api-key-limit-admission';
import { createAuthFnCanonicalGateway, createAuthFnGatewayKeyAdmission, type AuthFnGatewayKeyPolicyInput } from '@authfn/multi-region';
import { createClientAddressResolver } from '@secfn/core';
import { createKeyPolicyEvaluator, KeyIpPolicyService } from '@secfn/server';

// `keys` and `atomicStore` as in the example above; the quota step goes here too.
const keysWithSteps = { ...keys, apiKeyAdmission: createApiKeyRateLimitAdmission(keys, { atomicStore }) };

const installation = 'installation_main'; // the owner every IP policy is stored under
const ipPolicies = new KeyIpPolicyService(store); // your own durable key-value store
// Every proxy in front of the gateway. Each must append the address it sees to x-forwarded-for. Without one: createClientAddressResolver().
const clientAddress = createClientAddressResolver({ trustedProxies: ['10.0.0.5'] });
const connection = ({ request, peerAddress }: Pick<AuthFnGatewayKeyPolicyInput, 'request' | 'peerAddress'>) =>
  ({ peerAddress, headers: request.headers });

const evaluate = createKeyPolicyEvaluator<Omit<AuthFnGatewayKeyPolicyInput, 'action'>>({
  installation,
  verify: async ({ verification }) => verification, // what AuthFn has just found
  hasScopes,
  clientAddress,
  connection,
  ipPolicies,
});

const peers = new WeakMap<Request, string | undefined>();

const gateway = createAuthFnCanonicalGateway({
  // ...the options from the TypeScript setup above
  protectedRoutes: {
    backends,
    routes: [
      { path: '/v1/notes/**', methods: ['GET'], backend: 'notes', permission: 'notes:read', apiId: 'api_notes' },
      { path: '/v1/status', backend: 'notes' }, // any key, from an address that its own IP policy allows
    ],
    peerAddress: (request) => peers.get(request),
    admit: createAuthFnGatewayKeyAdmission(keysWithSteps, {
      policy: (input) => input.action
        ? evaluate(input, input.action)
        : ipPolicies.check({
            owner: installation,
            keyId: input.verification.key.keyId,
            apiId: 'undeclared', // no API: store no policy under this ID
            client: clientAddress(connection(input)),
          }),
    }),
  },
});

// Where your Node server turns `incoming` into a Request, before gateway.handle(request):
peers.set(request, incoming.socket.remoteAddress);
```

- **What a route declares.** `permission` is one AuthFn scope, `<owner>:<action>`, and `apiId` your own ID of the API; a route has both or neither. Register the scope in the `scopes` of the config, as for [every scope](../plugins/api-keys#scopes). The most specific route decides, so a more specific one without a `permission` asks for none. A route that declares a `permission` behind an admission without `policy` refuses every request with `AUTHFN_INTERNAL_ERROR` (500). An `admit` of your own must check `route.permission` itself.
- **What the policy gets.** `verification`, the key's ID, owner, external identity, expiry and scopes; `request`, with the method, the URL and the headers the backend would get, without those that can hold the key; `peerAddress`; and `action`, the `permission` and `apiId` of the route, or `null` when it declares none. The policy is asked on those routes too, so that the IP policy of a key holds everywhere, as above.
- **The address comes from your server.** `peerAddress` gets the `Request` you gave the gateway and returns the address of its connection, at once and not as a promise. A `Request` holds no address, so keep it beside the request, as above, or read it from what your platform sets itself: on a Cloudflare Worker that clients reach directly, `request.headers.get('cf-connecting-ip')`. Never read a header there that a client can set. SecFn's resolver, and nothing in AuthFn, then decides whether a forwarding header counts: only when the connection comes from a listed proxy. Each listed proxy must append the address it sees to the header that the resolver reads; only the first one, which clients connect to, may replace the header instead. One that passes it on unchanged lets a client choose its own address.
- **An unknown address is refused.** Without `peerAddress`, or when it throws or returns no text, the policy gets `null`. SecFn refuses that, an address it cannot read, and a listed proxy that names no client, also when no IP policy is stored. A policy of your own must do the same.
- **What the policy answers.** `{ allowed: true }` lets the request go on to your step. `{ allowed: false }` refuses it with `AUTHFN_FORBIDDEN` (403), with the same body whichever rule refused; the time it takes can still differ, because a policy that finds a missing permission reads no IP policy. A key that expired meanwhile gets the answer for an expired key. A `category` that ends with `_unavailable` means that the policy could not decide. That, an error, any other answer and one later than 3 seconds refuse with `AUTHFN_INTERNAL_ERROR` (500), which can be retried.
- **No answer is remembered**, with or without the [verification cache](../plugins/api-keys#verification-cache): that holds facts about the key only. A change of an IP policy counts from the next request on, on every gateway whose store returns the latest write.
- **It is one of two decisions.** The quota can still refuse a request that the policy allowed. If the evaluator has `events`, SecFn's event then says that the `ip` stage allowed it, and `authfn.api_key.verified` says `usage_exceeded`, or `operation_repeated` for a repeated operation. For a request the policy refused, `authfn.api_key.verified` says `policy_denied`, or `expired` when the key expired meanwhile. `ipPolicies.check`, used above for routes without a `permission`, reports no event of its own.

### Usage of a quota

With the [quota step](../plugins/api-keys#quota-from-billfn) as `apiKeyAdmission`, `createAuthFnGatewayKeyAdmission` settles each reservation once, by what the backend answered:

| The request | Its usage |
| --- | --- |
| The backend answers 2xx or 3xx, 304 included | is counted |
| The backend answers 4xx or 5xx, 429 included | is given back |
| The gateway refuses the body | is given back |
| The backend fails, times out or gives no usable answer | is given back. The backend may still have done the work, which then goes uncounted. |
| The client leaves before the gateway has called the backend, during its upload for example | is given back |
| The client leaves after that and before the backend answers or fails | is counted. A client cannot avoid the charge by hanging up. |
| The answer breaks off after a 2xx or 3xx status | stays counted. The status decides, so a client cannot avoid the charge by reading slowly. |

So a backend says with its status whether a request counts: one that finds out halfway through a streamed answer that the work failed can no longer take the charge back.

**A client that leaves while the gateway waits for the backend is charged**, whatever becomes of the work. The gateway knows that it started the call, not that the request arrived, so this also holds while it is still connecting. When the call fails or is answered in the same instant as the client leaves, the failure or the answer decides, except when clients that share one call to the same backend leave together and the gateway ends that call: they are all charged. The gateway cannot see which requests share a call, so when two clients of the same backend leave in the same instant and the second one's call fails by itself, the second is charged too. A client that is still connected is never charged because another one left, also when your own `fetch` shares one call between requests.

The gateway learns that the client left from the abort signal of the `Request` you give it:

- **Pass on only the client's disconnect.** The gateway cannot tell why the signal ended. If you add a time limit of your own to it, such as `AbortSignal.timeout()`, a request that runs into the limit is charged as if its client had left.
- **When your server passes no signal on**, the gateway finishes the request and the backend's answer decides.

**On Cloudflare Workers**, two settings let the gateway notice a client that leaves and still count its usage:

1. The compatibility date 2026-11-17 or later, or the flag `enable_request_signal`. The [signal of the request](https://developers.cloudflare.com/workers/runtime-apis/request/) then tells the gateway that the client left.
2. [`ctx.waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/) around the gateway's answer, which keeps the Worker running while the gateway settles the usage. The gateway waits at most 3 seconds for that; Cloudflare can stop a write that is still under way then:

```ts
export default {
  async fetch(request, env, ctx) {
    const answer = gateway.handle(request);
    ctx.waitUntil(answer);
    return answer;
  },
};
```

Without `waitUntil`, Cloudflare can stop the Worker when the client leaves; the usage is then not counted, and the hold expires. Without the signal, the backend's answer decides, if it comes before Cloudflare stops the Worker: with `waitUntil`, at most 30 seconds after the client left.

**Give the hold more time than your slowest answer.** The units are held from the admission on, for `holdSeconds` of the quota step, 60 seconds by default. An answer that arrives later, or too shortly before the end, still reaches the client, but its usage cannot be counted. Allow another 5 seconds for a request body to arrive and 3 to settle. The gateway cannot check this for you: it sets no time limit on a backend.

**When settling fails**, the client's answer stays as it is. The gateway asks once, for at most 3 seconds, and does not try again. `onEvent` receives `authfn.routing.outcome_failed` with one of these as `errorType`; the usage then goes uncounted. Only when BillFn was asked and its answer failed or came too late is the result unknown: BillFn can have counted the usage, or still count it a moment later. The gateway does not ask BillFn after its 3 seconds:

| `errorType` | Meaning |
| --- | --- |
| `AUTHFN_USAGE_EXPIRED` | The hold ended before the usage could be counted. |
| `AUTHFN_USAGE_NOT_FOUND` | The key was deleted or moved to another owner, tenant or payer meanwhile, or a step of your own made the reservation. The gateway settles only those of the quota step. |
| `AUTHFN_USAGE_CANCELLED` | The hold was given back by something else. |
| `AUTHFN_CONFIG_INVALID` | Your step calls the quota step but has no [`settle`](../plugins/api-keys#counting-the-usage). |
| `AUTHFN_INTERNAL_ERROR`, `ETIMEDOUT` | BillFn or the database failed or took too long. |

**A client that sends a request again** names its operation in the `Idempotency-Key` header, so that it is not [charged twice](../plugins/api-keys#retrying-an-operation). The value has 1 to 256 visible ASCII characters, without spaces or commas: a header that is sent twice arrives as one with a comma, and is refused.

| The last request with this API key and operation key | This request |
| --- | --- |
| None, or its usage was given back or its hold expired | is a new attempt |
| Still holds its units, because it is being worked on or settling failed | 409 `AUTHFN_CONFLICT`, `details.state` is `active` |
| Was counted, also because its client left | 409 `AUTHFN_CONFLICT`, `details.state` is `committed` |

- **The operation belongs to the key as it is.** When the key's owner, `externalIdentity`, payer or resource has changed between two requests, the second is a new operation and is charged. When your `units` function returns another number for an operation that is held or counted, the request fails with `AUTHFN_INTERNAL_ERROR` (500).
- **A repeat does not get the first answer again.** The gateway stores no answers, and the backend does not get the request.
- **It is compared for equality only.** It chooses no amount, payer, resource or tenant, and the gateway does not look at the rest of the request: the same operation key on another path or with another body is the same operation. Clients need a new one for each operation.
- **The backend gets the header as it came**, and can use it for its own retries, but not alone: clients with different API keys can send the same value, and the gateway does not tell the backend whose request it is. Use it together with something in the request that identifies the client. `operationKeyHeader: 'x-operation-key'` reads the operation key from another header, and `operationKeyHeader: false` from none; neither removes anything from the request. A header that can hold the API key, or that the gateway sets or removes, cannot be chosen.
- **It is checked for every key**, also one without a quota, for which it changes nothing else.

## Request binding

The gateway binds each forwarded request to its assertion with a keyed MAC (`bindingVersion: 2`, `requestMac`). It is HMAC-SHA256 under a key derived from the routing key that signs the assertion, over the assertion nonce, method, path and query, and the SHA-256 of the body. The path and query are the form a WHATWG URL parser serializes (the `pathname` and `search` of a Fetch `Request`), so `;` parameters, dot segments, and characters such as `'` in a query bind the same way in both languages. A Python gateway sending the keyed binding converts the request target to that form once, before it classifies the route, resolves the identity, binds and forwards the request. A Python cell refuses a keyed request whose received target denotes different characters from that form (dot segments, backslashes, or added whitespace, for example), so a handler never runs a target other than the one bound. The assertion therefore carries no path, query string, or body digest: a password, a reset token in a query string, or a digest that could be used to test password guesses never appears in the `x-authfn-routing-assertion` header, in cell logs that record it, or in routing events and errors. The nonce makes every binding distinct, so two equal requests cannot be linked by their assertions. The cell recomputes the MAC from the request it received and refuses a changed method, path, query, or body, a changed request id, or another cell's audience with `AUTHFN_ROUTING_ASSERTION_INVALID` before claiming the nonce or running any handler. The TypeScript and Python packages compute the same binding, so a gateway in one language can route to a cell in the other.

A TypeScript gateway running on Bun encodes a literal `^` in the path as `%5E` in the Fetch URL it binds. If the Python cell receives the path with a literal `^`, it returns `401` (`AUTHFN_ROUTING_ASSERTION_INVALID`). Keep the gateway's encoded path intact when forwarding to the cell.

Earlier releases bound the request with the clear path and query plus an unkeyed body digest (the legacy binding). Two settings cover a mixed-version deployment:

| Setting | TypeScript | Python | Default |
| --- | --- | --- | --- |
| Gateway: binding to send | `requestBinding: 'keyed' \| 'legacy'` | `CanonicalGatewayOptions(request_binding="keyed" \| "legacy")` | `keyed` |
| Cell: accept the legacy binding | `routing.cell.acceptLegacyRequestBinding` | `CanonicalRoutingConfig(accept_legacy_request_binding=...)` | `true` |

A cell from an earlier release accepts only the legacy binding and refuses a keyed assertion before any handler runs, so a gateway that sends the keyed binding to it fails closed with `AUTHFN_ROUTING_ASSERTION_INVALID`; nothing executes. A cell with `acceptLegacyRequestBinding: false` refuses a legacy assertion the same way. A Python cell also refuses a legacy assertion before running any handler if the legacy binding omits semicolon parameters from the received path, including a bare trailing `;`. The binding never changes routing, placement, retry, or mismatch behavior.

Change bindings in this order, finishing each step everywhere before the next:

1. Upgrade every cell. Cells keep accepting legacy assertions by default, except that upgraded Python cells return 401 when the legacy binding omits semicolon parameters from the received path. Until every cell is upgraded, run upgraded gateways with `requestBinding: 'legacy'` (Python: `request_binding="legacy"`).
2. Switch every gateway to the keyed binding (the default). In TypeScript, the cell's `authfn.routing.placement_lookup` event (`outcome: 'validated'`) and the gateway's `authfn.routing.forwarded` event carry `requestBinding`, so you can confirm that no legacy assertions remain. The Python gateway and cell emit no routing events: confirm that every Python gateway instance runs a release with the keyed binding and does not set `request_binding="legacy"` (an earlier release sends the legacy binding whatever its configuration), and for TypeScript cells that receive Python gateway traffic, check the cell events as well.
3. Set `acceptLegacyRequestBinding: false` (Python: `accept_legacy_request_binding=False`) on every cell.

Roll back in the reverse order: set `acceptLegacyRequestBinding` back to `true` on every cell before any gateway sends the legacy binding again, and switch gateways to `requestBinding: 'legacy'` (Python: `request_binding="legacy"`) before rolling back a cell to an earlier release. A step taken out of order refuses requests before execution; it never runs a request that does not match its assertion.

## Route ownership matrix

| Route family | Gateway action | Identity source | Cell behavior |
| --- | --- | --- | --- |
| Discovery and `/regions/lookup` | Terminate globally with the canonical authority and no existence/region signal. | None | Not consulted. |
| Password and OTP start/verify/reset | Route. Atomically claim on first use if policy allows. | Normalized keyed identifier derived from the body. | Validate before lookup, challenge creation, delivery, verification, or session issue. |
| Session read/list/revoke/sign-out | Route. | Verified opaque session routing handle. | Validate before session reads, last-seen updates, or revocation. |
| API-key create/list/revoke/authenticate | Route. | Verified session handle or API-key routing prefix/MAC. | Validate before key lookup or mutation. |
| Social OAuth start, GET/POST callback, disconnect, and native Apple start/complete | Route. | Verified session, OAuth state, or native handshake routing handle. | Keep issuer and callback canonical; validate before state consumption or identity mutation. |
| Native/web handoff | Route. | Signed handoff routing handle. | Validate before code creation or exchange. |
| Account deletion and email change | Route. | Verified session handle for self-service; `identityKeyForUserId` for an administrator's target, independent of whether the admin authorizer supplies an `actorId`. | Validate routing before mutation. Account deletion CAS-fences `active` to durable `deleting` before the cascade, restores `active` if the cascade fails, and publishes `tombstoned` only after success. A second deletion attempt is rejected while that fence exists, preventing concurrent cascades from restoring or finalizing each other's state. After inspecting the cascade outcome, an operator may repair a stranded fence with `restoreAuthFnIdentityDeletion` or `finalizeAuthFnIdentityDeletion`; email-change flows must update placement with an application-level transaction/outbox protocol. |

Do not fall back to a default cell for an established identity whose placement is absent. Initial placement is only for explicitly classified first-use flows. Public lookup responses must be identical for present and absent identities.

## Migration and backfill

Backfill existing users by deriving the same stable identity key used at the gateway and calling `putIfAbsent` with the authoritative current region at epoch 1. Treat a conflicting existing record as an incident; never overwrite it with an unconditional write.

`moveAuthFnIdentityPlacement` performs the minimum fenced sequence:

1. CAS `active(source, epoch N)` to `moving(source → target, N+1)`.
2. Quiesce source writes and drain in-flight auth/delivery work.
3. Copy identity state and dependent credentials/tokens, validate it, and warm the target.
4. Resume target capacity and complete readiness checks while public identity traffic remains fenced by `moving`, then CAS to `active(target, N+2)`. Publishing `active` before the target is fully ready would expose an unroutable owner.
5. Before activation, failures leave placement fenced as `moving` unless a source recovery callback is supplied. With source recovery, resume the source first and only then CAS to `active(source, N+2)`; a failed source resume must never publish an active source. After target activation, ownership remains at the target.

Invalidate gateway placement caches after every claim, move, tombstone, and operator repair. Old assertions are rejected by epoch even when their TTL has not elapsed.

## Availability and fallback

- Placement directory unavailable: fail closed with `AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE`; do not guess a region.
- Placement `moving`: return `AUTHFN_PLACEMENT_MOVING`; do not start auth side effects.
- Placement `deleting`: return `AUTHFN_PLACEMENT_MOVING`; the durable deletion fence must be finalized or restored before identity traffic resumes.
- Missing/tombstoned established placement: fail closed. Do not enumerate the identity through the public lookup route.
- Cell missing or internal dispatch failure: `AUTHFN_ROUTING_CELL_UNAVAILABLE`.
- No usable response from a [protected route](#protected-routes)'s backend: `AUTHFN_BACKEND_UNAVAILABLE`.
- Gateway outage: restore the canonical gateway. Do not expose regional authorities as an automatic fallback because that changes issuer, callback, cookie, and topology contracts.
- Direct mode remains a separately configured compatibility mode for existing regional clients.

## Key rotation and secret handling

Keep routing keys in a KMS/HSM-backed secret resolver. Never place raw keys, assertions, identity keys, OTPs, cookies, authorization codes, or token bodies in logs. Rotation is add → sign → retire:

1. Add the new key to every cell's verification keyring.
2. Switch the gateway's `active.keyId` and signer.
3. Wait longer than assertion TTL plus clock skew and deployment propagation.
4. Remove the retired verification key.

Every cell uses an atomic replay store. The in-memory implementation is for tests or a single process; multi-instance cells need shared nonce claims with TTL.

## SLOs, dashboards, and drills

Track placement lookup latency/availability, claim/CAS conflicts, cache hit rate, dispatch latency by cell, signed mismatch rate, retry success/exhaustion, assertion rejection reason, replay rejection, moving duration, and cell-unavailable errors. Suggested starting objectives are 99.99% directory availability, p99 placement lookup under 50 ms, and fewer than 0.1% routed requests requiring the stale-placement retry; tune these to your infrastructure.

Run these drills before rollout and quarterly afterward:

- deny directory reads and confirm no regional handler or delivery provider runs;
- remove a cell binding and confirm the error contains no internal target;
- replay and body-modify a captured assertion and confirm rejection;
- confirm that a captured assertion contains no path, query string, password, or body digest;
- move an identity during OTP, session refresh, OAuth callback, and handoff flows;
- fail each migration callback before activation and verify placement stays fenced unless source recovery succeeds;
- fail target resume and source resume independently, and verify neither region is published active before it is ready;
- rotate the signing key with mixed-version gateway/cell deployments;
- step through the request-binding sequence and its rollback with mixed-version gateway/cell deployments;
- verify discovery issuer, OAuth redirect URI, cookie names/domain, browser origins, and native return paths remain canonical before and after a move.

## Rollout

Start with shadow placement reads and mismatch metrics, backfill deterministically, enable signed validation in cells, then send a small canonical-gateway cohort. Increase traffic only after retry exhaustion, assertion rejection, public topology leakage, and issuer/cookie/callback invariants are clean. Roll back gateway traffic routing without deleting placement or disabling cell validation; a later retry can resume from the same epochs.
