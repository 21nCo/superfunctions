# @secfn/server

Adapter-backed SecFn server package.

The server supports `@superfunctions/db` `^0.3.4 || ^0.4.0 || ^0.5.0 || ^0.6.0`. Audit metrics require an adapter
with per-call `repeatable_read` transaction support. Release the matching
`@secfn/core` version before releasing `@secfn/server` so the server's
package-local build can install it from npm.

`@secfn/server` hosts the control plane and runtime API for secrets, service tokens, RBAC, rate limiting, scanning, and durable security audit events. It uses `@superfunctions/db` for persistence and `@superfunctions/http` for routing.

Release gates (`pnpm run typecheck`, `pnpm run build`, and `pnpm test`) resolve
installed package exports, without sibling source aliases or root lockfile
assertions. Set `SECFN_TEST_DATABASE_URL` to a disposable PostgreSQL 15+ database
to exercise the actual migration, isolation, concurrent mutation, and rollback
contracts; without it, those PostgreSQL tests are explicitly skipped, not evidence
of database integration readiness.

## Server setup

The current source also has `secfn()` in `@secfn/server`. Versions up to 0.0.6
do not export it. Export a SecFn declaration from its own module. The
Superfunctions CLI can read its versioned schema without a database, network
access, or a key.

```ts
// secfn-app.ts
import { secfn } from "@secfn/server";

export const secrets = secfn();
```

