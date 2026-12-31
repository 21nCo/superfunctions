# @secfn/server

Adapter-backed SecFn server package.

The server supports DB `^0.3.4` and `0.4.x`. Audit metrics require an adapter
with per-call `repeatable_read` transaction support. Release the matching
`@secfn/core` version before releasing `@secfn/server` so the server's
package-local build can install it from npm.

`@secfn/server` hosts the control plane and runtime API for secrets, service tokens, RBAC, rate limiting, scanning, and durable security audit events. It uses `@superfunctions/db` for persistence and `@superfunctions/http` for routing.

Release gates (`npm run typecheck`, `npm run build`, and `npm test`) resolve
installed package exports, without sibling source aliases or root lockfile
assertions. Set `SECFN_TEST_DATABASE_URL` to a disposable PostgreSQL 15+ database
to exercise the actual migration, isolation, concurrent mutation, and rollback
contracts; without it, those PostgreSQL tests are explicitly skipped, not evidence
of database integration readiness.

## Example

```ts
import type { Adapter } from "@superfunctions/db";
import { createSecFnServer, type SecFnAdminAction, type SecFnRequestContext } from "@secfn/server";

interface Principal extends SecFnRequestContext {
  actorId: string;
  tenantId: string;
  allowedActions: SecFnAdminAction[];
}
interface Context extends SecFnRequestContext {
  allowedActions: SecFnAdminAction[];
}

export function createSecretsServer(
  db: Adapter,
  authenticate: (request: Request) => Promise<Principal | null>,
) {
  return createSecFnServer<Context>({
    db,
    basePath: "/secfn",
    encryption: { masterKey: process.env.SECFN_MASTER_KEY!, keyId: "env:main" },
    context: async (request) => {
      const principal = await authenticate(request);
      if (principal) {
        return { actorId: principal.actorId, tenantId: principal.tenantId,
          namespace: principal.namespace, allowedActions: principal.allowedActions };
      }
      // Runtime callers have no session. These headers are client-controlled: runtime
      // routes check them against the bearer token's tenant and namespace bindings.
      const tenantId = request.headers.get("x-secfn-tenant") ?? undefined;
      return {
        tenantId,
        // Namespace-scoped access requires a tenant.
        namespace: tenantId ? request.headers.get("x-secfn-namespace") ?? undefined : undefined,
        allowedActions: [],
      };
    },
    authorize: (ctx, action) => Boolean(
      ctx.actorId && ctx.tenantId && ctx.allowedActions.includes(action),
    ),
    namespaceProvider: (ctx) => ctx.namespace,
  });
}
```

The host supplies a durable database and an `authenticate` callback that verifies the request’s session and returns server-owned action grants. Unauthenticated callers get no admin grants; listing audits requires the explicit `audit-events:list` grant. This tenant-scoped example never enables global operator access. Runtime requests from `@secfn/runtime` carry only a bearer token plus `x-secfn-tenant` and `x-secfn-namespace` headers. The router reads runtime scope from the context and query, not from those headers, so the context factory must map them as shown; the token's tenant and namespace bindings are still verified against that scope, and the resulting context has no actor or admin grants. These headers are client-controlled and untrusted, so issue service tokens bound to both a tenant and a namespace; a token without those bindings accepts whatever tenant or namespace the headers name. Namespace-only runtime calls are unsupported: the server rejects a namespace without a tenant, so the example maps the namespace header only when a tenant is present. Also return trusted `ip`, `userAgent`, and `requestId` values from the host's proxy layer in the context; the server uses them for per-IP rate limits and audit events and does not read them from the request itself. A rate-limit or admin denial gets a namespace ID only when `context` is a fixed object that names the tenant, with the namespace from that object or from `namespaceProvider`; in that setup the provider must not return a namespace the caller selected. With a `context` function, as in this example, the router cannot tell a verified scope from a selected one, also when an `actorId` is set, so these denials are still recorded, without the ID.

The return value contains:

- `router`
- `vault`
- `access`
- `rateLimit`
- `audit`
- `scanner`
- `getSchema()`

SecFn does not re-export Express, Hono, Fastify, Next.js, or SvelteKit adapters. Mount the returned router with the existing shared HTTP adapter packages.

