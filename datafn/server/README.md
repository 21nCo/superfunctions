# @datafn/server

HTTP server runtime for DataFn. Provides DFQL query execution, mutations with idempotency and optimistic concurrency, atomic transactions, full bidirectional sync (clone/pull/push/reconcile/seed), per-user/tenant isolation, REST endpoint generation, WebSocket real-time updates, plugin hooks, and configurable limits.

**Status:** stable. DataFn packages are 0.x, so a minor release can include breaking changes.

## Installation

```bash
npm install @datafn/server @datafn/core @superfunctions/db @superfunctions/http @superfunctions/http-hono hono @hono/node-server
```

## Features

| Feature | Description |
|---------|-------------|
| **Query Execution** | DFQL queries with filtering, sorting, pagination, relations, aggregations |
| **Mutations** | CRUD with idempotency (`clientId` + `mutationId` deduplication) and optimistic concurrency (`if` guards) |
| **Relation Operations** | `relate`, `unrelate`, `modifyRelation` for many-many and other relation types |
| **Transactions** | Atomic multi-step operations with query + mutation steps |
| **Sync: Clone** | Full data download for initial hydration |
| **Sync: Pull** | Incremental cursor-based change sync |
| **Sync: Push** | Upload offline mutations from client changelog |
| **Sync: Reconcile** | Detect and resolve local/remote drift |
| **Sync: Seed** | Seed data into the database |
| **Authorization** | Per-action authorization hook |
| **Multi-User Isolation** | Per-user/tenant namespace isolation for change tracking |
| **Multi-Region Gateway** | Atomic tenant placement, pre-execution cell fencing, signed internal forwarding, bounded stale-epoch retry, and controlled moves |
| **REST Endpoints** | Optional REST wrappers over DFQL (GET/POST/PATCH/DELETE) |
| **WebSocket** | Real-time cursor broadcast for live updates |
| **Plugins** | Hook into queries, mutations, and sync on the server side |
| **Sequence Store** | Pluggable serverSeq backend: Database, Redis, KV, or chained store |
| **Payload Limits** | Configurable max query limits, transaction steps, and payload size |
| **KV Resource** | Built-in key-value resource auto-included in schema |

Multi-region gateway mode is opt-in and keeps ownership separate from the
permission-directory projection. See
[`multi-region-gateway.mdx`](../docs/content/docs/documentation/multi-region-gateway.mdx)
for configuration, error, WebSocket, consistency, migration, and operations
contracts.

### Initial region placement

DataFn provides reusable region selection without embedding a product's data
residency or capacity policy:

```typescript
import {
  readDatafnCloudflarePlacementLocation,
  selectDatafnPlacementRegion,
} from "@datafn/server/placement";

const decision = selectDatafnPlacementRegion({
  candidates: regions,
  location: readDatafnCloudflarePlacementLocation(request),
  constraints: [
    (region) => allowedRegionIds.includes(region.regionId),
    (region) => healthyRegionIds.has(region.regionId),
  ],
});
```

An eligible explicit preference wins first, trusted coordinates or continent
metadata rank the remaining regions by distance, and an optional `stableKey`
enables deterministic fallback. The returned decision records which source was
used. Applications remain responsible for defining eligible regions, collecting
explicit organization choices, and atomically claiming the resulting namespace
through the placement directory.

---

## Quick Start

With Node.js 22.12 or later and curl available, install the dependencies in an
empty folder:

```bash
npm install @datafn/server @datafn/core @superfunctions/db @superfunctions/http @superfunctions/http-hono hono @hono/node-server tsx
```

Save this example as `server.mts`:

```typescript
import { defineSchema } from "@datafn/core";
import { createDatafnServer } from "@datafn/server";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { toHono } from "@superfunctions/http-hono";
import { Hono } from "hono";
import { serve } from "@hono/node-server";

const schema = defineSchema({
  resources: [
    {
      name: "tasks",
      version: 1,
      fields: [
        { name: "id", type: "string", required: true, unique: true },
        { name: "title", type: "string", required: true },
        { name: "completed", type: "boolean", required: true, default: false },
      ],
      // The fields that requests may read and write.
      permissions: {
        read: { fields: ["id", "title", "completed"] },
        write: { fields: ["id", "title", "completed"] },
      },
    },
  ],
});

// Loses its data when the process ends. For Postgres, use drizzleAdapter from the
// same import: drizzleAdapter({ db: myDrizzleInstance, dialect: "postgres" })
const database = memoryAdapter();

const server = await createDatafnServer({
  schema,
  database,
  authorize: async (ctx, action, payload) => {
    return true; // Allow all (replace with real logic)
  },
});

const app = new Hono();
app.route("/", toHono(server.router));
const httpServer = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 3000 });

const stop = () => {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  // Stop accepting new connections and let open requests finish.
  httpServer.close(async () => {
    // await pool.end(); // Uncomment if you add the Postgres pool below.
  });
  // End the process if something stays open for too long.
  setTimeout(() => process.exit(1), 20_000).unref();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
```

Start the server from the folder where you saved the file:

```bash
node --import tsx server.mts
```

The example allows unauthenticated reads and writes and listens only on
`127.0.0.1`. Once it's running, open a second terminal and ask it for the open tasks:

```bash
curl http://127.0.0.1:3000/datafn/query \
  -H "content-type: application/json" \
  -d '{ "resource": "tasks", "version": 1, "select": ["id", "title", "completed"], "filters": { "completed": false } }'
# {"ok":true,"result":{"data":[],"nextCursor":null},"rulesPerRead":true}
```

`result.data` is empty because there are no tasks yet. DataFn 0.12.0 adds the
`rulesPerRead` field to successful query responses.

A resource without a `permissions` policy is closed: DataFn answers 403, even when
`authorize` returns `true`. Setting `allowUnknownResources: true` on the server
opens every resource that has no policy. Anyone your `authorize` lets through can
then read and write all its fields, also in resources you add later. Use it for
trying things out, not in production.