At runtime, import `secrets` and call `secrets.createServer({ database, encryption })`
with your adapter and key configuration. See [schema and migrations](https://secfn.com/docs/migrations)
for the CLI configuration. Existing apps can still use the deprecated
`createSecFnServer({ database, ...options })` or pass `db` as an alias. If both
names are supplied, they must refer to the same adapter.

## Example on PostgreSQL

Start with an empty PostgreSQL 15+ database and export its connection URL as
`DATABASE_URL`. Use Node.js 22.18+ for the TypeScript example and have `psql` and `openssl`
available. The schema generation below was tested with Superfunctions CLI
0.2.4, TypeScript 5.9.3, and Drizzle Kit 0.31.11. This walkthrough and the key
policy examples below target SecFn 0.0.6.
With the pinned Drizzle ORM version, use `skipLibCheck: true` when type-checking with `strict: true`.

```sh
npm init -y
npm pkg set type=module
npm install @secfn/server@0.0.6 @secfn/core@0.0.6 @superfunctions/db@0.6.2 drizzle-orm@0.44.7 pg
npm install --save-dev @superfunctions/cli@0.2.4 typescript@5.9.3 drizzle-kit@0.31.11 @types/node@22 @types/pg
```

Save this as `superfunctions.config.js`. The CLI finds the one-step server
setup in the 0.0.6 example and generates its Drizzle table definitions.

```js
import { defineConfig } from "@superfunctions/cli";

export default defineConfig({
  adapter: {
    type: "drizzle",
    drizzle: { dialect: "postgres", connectionString: process.env.DATABASE_URL },
  },
  libraries: ["./server.mts"],
});
```

Save the Drizzle Kit configuration as `drizzle.config.ts`.

```ts
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./superfunctions/secfn-schema.ts",
  out: "./drizzle-migrations",
  dbCredentials: { url: process.env.DATABASE_URL! },
});
```

Save the program as `server.mts`. It calls the router in process with a demo
session. In an application, verify the session before returning the actor,
tenant, and grants.

```ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import {
  createSecFnServer, type SecFnAdminAction, type SecFnRequestContext,
} from "@secfn/server";
import * as schema from "./superfunctions/secfn-schema.ts";

interface Context extends SecFnRequestContext {
  allowedActions: SecFnAdminAction[];
}

const [command, secretId] = process.argv.slice(2);
assert(command === "seed" || (command === "read" && secretId),
  "Use node server.mts seed or node server.mts read <secret-id>");
const connectionString = process.env.DATABASE_URL;
const masterKey = process.env.SECFN_MASTER_KEY;
assert(connectionString, "Set DATABASE_URL to your SecFn PostgreSQL database");
assert(masterKey, "Set SECFN_MASTER_KEY to the same master key on every run");

const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000 });
const database = drizzle(pool, { schema });
const db = drizzleAdapter({ db: database, dialect: "postgres" });
const demoSession = randomUUID();
const allowedActions: SecFnAdminAction[] = [
  "namespaces:create",
  "environments:create",
  "secrets:create",
  "secrets:reveal",
  "audit-events:list",
];

try {
  try {
    for (const table of [
      schema.secfn_namespaces, schema.secfn_environments, schema.secfn_secrets,
      schema.secfn_secret_versions, schema.secfn_audit_events,
    ]) {
      await database.select().from(table).limit(0);
    }
  } catch {
    throw new Error("Cannot read the SecFn tables. Check the host, port, database name and credentials in DATABASE_URL, then verify that the migrations ran on that database.");
  }

  const app = createSecFnServer<Context>({
    db,
    basePath: "/secfn",
    encryption: { masterKey, keyId: "example" },
    context: async (request) => {
      if (request.headers.get("cookie") === `session=${demoSession}`) {
        return { actorId: "example-operator", tenantId: "example-tenant", allowedActions };
      }
      const tenantId = request.headers.get("x-secfn-tenant") ?? undefined;
      const namespace = tenantId ? request.headers.get("x-secfn-namespace") ?? undefined : undefined;
      return { tenantId, namespace, allowedActions: [] };
    },
    authorize: (ctx, action) => Boolean(
      ctx.actorId && ctx.tenantId && ctx.allowedActions.includes(action),
    ),
    namespaceProvider: (ctx) => ctx.namespace,
  });

  async function call<T>(path: string, expectedStatus: number, body?: object): Promise<T> {
    const response = await app.router.handle(new Request(`http://localhost/secfn/admin${path}`, {
      method: body ? "POST" : "GET",
      headers: { cookie: `session=${demoSession}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }));
    assert.equal(response.status, expectedStatus, path);
    const result = await response.json() as { ok: boolean; data: T };
    assert.equal(result.ok, true);
    return result.data;
  }

  const value = "test-vault-value";
  if (command === "seed") {
    await call("/namespaces", 201, { slug: "web" });
    await call("/environments", 201, { namespace: "web", name: "production" });
    const { id } = await call<{ id: string }>("/secrets?namespace=web&environment=production", 201, {
      key: "EXAMPLE_SECRET", value,
    });
    console.log(id);
  } else {
    assert(secretId);
    const events = await call<unknown[]>("/audit-events", 200);
    assert(events.length > 0);
    const revealed = await call<{ value: string }>(`/secrets/${encodeURIComponent(secretId)}/reveal`, 200, {
      confirm: true,
    });
    assert(revealed.value === value, "The revealed value does not match the demo secret");
    console.log(`Read the saved secret. Existing audit events: ${events.length}.`);
  }
} finally {
  await pool.end();
}
```

### First run only

Check that `psql` connects to the intended database and user before applying
migrations. If it fails, check that PostgreSQL is listening and that the host,
port, database name, and credentials in `DATABASE_URL` are correct.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'SELECT current_database(), current_user;'
```

Generate the schema, create the tables, and apply the shipped SQL for the
secret-set constraint. Create the master key once, keep the file private and
out of version control, and save the secret ID that `seed` prints.

```sh
npx superfunctions generate-schema
npx drizzle-kit generate
npx drizzle-kit migrate
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f node_modules/@secfn/server/migrations/0004_secret_set_environment.sql
(umask 077; set -C; openssl rand -base64 32 > .secfn-example-key)
export SECFN_MASTER_KEY="$(cat .secfn-example-key)"
node server.mts seed
```

### Later runs

Use the same `DATABASE_URL` and master key. Replace `YOUR_SECRET_ID` with the ID
printed by `seed`. The example reads the existing audit list and reveals the
saved secret. Each reveal adds an audit event.

```sh
export SECFN_MASTER_KEY="$(cat .secfn-example-key)"
node server.mts read YOUR_SECRET_ID
```

The host supplies a durable database and verifies sessions in the `context` callback to return server-owned action grants. Unauthenticated callers get no admin grants; listing audits requires the explicit `audit-events:list` grant. This tenant-scoped example never enables global operator access. Runtime requests from `@secfn/runtime` carry only a bearer token plus `x-secfn-tenant` and `x-secfn-namespace` headers. The router reads runtime scope from the context and query, not from those headers, so the context factory must map them as shown; the token's tenant and namespace bindings are still verified against that scope, and the resulting context has no actor or admin grants. These headers are client-controlled and untrusted, so issue service tokens bound to both a tenant and a namespace; a token without those bindings accepts whatever tenant or namespace the headers name. Namespace-only runtime calls are unsupported: the server rejects a namespace without a tenant, so the example maps the namespace header only when a tenant is present. Also return trusted `ip`, `userAgent`, and `requestId` values from the host's proxy layer in the context; the server uses them for per-IP rate limits and audit events and does not read them from the request itself. A rate-limit or admin denial gets a namespace ID only when `context` is a fixed object that names the tenant, with the namespace from that object or from `namespaceProvider`; in that setup the provider must not return a namespace the caller selected. With a `context` function, as in this example, the router cannot tell a verified scope from a selected one, also when an `actorId` is set, so these denials are still recorded, without the ID.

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

### Upgrading SecFn Server and Queue

Upgrading SecFn Server from 0.0.5 to 0.0.6 and Queue from 0.3.0 to 0.3.1
requires no new schema migration on a database already migrated to SecFn
schema 4 (including `0004_secret_set_environment.sql`) and the Queue 0.3
table with `delivery_id`. After upgrading all SecFn servers, PostgreSQL hosts
can optionally run `migrations/0005_audit_event_environment.sql` to let
environment-scoped audit lists include older events for secret sets that
still exist.

### Upgrading hosts that use `@secfn/admin`

A bound `@secfn/admin` caller reads audit events and environments by ID. This needs the server release that adds the `namespaceId` and `environmentId` audit filters and `vault.lookupEnvironment`, so upgrade the server first. With an older server these calls fail with `dependency_unavailable` instead of returning events of other scopes.

- **Older audit events.** An event stored without a namespace or environment ID is returned to tenant-wide callers only. Earlier secret-set events have no environment ID: on PostgreSQL, `migrations/0005_audit_event_environment.sql` fills it in from sets that still exist and can be run again safely. It takes the schema from `secfn.migration_schema` like migration 4, and the schema version stays 4. Other databases can apply the same update. Events of deleted sets, and earlier token and denial events that name only a slug, stay tenant-wide because their owner is not certain.
- **Callers bound only by an environment name.** The name means the tenant's inherited environment. If such a caller created records in the `default` namespace's own environment of that name, bind the namespace as well (`namespace: "default"`) to keep reaching them.

## IP policies for keys and APIs

`KeyIpPolicyService` holds an allow and a deny list for a key, for an API, or for both, and checks a request against them. Save this example as `ip-policy.mts` for use with the key handler below. It uses an in-memory store for a single process. Use a shared, durable store for a deployed service.

```ts
import { createClientAddressResolver } from "@secfn/core";
import { KeyIpPolicyService } from "@secfn/server";
import { createMemoryAtomicKVStore } from "@superfunctions/db/adapters";

const store = createMemoryAtomicKVStore();
export const installation = "installation_main";
export const ipPolicies = new KeyIpPolicyService(store);
export const clientAddress = createClientAddressResolver({ trustedProxies: ["10.0.0.5"] });

export async function restrictOrders(keyId: string): Promise<void> {
  await ipPolicies.set({ owner: installation, scope: "api", id: "api_orders" }, { allow: ["203.0.113.0/24"] });
  await ipPolicies.set({ owner: installation, scope: "key", id: keyId }, { deny: ["203.0.113.9"] });
}

export async function mayCall(
  caller: { owner: string; keyId: string },
  request: { peerAddress: string | undefined; headers: Headers },
): Promise<boolean> {
  const decision = await ipPolicies.check({ ...caller, apiId: "api_orders", client: clientAddress(request) });
  return decision.allowed;
}
```

Call `restrictOrders` when an authorized administrator saves a policy. Pass
the owner and key ID from a verified caller to `mayCall`.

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

This example uses AuthFn **0.13.1** from npm (`npm install authfn@0.13.1`).
The handler maps AuthFn's authenticated session, `null`, and revoked-key
error to evaluator results. Other verification errors propagate to the
evaluator.

Save the handler as `orders-handler.mts` next to `ip-policy.mts`. The example
uses an in-memory AuthFn database. Issue keys through this AuthFn configuration
and pass the peer address from the host connection when calling `handleOrders`.
Use the application's AuthFn database for a deployed handler.

```ts
import { AuthFnApiKeyRevokedError, hasScopes } from "authfn";
import { authenticateApiKey } from "authfn/core/api-keys";
import { memoryAdapter } from "@superfunctions/db/adapters";
import {
  createKeyPolicyEvaluator, describeKeyPolicyDenial,
  type KeyPolicyDecision, type KeyPolicyEvaluatorConfig,
} from "@secfn/server";
import { clientAddress, installation, ipPolicies } from "./ip-policy.mts";

export type Connection = { request: Request; peerAddress: string | undefined };

export const authConfig = {
  database: memoryAdapter(),
  namespace: "authfn",
  scopes: { orders: ["read"] },
};

function readKey(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return /^Bearer (\S+)$/i.exec(header)?.[1] ?? "";
}

export const sources: KeyPolicyEvaluatorConfig<Connection> = {
  installation,
  verify: async ({ request }) => {
    const key = readKey(request);
    if (!key) return { code: "invalid" };
    try {
      const session = await authenticateApiKey(authConfig, key);
      return session
        ? { code: "allowed", key: { keyId: session.credential.id }, scopes: session.scopes }
        : { code: "invalid" };
    } catch (error) {
      if (!(error instanceof AuthFnApiKeyRevokedError)) throw error;
      const keyId = error.details?.keyId;
      return typeof keyId === "string" ? { code: "revoked", key: { keyId } } : { code: "invalid" };
    }
  },
  hasScopes,
  clientAddress,
  connection: ({ request, peerAddress }) => ({ peerAddress, headers: request.headers }),
  ipPolicies,
};

const evaluate = createKeyPolicyEvaluator(sources);

export function answerOrders(decision: KeyPolicyDecision): Response {
  if (!decision.allowed) {
    return Response.json(describeKeyPolicyDenial(decision), { status: 403 });
  }
  return Response.json({ orders: [] });
}

export async function handleOrders(connection: Connection): Promise<Response> {
  return answerOrders(await evaluate(connection, { permission: "orders:read", apiId: "api_orders" }));
}
```

The first refusal ends the evaluation. The table covers the evaluator's supported results. The AuthFn 0.13.1 example reports an unauthenticated key as `invalid_key`, a revocation with a key ID as `revoked_key`, and other verification errors as `verification_unavailable`.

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
- **Only the connected sources count.** A call takes the request and the service's own names for the permission and the API. It has no input for a key ID, scopes, an owner or an address. SecFn cannot tell whether a function you connect verifies anything, so derive the key ID and scopes from AuthFn's authenticated session.
- **One owner for all policies.** Store the policies with `installation` as their `owner`. One stored under another owner, such as a tenant, is not read and denies nobody. Write them where an administrator changes them, as in `ipPolicies.set({ owner: installation, scope: "api", id: "api_orders" }, { deny: ["203.0.113.9"] })`, not when the service starts: `set` replaces the whole stored policy. An API's deny list then applies to the keys of every tenant. The owner therefore does not keep tenants apart: code that lets a tenant read or write the policy of a key must first check that the key is that tenant's.
- **Answer every denial alike**, with the same status and the result of `describeKeyPolicyDenial`. Which stage refused, and why, describes a protected policy. The time an answer takes can still differ, because an earlier refusal reads less. Pass `{ mayReadPolicy: true }` only when your own admin check allows this reader to see it; the view then adds `category` and `scope`, never a list entry or an address.
- **Changes count from the next call on, on every instance**, because the evaluator remembers nothing between calls. Call AuthFn in `verify` for each request. Use a policy store and an AuthFn database that answer with the latest write so policy and key changes take effect on the next request.
- **A source that fails denies.** Its error is left out of the decision, so log it in the source. Only a mistake in `apiId`, or a `permission` that is not a string, rejects.
- **A trusted proxy must set the header itself.** Each address in `trustedProxies` must belong to a proxy that writes the address it sees into the header the resolver reads (`x-forwarded-for` unless configured), by appending it. Only the first proxy, which clients connect to, may replace the header instead: a later one that does erases the client, and every request is denied as `client_address_unknown`. A proxy that passes the header on unchanged lets a client choose its own address, and so get past an IP policy. List every proxy between the client and the service: the nearest address in the header that is not listed counts as the client, so with one left out the policies are checked against that proxy. The one exception is the AuthFn gateway behind such a proxy, described next.
- **Behind the AuthFn gateway**, a backend sees the gateway as its client. The gateway does not sign the client's address and passes on forwarding headers as the client sent them. Do not use IP policies in such a backend unless all of this holds: the ingress in front of the gateway sets the header `createClientAddressResolver` is configured to read, every request that reaches the gateway passes that ingress, and `trustedProxies` names the addresses the gateway connects from and those of every proxy in front of it. Without the last, the policies are checked against the address of the gateway or of one of those proxies. The gateway itself, which the client or a trusted proxy connects to, can use IP policies.

### Reporting decisions to LogFn

Set `events` to get one event for each decision, allowed or denied. It has the shape of LogFn's [key-decision event](https://github.com/21nCo/superfunctions/blob/dev/logfn/typescript/README.md#key-decision-events), so `@secfn/server` needs no dependency on LogFn. Install `@logfn/core@0.2.0` and save this as `orders-logging.mts` next to the handler above. The example logs to the local console and assigns an ID on arrival at the handler.

```ts
import { randomUUID } from "node:crypto";
import { createKeyDecisionEvent, createLogger } from "@logfn/core";
import { createKeyPolicyEvaluator } from "@secfn/server";
import { answerOrders, sources, type Connection } from "./orders-handler.mts";

const logger = createLogger({ name: "orders-api", level: "info" });
const evaluate = createKeyPolicyEvaluator<Connection & { requestId: string }>({
  ...sources,
  events: {
    requestId: ({ requestId }) => requestId,
    emit: (event) => {
      try {
        const checked = createKeyDecisionEvent(event);
        logger[checked.decision === "deny" ? "warn" : "info"](checked.eventType, { keyDecision: checked });
      } catch {
        logger.warn("Key decision event refused");
      }
    },
  },
});

export async function handleOrdersWithLogging(connection: Connection): Promise<Response> {
  return answerOrders(await evaluate(
    { ...connection, requestId: randomUUID() },
    { permission: "orders:read", apiId: "api_orders" },
  ));
}
```

Save this as `try-orders.mts` alongside the other files and run
`node try-orders.mts`. It prints a 200 response with the order list and a 403
response with the refusal.

```ts
import { createApiKey } from "authfn/core/api-keys";
import { restrictOrders } from "./ip-policy.mts";
import { authConfig } from "./orders-handler.mts";
import { handleOrdersWithLogging } from "./orders-logging.mts";

const key = await createApiKey(authConfig, {
  userId: null, name: "example-orders", scopes: ["orders:read"],
  metadata: { servicePrincipalId: "example-orders" },
});
await restrictOrders(key.keyId);

for (const peerAddress of ["203.0.113.8", "203.0.113.9"]) {
  const request = new Request("http://localhost/orders", {
    headers: { authorization: `Bearer ${key.secret}` },
  });
  const response = await handleOrdersWithLogging({ request, peerAddress });
  console.log(peerAddress, response.status, await response.json());
}
```

- **One event for each evaluation**, for its final decision and not for every stage on the way. A denial has the `stage` and `category` of the table above. An allowed request has the stage `ip`, which is the last one, and the category `allowed`: its permission was granted as well. A call that rejects because of a wrong `apiId` or `permission` made no decision and gives no event.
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