Runtime scope IDs and names must agree when both are supplied, including a namespace
provided by the host context. An environment ID alone derives its parent namespace;
an explicit conflicting namespace is rejected. Hosts supporting selection across
namespaces should omit a fixed namespace context rather than rely on query IDs to override it.
Secret-set creation validates every member and output name before persisting the set.

Schema version 2 adds nullable `tenant_id` to `secfn_scan_runs`. Apply the generated
migration before using tenant-scoped scan history. Existing unowned rows remain
hidden from tenant lists; backfill only from a trusted ownership mapping. Persist
new runs with `vault.recordScanRun({ tenantId, startedAt, target, status, findingCount })`;
the scanner does not persist run history, although file, directory, and Git-history methods perform host I/O.

Secret rotation requires an adapter advertising transaction support. The encrypted
version insert and version-pointer advance commit together; a failed
pointer update rolls back the new version. Nontransactional adapters fail before writing.

Secret creation also requires transactional storage: the secret and initial encrypted
version are inserted together, so a failed version insert leaves no unusable secret.
Shared rate limiting must use `rateLimit.atomicStore` with linearizable compare-and-set.
Legacy `rateLimit.persistence` is accepted only with `singleProcess: true`; it does
not coordinate quotas across server instances. In-memory defaults are process-local.

Schema version 3 adds the scan-run tenant index. PostgreSQL installations on
version 2 should apply `migrations/0003_scan_run_tenant_index.sql` before recording
version 3. Other adapters should apply the generated schema diff for the same index.

A runtime request reads only the rows of its own tenant, and a request without a tenant
only the rows stored without one, also when it names their namespace or environment by ID.
A request with a token that belongs to a tenant must name that tenant, also when it uses IDs.
A namespace without a tenant whose label has no letters (a-z), digits or underscores cannot be
named by that label when a token is created; its ID works.
If a request without a tenant no longer finds a secret or set after the update from 0.0.4,
reveal it by its ID as an operator of all tenants and save it again without a tenant.
A caller bound to a namespace reads that namespace's audit events by its ID, also after a
rename; events stored without a namespace ID are listed for callers of the whole tenant only.

A fixed host namespace also restricts admin collections and service-token revocation.
Namespace creation/renaming and tenant-wide scan history require an operator context
without a fixed namespace. Conflicting namespace queries are rejected.

Namespace-scoped contexts must include `tenantId`, since namespace slugs are only
unique within a tenant. Environment creation derives that trusted scope and rejects
conflicting namespace names or IDs in its body.

Schema version 4 adds optional immutable environment bindings to secret sets. Apply `migrations/0004_secret_set_environment.sql` after schema 3; a generated diff alone does not express its null-safe uniqueness constraint. Existing sets remain unbound. Creating a set with an explicit environment stores its ID and enforces it on creation, member additions/replacements, and runtime resolution.

Audit metrics walk event pages by stable ID inside one repeatable-read transaction, including events committed before its first read and excluding later commits regardless of event timestamps. Multi-scope rate limits preflight every configured limit before charging. Shared CAS contention can still conservatively retain earlier charges; no stale-snapshot rollback is attempted.

Schema 4 requires PostgreSQL 15+ and migration `0004_secret_set_environment.sql`, including on a fresh installation generated from the portable schema. The migration enforces NULLS NOT DISTINCT uniqueness for `(tenant_id, namespace_id, environment_id, name)`. Set `secfn.migration_schema` on the migration connection when multiple deployments share a database; otherwise the migration requires exactly one matching table and fails rather than guessing. Bound sets with the same name coexist across environments; runtime resolution prefers an exact binding then a legacy unbound set. Members of legacy sets still must pass runtime scope checks.

Metrics require `capabilities.transactions.configurableIsolation` and `repeatable_read` support; adapters without those guarantees fail explicitly. The shared PostgreSQL Drizzle adapter implements per-call isolation. Namespace, schema and observability wrappers preserve it. Ordinary transaction calls without options retain their previous behavior.

Member additions and replacements acquire the parent set row lock in a read-committed transaction before checking output names. Set deletion takes the same lock before deleting members. Both runtime resolution and administrator reveal reject duplicate output names in legacy/corrupt sets instead of overwriting values. Secret renames can change the default output name of members without aliases; assign explicit unique aliases when those names collide.

### Existing duplicate set identities

Schema 4 preflights duplicate identities before changing the unique index and fails with an actionable `23505` error. It never deletes or merges sets or their members. A failed migration leaves the old schema intact after rollback. Inspect duplicate groups with the following query, replacing `deployment` with the selected schema:

```sql
SELECT tenant_id, namespace_id, to_jsonb(s)->>'environment_id' AS environment_id,
       name, array_agg(id ORDER BY id) AS set_ids
FROM deployment.secfn_secret_sets AS s
GROUP BY tenant_id, namespace_id, to_jsonb(s)->>'environment_id', name
HAVING count(*) > 1;
```

Choose one name per set before rerunning the migration. A deterministic candidate is each conflicting set's unique `id`: verify that no other set in that identity scope already uses the candidate as its name, then rename only the selected conflicting rows by ID in a transaction. Keep the original IDs and member references. If a candidate collides with an existing name, choose a distinct explicit name instead. The migration verifies uniqueness again; abort and review any remaining conflicts rather than dropping data. Migration connections must roll back a failed `BEGIN…COMMIT` script before issuing cleanup or retry statements.

### Upgrading hosts that use `@secfn/admin`

A bound `@secfn/admin` caller reads audit events and environments by ID. This needs the server release that adds the `namespaceId` and `environmentId` audit filters and `vault.lookupEnvironment`, so upgrade the server first. With an older server these calls fail with `dependency_unavailable` instead of returning events of other scopes.

- **Older audit events.** An event stored without a namespace or environment ID is returned to tenant-wide callers only. Earlier secret-set events have no environment ID: on PostgreSQL, `migrations/0005_audit_event_environment.sql` fills it in from sets that still exist and can be run again safely. It takes the schema from `secfn.migration_schema` like migration 4, and the schema version stays 4. Other databases can apply the same update. Events of deleted sets, and earlier token and denial events that name only a slug, stay tenant-wide because their owner is not certain.
- **Callers bound only by an environment name.** The name means the tenant's inherited environment. If such a caller created records in the `default` namespace's own environment of that name, bind the namespace as well (`namespace: "default"`) to keep reaching them.

## IP policies for keys and APIs

`KeyIpPolicyService` holds an allow and a deny list for a key, for an API, or for both, and checks a request against them.

```ts
import { createClientAddressResolver } from "@secfn/core";
import { KeyIpPolicyService } from "@secfn/server";
import type { KVStoreAdapter } from "@superfunctions/db";

declare const store: KVStoreAdapter; // durable and shared by every instance

const ipPolicies = new KeyIpPolicyService(store);
const clientAddress = createClientAddressResolver({ trustedProxies: ["10.0.0.5"] }); // your proxies, nothing else

// An admin action, not a startup step: it replaces the stored policies.
export async function restrictOrders(): Promise<void> {
  await ipPolicies.set({ owner: "acme", scope: "api", id: "api_orders" }, { allow: ["203.0.113.0/24"] });
  await ipPolicies.set({ owner: "acme", scope: "key", id: "key_ci" }, { deny: ["203.0.113.9"] });
}

export async function mayCall(
  caller: { owner: string; keyId: string }, // from the verified key
  request: { peerAddress: string | undefined; headers: Headers },
): Promise<boolean> {
  const decision = await ipPolicies.check({ ...caller, apiId: "api_orders", client: clientAddress(request) });
  return decision.allowed;
}
```

The policy of the key and the policy of the API apply together, in this order:

1. **An unknown client is denied** (`client-unknown`). Pass the resolver's result on as it is, also when it is a failure. This holds even when neither the key nor the API has a policy.
2. **A deny always wins** (`denied`). An address in the deny list of the key or of the API is refused, whatever either allow list says. A narrower allow does not reopen a broader deny: allowing `203.0.113.9` on a key has no effect while its API denies `203.0.113.0/24`.
3. **Every allow list that is set must contain the address** (`not-allowed`). With one on the key and one on the API, only addresses in both may call; neither list widens the other.
4. **Anything else is allowed**, including when there is no policy or there are only deny lists.