Press Ctrl+C once to stop the server, or send it `SIGTERM`. See
[Stopping the server](#stopping-the-server) for how the host lets requests finish.

---

## Configuration

### DatafnServerConfig

```typescript
interface DatafnServerConfig<TContext = any> {
  /** DataFn schema — validated and normalized at startup */
  schema: DatafnSchema;

  /** Database adapter (e.g. drizzleAdapter, memoryAdapter) */
  database?: Adapter;

  /** Server-side plugins. Import DatafnServerComposablePlugin from @datafn/server. */
  plugins?: DatafnServerComposablePlugin[];

  /**
   * Authorization callback. Called after JSON parsing, once per read for
   * a nonempty combined query and once per request elsewhere.
   * Return true to allow, false to reject with 403 FORBIDDEN.
   * Without this callback, every request is let through.
   */
  authorize?: (
    ctx: TContext,
    action:
      | "status" | "query" | "mutation" | "transact"
      | "seed" | "clone" | "pull" | "push" | "reconcile",
    payload: unknown,
  ) => Promise<boolean> | boolean;

  /**
   * Opens every resource that has no `permissions` policy to anyone `authorize`
   * lets through. Default: false, which answers 403. Only for trying things out.
   */
  allowUnknownResources?: boolean;

  /** Static request context or a request-scoped context factory. */
  context?: TContext | ((request: Request) => Promise<TContext> | TContext);

  /** Configurable limits */
  limits?: {
    /** Maximum number of records per query (default: 100) */
    maxLimit?: number;
    /** Maximum transaction steps */
    maxTransactSteps?: number;
    /** Maximum request body size in bytes */
    maxPayloadBytes?: number;
  };

  /** Rate limits per client. Off unless `enabled` is true. See "Near-limit event". */
  rateLimit?: RateLimitConfig<TContext>;

  /** Receivers for DataFn events, metrics, logs and timings */
  observability?: ObservabilityConfig;

  /** Custom server time provider (for testing) */
  getServerTime?: () => number;

  /**
   * Enable REST endpoint generation.
   * When true, generates REST wrappers alongside DFQL endpoints.
   */
  rest?: boolean;

  /**
   * Auth context provider for per-user/tenant isolation.
   * Extracts user/tenant context from request to create isolated namespaces.
   */
  authContextProvider?: {
    getContext: (ctx: TContext) => AuthContext | Promise<AuthContext>;
  };

  /** Trusted namespace and optional actor derivation from request context. */
  namespaceProvider?: {
    getNamespace: (ctx: TContext) => string | Promise<string>;
    getActorId?: (ctx: TContext) => string | undefined | Promise<string | undefined>;
  };

  /**
   * Stores beside the main database. `atomicKv` keeps and shares the rate limit
   * count and the serverSeq counter. See "Near-limit event". `kv` keeps the rate
   * limit count in "best-effort" mode.
   */
  stores?: RuntimeStores;

  /**
   * Where the serverSeq counter lives: "strict" uses `stores.atomicKv`, "db" the
   * main database. Default: "strict" when `stores.atomicKv` is set, else "db".
   */
  serverSeq?: { mode?: "strict" | "db" };

  /** Not read by the server. Use `stores.atomicKv`. */
  redis?: RedisAdapter;

  /** Not read by the server. Use `stores`. */
  kvStore?: KVStoreAdapter;

  /** Not read by the server. See "DbMapping". */
  dbMapping?: DbMapping;
}
```

Server rules run for each read of a combined request (an array sent to
`POST /datafn/query`). Plugin authorization runs for all reads, then the host
`authorize` callback runs for all reads, then `beforeQuery` runs for all reads.
Each pass runs in request order, one read at a time, and exposes that read as
`parsedBody` on the shared context. Assigning a query object to `parsedBody`
during authorization replaces the read for subsequent rules and execution.
A slow authorization rule adds its cost for each read. A refusal stops the
whole request before any read executes.
When the host returns a `kvKeys` policy, it applies only to that read.

`afterQuery` receives the transformed read and its own result. Use
`afterQueryList` to transform the full result list after the per-read hooks.
A list of one still returns a list by default. An empty list is authorized
once by the plugins and host and returns an empty list without query hooks.
Rate limiting and route response hooks still run once for the request.
Successful query envelopes include `rulesPerRead: true` beside `ok` and `result`.

### Near-limit event

This example uses `@datafn/server` 0.12.0 or later.

When `rateLimit` is enabled, the server sends one `datafn.rate_limit_near` event
as a client reaches 80% of a limit, rounded up. Within one server instance, the
receiver gets the warning before any later `datafn.rate_limited` for the same
counter window. Sending the warning starts before the triggering request gets
its answer and does not wait for delivery, so another server sharing the counter
can send a refusal or have it arrive before the warning. To try it, replace everything from `const server` through
`app.route(...)` in the [Quick Start](#quick-start) with this block. Keep the
`httpServer` declaration and the `stop` handler below it.

```typescript
import { AsyncLocalStorage } from "node:async_hooks";

// Your own code keeps the user of each running request here.
const currentUser = new AsyncLocalStorage<string>();

function readUserId(_request: Request): string | null {
  // Replace this with your own verified session or token check.
  // Until then, everyone shares the example user's count.
  return "example-user";
}

const server = await createDatafnServer({
  schema,
  database,
  context: () => ({ userId: currentUser.getStore()! }),
  authorize: async (ctx, action, payload) => {
    return true; // Keep your own rules here. Without `authorize`, everyone is let in.
  },
  rateLimit: {
    enabled: true,
    maxRequests: 100,
    windowSeconds: 60,
    keyExtractor: (ctx) => ctx.userId,
  },
  observability: {
    events: (event) => {
      if (event.type === "datafn.rate_limit_near") {
        console.warn("Close to a limit:", currentUser.getStore(), event.metadata);
        // Close to a limit: example-user { action: "query", limit: 100, count: 80, windowMs: 60000 }
      }
    },
  },
});

const app = new Hono();
app.use(async (c, next) => {
  // Your own code reads the user from the session or token.
  const userId = await readUserId(c.req.raw);
  if (!userId) return c.text("Sign in first", 401);
  return currentUser.run(userId, next);
});
app.route("/", toHono(server.router));
```

Save `server.mts`, stop the Quick Start server with Ctrl+C if it is still
running, then start it again with `node --import tsx server.mts`. Paste this
block into the second terminal while the counting window is fresh. It sends
the Quick Start query and prints each request number and HTTP status:

```sh
request=1
while [ "$request" -le 101 ]; do
  printf '%3d ' "$request"
  curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
    http://127.0.0.1:3000/datafn/query \
    -H "content-type: application/json" \
    -d '{ "resource": "tasks", "version": 1, "select": ["id", "title", "completed"], "filters": { "completed": false } }' || break
  request=$((request + 1))
done
```

Watch the server terminal for `Close to a limit:` at request 80. Requests 80
and 100 still return 200. Request 101 returns 429.

The event itself never names the user. The receiver runs inside the request that
reached the mark, so it can read the user from your own `currentUser`. This needs
no `x-request-id` header. Do not put the user into that header: the request id is
part of the event.

`keyExtractor` says which client a request counts for. Without it the server
counts per namespace from `namespaceProvider`. Without either, all users share one
count: they get one warning together, and one busy user can cause refusals for
the others.

There is one event per client, action and window. In `best-effort` mode, servers
that share the cache can each send one. The event holds the `x-request-id` header
as `requestId`, if the request has one, and never the client key, the path or a
network address. A receiver that fails does not change the answer. Plugin
routes send neither this event nor `datafn.rate_limited`.

By default each process keeps its own count in memory, and a restart sets it back
to zero. To share one count between servers and keep it over a restart, set
`stores.atomicKv`. The Postgres example uses `@superfunctions/db` 0.7.0 or later.
Install the Postgres driver in the Quick Start folder:

```bash
npm install pg
```

Use a running Postgres database where the connecting user can create the counter
table. For a local database that accepts connections without a password, save
`DATABASE_URL` once in a `.env` file beside `server.mts`. For example, if your
local database is `postgres` on port `55432` and your database user is `fixture`,
the file contains this line:

```dotenv
DATABASE_URL=postgres://127.0.0.1:55432/postgres?user=fixture
```

Use your local database's user, port and database name, and keep `.env` out of
version control. If the connection requires a password, save the connection
string in your server host's secret settings so it supplies `DATABASE_URL` to
the process at startup.

Paste this block before `const server`:

```typescript
import pg from "pg";
import { createSqlAtomicKVStore, SQL_ATOMIC_KV_DDL } from "@superfunctions/db";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error(
    "DATABASE_URL is required. For password-free local Postgres, set it in .env beside server.mts. " +
    "For a connection that requires a password, use your server host's secret settings.",
  );
}

const pool = new pg.Pool({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 2_000,
});
pool.on("error", (error) => console.error("Counter database connection:", error));
// In production, create the table in a migration.
await pool.query(SQL_ATOMIC_KV_DDL.postgres);

const atomicKv = createSqlAtomicKVStore({
  dialect: "postgres",
  query: async (sql, params) => (await pool.query(sql, params)).rows,
});
```

Add `stores: { atomicKv },` after `database,` in the server options and uncomment
`await pool.end();` in the Quick Start's `stop` handler. Start or restart the
server from the Quick Start folder with this command. It loads `.env` when the
file exists:

```bash
node --env-file-if-exists=.env --import tsx server.mts
```

For Redis, use `redisAtomicKVStore` from `@superfunctions/db/adapters`. A store of your own
implements `AtomicKVStoreAdapter` from `@superfunctions/db`. DataFn counts with its
`incr`, which must add and return the new value in one atomic step for all servers,
and must let the key expire after `ttlSeconds`. It also reads with `get`.

Setting `stores.atomicKv` changes two defaults:

- `rateLimit.mode` becomes `"strict"` and uses the shared store for counting.
  `"local"` keeps the rate-limit count in memory.
- The `serverSeq` counter for sync moves to the store as well. Set
  `serverSeq: { mode: "db" }` to keep it in the main database. Use the same setting
  on every server that shares the database.

If the counter store becomes unreachable while this server is running in strict
mode, the Quick Start query returns HTTP 500 with
`{"error":"Internal Server Error"}` and no `Retry-After` header. The host logs
`Router error:` followed by the store error on stderr. Check that the server can
reach the store and restore the connection.
Callers can retry a read after a delay and should verify the outcome of a write
before retrying it.

Set `rateLimit.nearLimit` to `{ ratio: 0.5 }` for another mark, or to `false` to
turn the event off. `ratio` must be above 0 and at most 1. With a limit below 5,
the default mark is the last allowed request.

### DbMapping

The server does not read `dbMapping`, so setting it changes nothing. To share the
rate limit count or the `serverSeq` counter, set `stores.atomicKv` as shown in
[Near-limit event](#near-limit-event).

```typescript
type DbMapping = {
  /** Backend for serverSeq counter: "db" | "redis" | "kv" */
  serverseq?: "db" | "redis" | "kv";
  /** Backend for caching */
  cache?: "db" | "redis" | "kv";
};
```

---

## Endpoints

### GET /datafn/status

Server health check, schema hash, capabilities, and limits.

```json
{
  "ok": true,
  "result": {
    "schemaHash": "a1b2c3...",
    "capabilities": [
      "dfql.query", "dfql.mutation", "dfql.transact",
      "sync.seed", "sync.clone", "sync.pull", "sync.push", "sync.reconcile"
    ],
    "limits": { "maxLimit": 100 },
    "serverTimeMs": 1707000000000
  }
}
```

### POST /datafn/query

Execute DFQL queries with full filtering, sorting, pagination, and relation expansion.

**Request:**

```json
{
  "resource": "tasks",
  "version": 1,
  "select": ["id", "title", "completed"],
  "filters": { "completed": false },
  "sort": ["title:asc"],
  "limit": 20
}
```

**Response:**

```json
{
  "ok": true,
  "result": {
    "data": [
      { "id": "task:1", "title": "Buy milk", "completed": false }
    ],
    "nextCursor": null
  }
}
```

**Filter operators:**

| Operator | Example | Description |
|----------|---------|-------------|
| `eq` (implicit) | `{ "status": "active" }` | Equals |
| `eq` (explicit) | `{ "status": { "eq": "active" } }` | Equals |
| `ne` | `{ "status": { "ne": "archived" } }` | Not equals |
| `gt` / `gte` | `{ "age": { "gt": 18 } }` | Greater than / or equal |
| `lt` / `lte` | `{ "age": { "lt": 65 } }` | Less than / or equal |
| `like` | `{ "name": { "like": "%john%" } }` | Case-sensitive pattern match |
| `ilike` | `{ "name": { "ilike": "%john%" } }` | Case-insensitive pattern match |
| `is_null` | `{ "deletedAt": { "is_null": true } }` | Is null |
| `is_not_null` | `{ "email": { "is_not_null": true } }` | Is not null |
| `in` | `{ "status": { "in": ["active", "pending"] } }` | In set |
| `nin` | `{ "status": { "nin": ["archived"] } }` | Not in set |
| `contains` | `{ "tags": { "contains": "urgent" } }` | Array/JSON contains |

**Logical groups:**

```json
{
  "$or": [
    { "status": "active" },
    { "priority": { "gte": 4 } }
  ]
}
```

### POST /datafn/search

Search several resources at once. The database answers this search; a configured
`searchProvider` is not called for it. The provider still answers `search` in a
query of one resource and `server.search()`.

The DB adapter must report native text search
(`capabilities.operations.fulltext`). Of the adapters in `@superfunctions/db`,
the Drizzle adapter does; the Kysely, Prisma and memory adapters do not. Without
it, every request is refused with status 400 and code `DFQL_UNSUPPORTED`, never
answered with an empty list. A server with a search provider can search one
resource at a time instead, with `search` in a query.

**Request:**

```json
{
  "query": "test",
  "resources": ["tasks", "projects"],
  "limit": 20,
  "prefix": true,
  "fuzzy": 0.2,
  "fieldBoosts": { "title": 2, "name": 1 }
}
```

**Response:**

```json
{
  "ok": true,
  "result": {
    "results": [
      { "resource": "tasks", "id": "task:1", "score": 1, "data": {} }
    ]
  }
}
```

The results are the records and fields that a query of each resource returns to
the same caller:

- A record is found when one of its readable text fields that are searched
  contains the whole `query` as one piece of text. The score is 1 when a field
  begins with it, and lower the later it stands in the field.
- Upper and lower case may count, depending on the database; on PostgreSQL they
  count at present.
- `fields` names the fields to search. A resource that has none of them is left
  out.
- Trashed records, archived records and records with an inactive ancestor are
  left out. Set `metadata.includeTrashed`, `metadata.includeArchived` or
  `metadata.includeAncestorInactive` to `true` to include them.
- `limit` and `limitPerResource` count the records the caller may read.
- `prefix`, `fuzzy` and `fieldBoosts` are validated and accepted, but they may
  have no effect here.
- An aborted request ends with `DFQL_ABORTED`.

**Aggregation queries:**

```json
{
  "resource": "tasks",
  "version": 1,
  "groupBy": ["status"],
  "aggregations": {
    "count": { "fn": "count" },
    "avgPriority": { "fn": "avg", "field": "priority" }
  },
  "having": { "count": { "gt": 5 } }
}
```

### POST /datafn/mutation

Execute mutations with idempotency and optimistic concurrency.

**Insert:**

```json
{
  "resource": "tasks",
  "version": 1,
  "operation": "insert",
  "clientId": "client:device-1",
  "mutationId": "m-001",
  "id": "task:abc",
  "record": { "title": "New task", "completed": false }
}
```

**Merge (partial update):**

```json
{
  "resource": "tasks",
  "version": 1,
  "operation": "merge",
  "clientId": "client:device-1",
  "mutationId": "m-002",
  "id": "task:abc",
  "record": { "completed": true }
}
```

**Delete:**

```json
{
  "resource": "tasks",
  "version": 1,
  "operation": "delete",
  "clientId": "client:device-1",
  "mutationId": "m-003",
  "id": "task:abc"
}
```

**Optimistic concurrency (if guards):**

```json
{
  "resource": "tasks",
  "version": 1,
  "operation": "merge",
  "id": "task:abc",
  "record": { "status": "completed" },
  "if": { "status": "in_progress" }
}
```

`/datafn/mutation` and `/datafn/transact` reject the mutation with `CONFLICT` if the guard condition is not met, but `/datafn/push`, which carries the mutations a client queues in offline storage, does not evaluate `if` and applies it anyway, so send a guarded write to one of the first two.

**Relation operations:**

```json
{
  "resource": "tasks",
  "version": 1,
  "operation": "relate",
  "id": "task:1",
  "relation": "tags",
  "targetId": "tag:urgent"
}
```

| Operation | Description |
|-----------|-------------|
| `relate` | Create a relation between records |
| `unrelate` | Remove a relation |
| `modifyRelation` | Update relation metadata |

**Response:**

```json
{
  "ok": true,
  "result": {
    "ok": true,
    "mutationId": "m-001",
    "affectedIds": ["task:new-uuid"],
    "errors": [],
    "deduped": false
  }
}
```

- `deduped: true` means the mutation was already applied (idempotency).

### POST /datafn/transact

Atomic multi-step transactions mixing queries and mutations.

Atomic execution needs database transactions. When the adapter reports `capabilities.transactions.supported === false` (for example the Drizzle adapter on SQLite or Cloudflare D1), an atomic transact with any mutation step returns HTTP 400 with `DFQL_UNSUPPORTED` (`details.path: "atomic"`) before anything is written. Send `"atomic": false` to apply steps one at a time.

With a `searchProvider`, `insert`, `merge`, `replace`, `trash`, `restore`, `archive`, `unarchive` and `delete` steps update search for the records they write, including records written by a delete's relation policy or another cascade. The server sends each record's stored state after commit, with its committed revision when available, even if API responses omit revisions. If a newer state is committed meanwhile, it sends that record again. An atomic request that rolls back updates nothing. With `"atomic": false`, updates include writes that were stored before a step failed. A provider failure is logged and does not change the response.

`relate`, `modifyRelation` and `unrelate` do not update search, either in a `transact` request or as single mutations.

**Request:**

```json
{
  "transactionId": "tx-batch",
  "atomic": true,
  "steps": [
    {
      "query": {
        "resource": "tasks",
        "version": 1,
        "select": ["id"],
        "filters": { "completed": false }
      }
    },
    {
      "mutation": {
        "resource": "tasks",
        "version": 1,
        "operation": "merge",
        "id": "task:1",
        "record": { "completed": true }
      }
    }
  ]
}
```

**Response:**

```json
{
  "ok": true,
  "result": {
    "ok": true,
    "results": [
      { "kind": "query", "ok": true, "result": { "data": [...] } },
      { "kind": "mutation", "ok": true, "result": { ... } }
    ]
  }
}
```

### POST /datafn/clone

Full data download for initial hydration. Supports pagination.

**Request:**

```json
{
  "version": 1,
  "tables": ["tasks", "categories"]
}
```

**Response:**

```json
{
  "ok": true,
  "result": {
    "ok": true,
    "data": {
      "tasks": [{ "id": "task:1", "title": "..." }],
      "categories": [{ "id": "cat:1", "name": "..." }]
    },
    "cursors": {
      "tasks": "42",
      "categories": "15"
    }
  }
}
```

### POST /datafn/pull

Incremental sync — only returns changes since the last cursor.

**Request:**

```json
{
  "version": 1,
  "cursors": {
    "tasks": "42",
    "categories": "15"
  }
}
```

**Response:**

```json
{
  "ok": true,
  "result": {
    "ok": true,
    "records": {
      "tasks": [{ "id": "task:3", "title": "New since last pull", "__deleted": false }]
    },
    "cursors": {
      "tasks": "44",
      "categories": "15"
    }
  }
}
```

### POST /datafn/push

Upload offline mutations from the client changelog.

**Request:**

```json
{
  "version": 1,
  "mutations": [
    {
      "resource": "tasks",
      "version": 1,
      "operation": "insert",
      "clientId": "client:device-1",
      "mutationId": "m-offline-1",
      "record": { "title": "Created offline" }
    }
  ]
}
```

### POST /datafn/reconcile

Detect and resolve drift between local and remote state.

**Request:**

```json
{
  "version": 1,
  "counts": {
    "tasks": 42,
    "categories": 8
  }
}
```

### POST /datafn/seed

Seed data into the database.

**Request:**

```json
{
  "data": {
    "tasks": [
      { "id": "task:seed-1", "title": "Seeded Task", "completed": false }
    ]
  }
}
```

---

## Multi-User / Multi-Tenant Isolation

Isolate change tracking per user or tenant. Each namespace gets its own `serverSeq` counter, ensuring users see only their own changes.

```typescript
const server = await createDatafnServer({
  schema,
  database: adapter,
  authContextProvider: {
    getContext: (ctx) => ({
      userId: ctx.session?.userId,
      tenantId: ctx.session?.tenantId,
    }),
  },
});
```

**Namespace format:**
- No auth: `datafn` (default)
- Single-tenant: `user:${userId}`
- Multi-tenant: `tenant:${tenantId}:user:${userId}`

**Behavior:**
1. On each request, `authContextProvider.getContext(ctx)` is called
2. A namespace is derived from `userId` and optional `tenantId`
3. All change tracking (serverSeq, change records) uses this namespace
4. Pull/clone only returns changes from the user's namespace
5. If `getContext()` fails, falls back to default `datafn` namespace

---

## Sequence Store

The server uses a `SequenceStore` for generating monotonically increasing sequence numbers. Choose the backend that fits your infrastructure:

```typescript
// Default: use main database
const server = await createDatafnServer({
  schema,
  database: adapter,
});

// Redis for high-throughput atomic INCR
const server = await createDatafnServer({
  schema,
  database: adapter,
  redis: myRedisAdapter,
  dbMapping: { serverseq: "redis" },
});

// KV store (e.g. Cloudflare KV, DynamoDB)
const server = await createDatafnServer({
  schema,
  database: adapter,
  kvStore: myKVAdapter,
  dbMapping: { serverseq: "kv" },
});
```

**Available implementations:**

| Store | Backend | Best for |
|-------|---------|----------|
| `DatabaseSequenceStore` | Main DB | Simple deployments |
| `RedisSequenceStore` | Redis | High throughput, atomic INCR |
| `KVSequenceStore` | KV store | Serverless environments |
| `ChainedSequenceStore` | Chain | Primary + database chain (e.g. Redis → DB) |

### createSequenceStore(config)

Factory that creates the appropriate store based on `dbMapping`:

```typescript
import { createSequenceStore } from "@datafn/server";

const store = createSequenceStore({
  db: myAdapter,
  redis: myRedisAdapter,
  dbMapping: { serverseq: "redis" },
});
```

---

## REST Endpoints (Optional)

Enable REST wrappers alongside DFQL endpoints:

```typescript
const server = await createDatafnServer({
  schema,
  database: adapter,
  rest: true, // Enable REST endpoints
});
```

**Generated routes:**

| Method | Path | Maps to |
|--------|------|---------|
| GET | `/datafn/resources/:resource` | Query wrapper |
| POST | `/datafn/resources/:resource` | Insert wrapper |
| PATCH | `/datafn/resources/:resource/:id` | Merge wrapper |
| DELETE | `/datafn/resources/:resource/:id` | Delete wrapper |

---

## WebSocket

The server exposes a WebSocket handler for real-time cursor broadcasts:

```typescript
const server = await createDatafnServer({ schema, database: adapter });

// Wire WebSocket connections to server handler
wss.on("connection", (ws) => {
  const client = { id: ws.id, send: (msg) => ws.send(msg) };
  server.websocketHandler.addClient(client);
  ws.on("message", (data) => server.websocketHandler.handleMessage(client, data));
  ws.on("close", () => server.websocketHandler.removeClient(client));
});
```

---

## Plugins

Server-side plugins intercept queries, mutations, and sync:

```typescript
const auditPlugin: DatafnPlugin = {
  name: "server-audit",
  runsOn: ["server"],

  afterMutation(ctx, mutation, result) {
    console.log("Server mutation:", mutation);
  },

  beforeSync(ctx, phase, payload) {
    console.log(`Sync ${phase} started`);
    return payload; // Return modified payload or original
  },
};

const server = await createDatafnServer({
  schema,
  database: adapter,
  plugins: [auditPlugin],
});
```

---

## Server Instance

`createDatafnServer` returns a `DatafnServer`:

```typescript
interface DatafnServer<TContext = any> {
  /** HTTP router — wire to your framework (Hono, Express, etc.) */
  router: Router<TContext>;

  /** WebSocket handler for real-time updates */
  websocketHandler: {
    addClient(client: WebSocketClient): void;
    removeClient(client: WebSocketClient): void;
    handleMessage(client: WebSocketClient, data: string): void;
  };

  /** Refuse new requests with 503 and wait for those in progress */
  close(): Promise<void>;
}
```

Use `@superfunctions/http-hono` or `@superfunctions/http-express` to mount the router:

```typescript
// Hono
import { toHono } from "@superfunctions/http-hono";
app.route("/", toHono(server.router));

// Express
import { toExpress } from "@superfunctions/http-express";
app.use("/", toExpress(server.router));
```

### Stopping the server

On the first `SIGINT` (Ctrl+C) or `SIGTERM`, DataFn closes itself: it answers new
requests with 503, closes its WebSocket clients and waits up to
`shutdownTimeoutMs` (10 seconds by default) for requests in progress. It does not
end the process itself. The `stop` handler already in the Quick Start closes
the host's HTTP listener on the same signal. If the host owns a database pool,
close it in the `httpServer.close` callback after the open HTTP requests finish.

The process exits once its remaining work is done. After the last
answer, a kept-alive connection can hold it for a few seconds longer, so keep the
deadline at least 10 seconds above `shutdownTimeoutMs`. Do not call
`process.exit()` in the signal handler itself, because that cuts off requests in
progress. Waiting for `server.close()` there does not help either: DataFn is
already closing, so the call returns at once. A second signal ends the process
immediately.

### Erasing a namespace

`server.eraseNamespace(namespace, options?)` removes everything DataFn stores
for one namespace, for example from an account-deletion job:

```typescript
const { deleted, total, tombstones, pendingDirectoryTasks, pendingPlanParts } =
  await server.eraseNamespace("user:alice");
// pendingPlanParts > 0: the erase is incomplete; call again.
```

It removes the namespace's resource rows (including KV and other built-ins),
many-many join rows, change-log payloads, revisions, idempotency and seed
rows; its public links (with their directory entries) and the grants and
sharing edges it issued, legacy per-resource grant tables included; and the
grants, memberships and hierarchy edges its principals hold in other
namespaces. Legacy `__datafn_permissions_<resource>` tables are covered for
every schema resource and, on SQL adapters with raw SQL (Kysely, Drizzle),
for every such table the database lists, including those of resources no
longer in the schema, by its `userId` or `user_id` column (a listed table
with neither fails the call), whatever characters the resource name holds
(`client-notes`); on other adapters only schema resources' tables are. A
schema resource or join table whose name has the prefix is
never treated as a grant table. The namespace itself is taken as its principal (`user:alice`);
pass `{ principalIds: ["user:alice"] }` when the namespace is not one.
Every resource's records are removed from the search provider first, and
again as they are deleted (a write in between may have indexed one again).

What clients see:

- Each erased record gets an id-only delete change (no payload), and each
  join edge a join delete change (its two endpoints), so every device that
  still syncs the namespace, its own or a grantee's, drops them on its next
  pull. Delete changes already in the namespace's change log keep no payload
  either (a join delete keeps its endpoints). Pass `{ tombstones: false }` to keep nothing in
  the change log when no client can sync the namespace again.
- A grant, membership or hierarchy edge removed from another namespace gets
  the delete change an unshare or membership removal records there, with
  only the fields pull reads.
- Each actor of another namespace that held an erased principal (directly
  or through the hierarchy, as pull and access checks resolve it) gets one
  revocation change there, which only its own pull reads, on any page: it
  revokes the records the actor could read only through the principals it
  lost, never one it could not read. The plan is computed before those rows
  are removed and kept in the erased namespace's idempotency rows until the
  changes are recorded, so a retry still revokes what an interrupted call
  removed. A plan part is recorded (and dropped) only once its rows are
  confirmed gone and the actor no longer holds what it lists; one an earlier
  call for other `principalIds` left with its rows still there stays, and the
  result's `pendingPlanParts` counts it: the erase is incomplete until a call
  with those principals finishes it. Check `pendingPlanParts` and call again
  until it is 0: each part is dropped as soon as it is recorded, so a retry
  records none twice, and a call reads at most 100 principals' grants,
  leaving the parts past that to the next call. Idempotency retention dates the plan and
  tombstone cursors of an unfinished erase anew instead of pruning them.
  A missing table leaves any part that needs it pending.
- Connected WebSocket clients of the erased namespace, and of each namespace
  that got one of these changes, receive a cursor message to pull, as after
  a push (an interrupted call's changes included).
- The namespace's sequence counter (`__datafn_meta`, or the atomic store's
  key) is kept: a reused namespace id continues above every cursor a client
  holds, instead of restarting at 1.

Behavior:

- Idempotent: each step deletes by predicate, so a call after a partial
  failure completes the erase, and a later call returns `total: 0`. Records
  are tombstoned before they are deleted, table by table in key order from a
  cursor saved after each page (in the namespace's idempotency rows), so each
  call (such as a Workers invocation with a fixed query budget) continues
  where the last one stopped. Records written behind a cursor are tombstoned
  from their changes; the erase reads no change written before it began.
- From before the first tombstone until the erase finishes, a clone of the
  namespace is refused with `CONFLICT` (reason `namespace_erase_running`),
  and so is a clone during which an erase ran: it would hold a tombstoned
  record past its tombstone. An interrupted erase keeps refusing clones until
  a retry completes; pulls keep working and return the deletes. The erase
  state lives in reserved `__datafn_meta` rows with `namespace` NULL, outside
  idempotency retention. The generation and scrub rows stay after the erase,
  like the sequence counter. SQL adapters use case-independent encodings of
  exact namespace keys, the same whichever adapter opens the database, and
  read matching legacy rows so an interrupted erase can resume after an
  upgrade. Upgrade every worker that shares the database before you erase a
  namespace: earlier releases do not read the new rows, so they do not see an
  erase that a newer worker runs.
- With a transactional adapter and row-level namespace isolation, mutations,
  pushes, atomic transacts and creating a public link take the namespace fence
  before applying changes. A failure to take it (a lock or connection
  timeout, a lost connection, an exhausted serialization retry) is retryable
  and leaves no mutation receipt. An erase generation change returns
  `CONFLICT`. These transactions and the transactional erase require a SQL
  adapter that exposes its dialect. On MySQL, `__datafn_meta` must use
  InnoDB, and so must `__datafn_idempotency` for a write with a `clientId` and
  a `mutationId`, whose receipt it holds. A database that cannot provide the fence refuses writes with
  `retryable: false`, and so does an adapter that reports transactions but has
  no `rawSql`.
  A public link, its grant and its activation commit together, and its
  directory entry follows. `POST /datafn/public-links` answers 409 `CONFLICT`
  with `retryable: true` while an erase is unfinished, or when one starts before
  the entry is written; the erase removes a link committed before it. It answers
  500 when the entry cannot be written, also if an erase started before. An erase
  that starts later removes the link and its entry. If the erase state cannot be
  read after the entry is written, the link stays and a warning is logged.
  Revoking a link takes no fence.
  A push that spans a completed erase gives its later changes sequences above
  those the erase wrote.
  A push fails as a whole, with nothing written, when such an adapter's
  connection fails to start a transaction.
- **Adapters that cannot take the fence.** The fence does not work with the
  Prisma adapter, with an adapter that reports no transactions (memory, or
  Drizzle on SQLite and D1), or with a driver that refuses to start one (its
  error says "not supported", "not implemented" or "No transactions support in",
  and has no error code).
  In this section all of these count as adapters without transactions: their
  writes are not held back while an erase is unfinished, and overlapping erases
  are not kept apart. An erase through another adapter does not hold back their
  writes to the same database. With such an adapter, stop the namespace's
  requests first and run one erase at a time.
- With a transactional adapter, an unfinished erase also refuses these writes,
  with a retryable `CONFLICT`, until a later call completes it. An erase that
  can never finish is refused before it blocks writes, where DataFn can tell
  in advance (a legacy grant table without the expected columns, or the SQLite
  cycle below, a missing internal table that cannot be created, or on MySQL a
  `__datafn_idempotency` table, which holds the erase's plan, or a
  `__datafn_changes` table, which holds its delete changes, that is not
  InnoDB; the error gives the `ALTER TABLE` statement). If a call fails later with
  `DATAFN_NAMESPACE_ERASE_UNSUPPORTED`, or an earlier release left such an
  erase unfinished, correct the rows or the table directly in the database,
  not through DataFn, then call the erase again.
- Each call takes the erase over. Every delete is bounded by the change-log
  sequence the call read after its tombstones: a record (or change) written
  after it stays. A call another one took over fails with
  `DATAFN_NAMESPACE_ERASE_SUPERSEDED` before its next write; calling again
  completes the erase. With a transactional adapter, a call fails with the same
  code ("another erase has claimed this namespace") when another one claimed
  the namespace while its plugin hooks ran, and deletes nothing from DataFn's
  own tables. Of overlapping calls one goes on, and a call that another one
  overtook after its first database read fails with that code too, also when
  the other one has finished by then. A call counts as later, and erases what is
  there, when its first database read runs after the other one finished. That
  can be a call made before the other one returned: on a shared connection, a
  first read that waits behind the other one's last transaction runs after it.
  Sharing a connection does not otherwise put two calls in order. An erase that
  stopped after its claim is taken up by the next call. None of this holds for
  adapters that cannot take the fence.
- The payload scrub of retained delete changes saves its position after each
  page, so a retry (and a later erase) continues it.
- Public links and grants go first, so an interrupted erase stops serving
  them before it reaches the records. Every record is tombstoned before any
  is deleted. Join rows go before records, and a record that references
  another resource's record goes before it, so the foreign keys
  drizzle-codegen emits (`integrity: "database"`) hold: a cycle is broken by
  dropping application-only and cascading references from the order, then
  by clearing the namespace's nullable references that close it; a blocking
  self-reference is cleared first, or its rows are deleted leaves first when
  its column is not nullable; rows left in a cycle then point at
  themselves before they are deleted. On SQLite and D1, where a RESTRICT key
  is checked as each row goes and a unique column leaves no value to point
  at, such a cycle cannot be deleted: the erase fails with
  `DATAFN_NAMESPACE_ERASE_UNSUPPORTED`, naming the resource, and the cycle's
  rows stay as they were, every column included (every retry fails the same
  way until the host breaks the cycle). The erase checks for such a cycle
  before it clears any nullable reference, reading the table's foreign-key
  actions through the adapter's `inspectSqliteModel` (`@superfunctions/db`
  0.4.2 or later); when the adapter cannot confirm them it refuses the same
  way. An adapter without that method (not SQLite) keeps the
  point-at-themselves fallback. An adapter-confirmed rename for this case is
  tracked in DATA-130.
  The check runs before anything is erased. With an adapter without
  transactions, a cycle written after it is found later: grants, links and
  join rows are then erased and tombstones recorded, and no record row has been
  cleared or deleted.
- A grant's permission-directory entry is removed by a durable outbox task
  written before the grant row is deleted and applied after, so a drainer
  writing the entry back concurrently cannot revive it, and a task an
  interrupted call leaves behind is applied by the background drainer.
- Other pending permission-directory work of the namespace is applied, not
  discarded. A task another drainer holds (or one waiting to retry) is left
  to it and counted in `pendingDirectoryTasks`; a later call settles it too.
- Emits `datafn.namespace.erased` with the rows removed per table, the
  tombstones written, the pending directory tasks and the pending plan parts.
- Stop accepting the namespace's requests first (for example by revoking its
  sessions), and run one erase of a namespace at a time: a write that commits
  during the erase can leave rows that a second call removes. A plugin's own
  tables are not covered by the erase's lock, so for them this rule is the only
  protection, and rows the app writes after the plugin's `eraseNamespace` hook
  ran stay until the next erase. With a transactional adapter, a call
  another one took over deletes nothing written since from DataFn's own tables
  (no record, revision, public link, grant, membership or edge) and records no
  delete change for it. Its search-index deletes are outside the database, so
  they have no such guarantee. Other adapters have no conditional write that
  would fence the writes of an overlapping call.
- A plugin's `eraseNamespace` hook gets the namespace-scoped adapter and runs
  before the erase claims the namespace, outside its lock. DataFn first checks
  what it can refuse the erase for (the fence, a legacy grant table without the
  expected columns, the internal tables, the SQLite cycle above), so an erase refused by a check
  leaves the plugin's rows in place. An error in the hook, or a lost connection
  after it ran, stops the erase; the next call completes it. The links of
  `createDatafnPublicLinksPlugin` are DataFn's own: they are deleted after the
  claim, under the lock. Without the lock all hooks run in the plugins' order.
- Only a table that does not exist (PostgreSQL, MySQL, SQLite, or a model
  the adapter does not map) counts as empty, and only when a plain read of
  that step's own table fails the same way: a trigger or view that
  references a missing table, the search provider or a directory fails the
  call.
- A server without the public-links plugin still erases the default
  `publicLink` table's rows, so the token is refused everywhere (resolving
  reads the row). A custom `modelName` needs the plugin.
- Requires row-level namespace isolation; otherwise it throws
  `DatafnNamespaceEraseError` with code `DATAFN_NAMESPACE_ERASE_UNSUPPORTED`.
- FileFn files and bytes are not DataFn data; delete them through FileFn.

---

## Exports

```typescript
// Server factory and types
export { createDatafnServer }
export type { DatafnServerConfig, DatafnServer }
export type { StatusResult }

// Sequence store
export type { SequenceStore, DbMapping }
export {
  createSequenceStore,
  RedisSequenceStore,
  KVSequenceStore,
  DatabaseSequenceStore,
  ChainedSequenceStore,
}
```

### Subpath exports

`@datafn/server/testing` exports `createMemorySearchProvider()`, an in-memory search provider for testing revision ordering and delete tombstones.

## License

MIT

## Repairing inherited inactivity

`recomputeAncestorInactive` scans a bounded batch in one namespace; resume with
`nextCursor`. `recomputeAncestorInactiveAll` repeats scans until a verification
sweep finds no changes or skipped compare-and-set writes. Check `converged`;
`updated: 0` alone is not proof of completion. `skipped` counts concurrent-write
conflicts. Dry runs count mismatches without writing.

Repair derives values from ancestor archive/trash state and relation links,
never from stored `isAncestorInactive` flags. Cycles, missing/malformed parents,
and traversal-limit violations throw explicit errors. `batchSize`, `maxSweeps`
and `maxGraphNodes` must be positive safe integers; `maxGraphNodes` defaults to
10,000 visited nodes per repaired row. A failed batch can be replayed safely;
earlier completed writes are idempotent.

Run repair with ancestor/link mutations quiesced. The compare-and-set protects
each derived field from a concurrent propagation write; it does not provide an
atomic snapshot across all ancestor records. Resume and verify after concurrent
activity settles before relying on repaired values for a consumer migration.

## Classifying legacy record grants

Existing PostgreSQL and SQLite SPV2 installations add nullable
`grant_identity` and `grant_incarnation` fields with `ADD_GRANT_IDENTITY_SQL` and
`ADD_GRANT_INCARNATION_SQL` or the equivalent generated Drizzle migration. Apply
both columns before updating the Drizzle mapping or deploying the updated
server. Share issuance, reissuance, and V1 backfill write the new incarnation
column. Run the classifier after upgrading the grant writers and mapping.
V1-only installations first need canonical SPV2 rows.

The classifier supports three grant stores: the in-memory adapter, SQLite and
PostgreSQL. It rejects any other store, including MySQL, before reading a grant
and writes nothing. Grants in those stores keep no classification and stay on
the legacy lookup. MySQL classification is not supported.

Use `classifyLegacyGrantIdentities(adapter, { namespace, rowLevelNamespace, regionField, verifyRecipients, dryRun })`
from server-side migration code. Pass the effective row-level namespace policy.
The default scans the `__ns` partition. Supply the adapter's discriminator field
as `{ enabled: true, columnName }` for a custom column. Set `storagePartitionColumn`
when the adapter maps that field to a differently named SQL column. Use `false` for a store
without row-level partitioning, which scans by `resourceNs` instead.
With partitioning enabled, use the raw adapter to also quarantine active grants
with a NULL or malformed discriminator in the requested resource namespace.
SQL classification uses the adapter's raw SQL connection, even when called through
a namespace wrapper. For partitioned in-memory storage, pass the unwrapped
adapter so the sweep can see the discriminator. A grant in another valid
partition is handled by that partition's sweep.

Both the classifier and the reader require `regionField`. For a multi-region
deployment, name the stored adapter field (`"resourceRegion"` or
`"resource_region"`) and use a mapping that includes it. Pass `false` for a
store without a region field. A stored NULL is part of the guarded snapshot.
If a row omits the declared field, the sweep reports `changed` without writing
and the reader returns `unclassified`.

The verifier supplies recipient identities
from authoritative evidence about the exact historical grant passed to it.
The grant's resource namespace and a matching directory name alone are
insufficient evidence. Qualification requires a direct grant for one record and
a `viewer`, `editor`, or `owner` level. Missing evidence, conflicting recipients,
a missing or mismatched partition when partitioning is enabled, wildcard or
inherited scope, unsupported levels, malformed timestamps, and object values that
no SQL column stores are classified for quarantine. Qualification requires timestamps within the JavaScript safe integer range.
The sweep reads SQL integers losslessly. A reader that receives an unsafe
number projection treats the row as unclassified.

Each result includes the grant `id` (which may be a non-string value on SQLite
when a malformed primary key is quarantined, paired with its physical `locator`)
and its `storagePartition`, which is the stored discriminator or `null` for an
unpartitioned store. The pair distinguishes grants with the same ID in different
partitions. If multiple active candidates share the pair, the sweep reports and
quarantines each physical row.

Dry runs return proposed changes. A write sweep binds the classification to
the current grant incarnation and assigns one to a historical row that lacks it.
Version 3 markers and `readStoredLegacyGrantClassification` ship in the first
`@datafn/server` release after 0.10.1.
Classification markers use format version 3 across all supported stores (memory,
SQLite, and PostgreSQL); markers written before version 3 read as `unclassified`
on every adapter and must be re-swept after upgrading. On SQLite, qualified
version-3 markers also embed a lossless storage fingerprint, and rows whose
non-timestamp integers cannot be projected losslessly by the driver are
quarantined. The sweep reports `changed` when the physical row or its raw
snapshot changed since it was read (or on a transaction-disabled memory adapter
when a snapshot field holds `0` or `-0`, where signed-zero equality cannot be
enforced atomically at write time). After an interruption or concurrent edit,
rerun the sweep and verify the evidence against the current row snapshot.
Pass the complete stored row, the server-selected read namespace and the same
`rowLevelNamespace` policy to `readLegacyGrantClassification(row, namespace, options)`.
Supply the actual stored discriminator for partitioned rows. Namespace-wrapped
projections, partial rows, and markers for another incarnation read as unclassified.
On SQLite, `readLegacyGrantClassification` fails closed (`unclassified`) when a
qualified text field decodes with `U+FFFD` or unpaired surrogates, when any text
field of a UTF-16 database contains a surrogate pair such as an emoji, or when a
`REAL` region is a whole number outside the JavaScript safe integer range. The
decoded value cannot distinguish those from damaged or rounded storage; use
`readStoredLegacyGrantClassification(adapter, id, options)` to read and verify
the row and its lossless storage fingerprint in a single storage snapshot. Existing
authorization continues to use the legacy lookup until the qualified cutover.