- An IPv4 range never matches an IPv6 client, or the reverse. An allow list with only IPv4 ranges refuses every IPv6 client, and a deny list needs the ranges of both families to block a network that uses both. An IPv4-mapped IPv6 address counts as IPv4.
- `set` replaces the whole policy of that key or API, and the last of two writes wins. It refuses an empty `allow` list, so removing the last entry cannot open a key to everyone by accident: leave `allow` out, or `delete` the policy. Each list holds up to 1,000 entries, stored in normalized form.
- Every call names the `owner`. Take it from the verified caller, never from the request; with [`createKeyPolicyEvaluator`](#deciding-whether-a-key-may-call), it is always the installation. `get` returns only that owner's policy: another owner's key or API reads as `undefined`, the same as one without a policy.
- The `reason` and `scope` of a denial are for the service's own logs. They describe a protected policy, so answer the caller with a plain refusal.
- The store must keep its entries: a policy lost to eviction or expiry no longer denies anyone. Use durable storage that returns the latest write to every instance, such as `createSqlAtomicKVStore` from `@superfunctions/db/adapters`, not a cache. If the store fails or a stored policy cannot be read, `check` rejects; treat that as a refusal. The error leaves out the store's own message, which can quote the policy, so log store failures in the store adapter.
- Every proxy in `trustedProxies` must append the address it sees to the forwarding header. Only the first one, which clients connect to, may replace the header instead: a later one that does erases the client, and the request is denied as unknown. A proxy that passes the header on unchanged lets a client choose its own address. List every proxy between the client and the service: the nearest address in the header that is not listed counts as the client.
- To move an entry between the policy of a key and the policy of its API, add it to one before you remove it from the other. A check that runs during the move then still applies it.

## Deciding whether a key may call

`createKeyPolicyEvaluator` puts AuthFn's key verification, the key's scopes and the IP policies above together into one decision. Connect its sources once, when the service starts:

```ts
import type { IncomingMessage } from "node:http";
import { hasScopes } from "authfn";
import { authenticateRootApiKey, verifyApiKey, type ApiKeyPolicyCheck } from "authfn/core/api-keys";
import { createClientAddressResolver } from "@secfn/core";
import { createKeyPolicyEvaluator, describeKeyPolicyDenial, KeyIpPolicyService, type KeyPolicyDecision } from "@secfn/server";

// authConfig, rootSecret, store and readKey (the request's key, or "") are yours.
const installation = "installation_main"; // the owner every policy is stored under
const ipPolicies = new KeyIpPolicyService(store);
const evaluate = createKeyPolicyEvaluator<{ request: IncomingMessage; verification: ApiKeyPolicyCheck }>({
  installation,
  verify: async ({ verification }) => verification, // what AuthFn has just found, unchanged
  hasScopes,
  // Only your own proxies: anyone who connects from a listed address can name any client. Leave it out without a proxy.
  clientAddress: createClientAddressResolver({ trustedProxies: ["10.0.0.5"] }),
  connection: ({ request }) => ({ peerAddress: request.socket.remoteAddress, headers: request.headers }),
  ipPolicies,
});

// On every call, so that a revoked or expired root key stops counting.
const root = await authenticateRootApiKey(authConfig, rootSecret);
if (!root) throw new Error("The root key may not act");
let decision: KeyPolicyDecision | undefined;
// Throws, and so allows nothing, when a check could not be made (`_unavailable`). An address that cannot be read is a denial.
const result = await verifyApiKey(authConfig, root, readKey(request), {
  policy: async (verification) =>
    (decision = await evaluate({ request, verification }, { permission: "orders:read", apiId: "api_orders" })),
});
if (result.code === "policy_denied" && decision?.allowed === false) {
  telemetry(decision); // stage, category, keyId and scope; or see "Reporting decisions to LogFn"
  return respond(403, describeKeyPolicyDenial(decision)); // { allowed: false, code: "denied" }
}
if (result.code !== "allowed") return refuse(result.code); // the key itself, its request limit or its quota
```

AuthFn's `verifyApiKey` asks the evaluator as its `policy`: after it has found that the key may act, and before it counts the request or holds quota for it. A request that a permission or an IP policy refuses so costs the key nothing. Behind the AuthFn gateway, use the `policy` of its key admission in the same way.

You can also call `verifyApiKey` inside `verify`, without a `policy`, and `evaluate` first. AuthFn's `apiKeyAdmission` step then runs first, so a request that several rules refuse can get another reason. **A request that the permission or IP stage refuses has already been counted against the key's request limit and holds quota until the hold expires**, unless you cancel it, so it can also use up what a later, permitted request needs. Use that only for keys without such a step.

The first refusal ends the evaluation. As a `policy`, the evaluator is asked only about keys that may act, so the refusals of AuthFn itself never reach it: `verifyApiKey` returns them as `invalid`, `disabled`, `expired`, `revoked`, `rate_limited`, `usage_exceeded` or `operation_repeated`. The table has the evaluator's own names:

| Stage | Category | Meaning |
| --- | --- | --- |
| `verify` | `invalid_key`, `disabled_key`, `expired_key`, `revoked_key` | What AuthFn found. No policy is read. |
| `request_limit` | `rate_limited` | The key is good, but AuthFn's `apiKeyAdmission` step refused the request (`rate_limited`). No policy is read. |
| `quota` | `quota_exceeded` | The same for a used-up quota. AuthFn's code is `usage_exceeded`; the category is LogFn's name for it. |
| `quota` | `operation_repeated` | An earlier request with the same operation key still holds its units or was counted. No policy is read. |
| `verify` | `verification_unavailable` | The verification failed, or returned something else than AuthFn does. |
| `permission` | `permission_denied` | The key's scopes do not cover the permission. A missing, empty or malformed list covers nothing. |
| `permission` | `permission_unavailable` | The scope check failed, as AuthFn's does for a permission that is not one `<owner>:<action>`. |
| `ip` | `client_address_unknown` | The client address could not be determined, also when there is no IP policy. |
| `ip` | `ip_denied` | An IP policy refuses the address. `scope` says whether it is the key's or the API's. |
| `ip` | `policy_unavailable` | An IP policy could not be read. |

- **Permissions are the key's AuthFn scopes** and mean what they mean in AuthFn: `*` covers everything and `orders:*` every action of `orders`. SecFn stores no permissions for a key. To change them, change the scopes in AuthFn; the next verification sees it. Register every permission you ask for in the `scopes` of your AuthFn config: AuthFn drops a scope that is not registered from what a key grants, while `*` still covers it.
- **Only the connected sources count.** A call takes the request and the service's own names for the permission and the API. It has no input for a key ID, scopes, an owner or an address. SecFn cannot tell whether a function you connect verifies anything, so connect AuthFn's own, and return what AuthFn gave, to the `policy` or as the answer of `verifyApiKey`, unchanged.
- **One owner for all policies.** Store the policies with `installation` as their `owner`. One stored under another owner, such as a tenant, is not read and denies nobody. Write them where an administrator changes them, as in `ipPolicies.set({ owner: installation, scope: "api", id: "api_orders" }, { deny: ["203.0.113.9"] })`, not when the service starts: `set` replaces the whole stored policy. An API's deny list then applies to the keys of every tenant. The owner therefore does not keep tenants apart: code that lets a tenant read or write the policy of a key must first check that the key is that tenant's.
- **Answer every denial alike**, with the same status and the result of `describeKeyPolicyDenial`. Which stage refused, and why, describes a protected policy. The time an answer takes can still differ, because an earlier refusal reads less. Pass `{ mayReadPolicy: true }` only when your own admin check allows this reader to see it; the view then adds `category` and `scope`, never a list entry or an address.
- **Changes count from the next call on, on every instance**, because the evaluator remembers nothing between calls. Do the same around it: authenticate the root key for every request, as above, because `verifyApiKey` does not check again whether the root key it is given may still act. It also needs a policy store and an AuthFn database that answer with the latest write: a lagging replica, or a query cache in front of the database, can still give the old answer.
- **A source that fails denies.** Its error is left out of the decision, so log it in the source. Only a mistake in `apiId`, or a `permission` that is not a string, rejects.
- **A trusted proxy must set the header itself.** Each address in `trustedProxies` must belong to a proxy that writes the address it sees into the header the resolver reads (`x-forwarded-for` unless configured), by appending it. Only the first proxy, which clients connect to, may replace the header instead: a later one that does erases the client, and every request is denied as `client_address_unknown`. A proxy that passes the header on unchanged lets a client choose its own address, and so get past an IP policy. List every proxy between the client and the service: the nearest address in the header that is not listed counts as the client, so with one left out the policies are checked against that proxy. The one exception is the AuthFn gateway behind such a proxy, described next.
- **Behind the AuthFn gateway**, a backend sees the gateway as its client. The gateway does not sign the client's address and passes on forwarding headers as the client sent them. Do not use IP policies in such a backend unless all of this holds: the ingress in front of the gateway sets the header `createClientAddressResolver` is configured to read, every request that reaches the gateway passes that ingress, and `trustedProxies` names the addresses the gateway connects from and those of every proxy in front of it. Without the last, the policies are checked against the address of the gateway or of one of those proxies. The gateway itself, which the client or a trusted proxy connects to, can use IP policies.

### Reporting decisions to LogFn

Set `events` to get one event for each decision, allowed or denied. It has the shape of LogFn's [key-decision event](../../logfn/typescript/README.md#key-decision-events), so `@secfn/server` needs no dependency on LogFn. Send it through a LogFn logger:

```ts
import { createKeyDecisionEvent, createLogger } from "@logfn/core";

// sinks, requestIds (your own ID for each request) and countRefusedEvent are yours.
const logger = createLogger({ name: "orders-api", level: "info", sinks });
const evaluate = createKeyPolicyEvaluator<{ request: IncomingMessage; verification: ApiKeyPolicyCheck }>({
  ...sources, // the options above
  events: {
    requestId: ({ request }) => requestIds.get(request) ?? "",
    emit: (event) => {
      try {
        const checked = createKeyDecisionEvent(event); // throws on an ID that LogFn does not accept
        logger[checked.decision === "deny" ? "warn" : "info"](checked.eventType, { keyDecision: checked });
      } catch {
        countRefusedEvent();
      }
    },
  },
});
```

- **One event for each evaluation**, for its own final decision and not for every stage on the way. As a `policy`, the evaluator decides before AuthFn's request limit and quota: `allow` at stage `ip` then says that permission and IP allowed the request, which AuthFn can still refuse. AuthFn's event `authfn.api_key.verified` has that outcome. A denial has the `stage` and `category` of the table above. An allowed request has the stage `ip`, which is the last one, and the category `allowed`: its permission was granted as well. A call that rejects because of a wrong `apiId` or `permission` made no decision and gives no event.
- **An event holds** the stage, `decision` (`allow` or `deny`), category, time, your request ID, the API ID, and the key ID when the verification named a key. SecFn never adds the secret, the client address, a policy entry, the key's scopes or an error. It passes the three IDs on as they are, so use none that contains such a value, such as a request ID built from the client address. The event names the stage that refused, which describes a protected policy, so keep it in your own logs.
- **LogFn requires a request ID.** Use your own, not a header the client sent. When `requestId` throws or returns no string, the event has an empty one, and LogFn refuses it.
- **LogFn accepts fewer IDs than SecFn:** 1 to 255 letters, digits, `_`, `.` or `-`, and nothing that looks like a credential. An event with another key, API or request ID, such as the API ID `orders:v2`, is refused. SecFn ignores whatever `emit` throws, so count refused events there, as above.
- **Reporting cannot change a decision.** `emit` is called once, after the decision is final, and not awaited. If it throws, rejects or never settles, the decision is the same, and nothing is retried or queued. SecFn handles the rejection of the promise `emit` returns; one that `emit` starts and does not return is yours to catch. What `emit` does before it returns still runs inside the evaluation, so keep that short.

## Security defaults

- **Admin routes fail closed.** Every `/admin/*` route requires the `authorize`
  callback to return `true`. If `authorize` is omitted the route is denied and a
  `permission_denied` audit event is written.
- **Secret-set reveal has its own permission.** `POST /admin/secret-sets/:id/reveal`
  checks the `secret-sets:reveal` action rather than `secret-sets:read`.
- **Runtime tokens are bound to their tenant, namespace and environment.** A service
  token issued for a specific `namespace` or `environment` only resolves secrets
  there. When the requested scope resolves cleanly but does not match the token's
  tenant, namespace or environment binding, the request returns `403` and writes a
  `permission_denied` audit event attributed to the token id (never the raw
  token; if the bearer value also appears in a request-derived field such as the
  secret key, set name, namespace or a header, it is replaced with `[redacted]`). Requests whose scope fails to resolve first (a `namespaceId` or
  `environmentId` that is unknown or belongs to another tenant, or IDs and names
  that contradict each other) are rejected earlier with `404` or `400` and no audit
  event. Unknown, revoked or expired tokens return `403` without an audit event,
  since no token can be identified.
- **Service-token creation is audited.** Issuing a token writes a `create` audit
  event (never the raw token) before the token row is stored. If the audit write
  fails, nothing is stored and the error is rethrown, so a failed issuance (or a
  crash part-way through) never leaves a usable token behind. If storing the
  row fails after the audit, the audit event names a token id that was never
  stored.
