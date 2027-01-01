# @datafn/client

Offline-first, reactive client for DataFn. Provides fluent Table and KV APIs, reactive signals for UI binding, browser-owned IndexedDB storage, native-backed Core Data storage through `@datafn/swift-bridge`, bidirectional synchronization, an event bus, transactions, plugins, and multi-user data isolation.

**Status:** stable. DataFn packages are 0.x, so a minor release can include breaking changes.

## Installation

```bash
npm install @datafn/client @datafn/core
```

For Apple WebView hosts that want Swift-owned persistence and sync:

```bash
npm install @datafn/client @datafn/core @datafn/swift-bridge
```

## Topology Matrix

| Topology | Local persistence | Remote persistence | Sync owner |
|---|---|---|---|
| Browser-owned | IndexedDB | DataFn server | JavaScript |
| Native-backed DataFn-server | Core Data | DataFn server | Swift |
| Native-backed CloudKit | Core Data | CloudKit private database | Swift |

Native-backed mode is explicit. It does not silently fall back to IndexedDB if the bridge is missing.

## Features

| Feature | Description |
|---------|-------------|
| **Fluent Table API** | `client.table("resource")` — scoped queries, mutations, signals |
| **Reactive Signals** | Live queries that auto-update when data changes |
| **KV Store** | Built-in key-value API with signal support (`client.kv`) |
| **Offline Storage** | IndexedDB and Memory adapters with changelog-based offline mutations |
| **Synchronization** | Clone, pull, push, cloneUp, reconcile — with hydration plans |
| **Offline-Only Mode** | `sync.mode: "local-only"` — no server required |
| **Event Bus** | Global event stream for mutations and sync lifecycle |
| **Transactions** | Atomic multi-step operations across resources |
| **Plugin System** | Intercept queries, mutations, and sync with custom logic |
| **Date Codec** | Automatic serialization/parsing of Date fields |
| **Multi-User Isolation** | Per-user IndexedDB databases via `authContext` + storage factory |
| **Extension Adapter** | Browser-extension support via `remoteAdapter` with remote subscriptions |
| **Type-Safe** | Full TypeScript inference from your schema |

---

## Quick Start

```typescript
import { createDatafnClient, IndexedDbStorageAdapter } from "@datafn/client";
import type { DatafnSchema } from "@datafn/core";

const schema: DatafnSchema = {
  resources: [
    {
      name: "tasks",
      version: 1,
      fields: [
        { name: "id", type: "string", required: true, unique: true },
        { name: "title", type: "string", required: true },
        { name: "completed", type: "boolean", required: true, default: false },
      ],
    },
  ],
};

const client = createDatafnClient({
  schema,
  clientId: "device-" + crypto.randomUUID(),
  storage: new IndexedDbStorageAdapter("my-app-db"),
  sync: {
    offlinability: true,
    remote: "http://localhost:3000/datafn",
  },
});

// Start sync (clone + pull + push engine)
await client.sync.start();

// Insert a record
await client.table("tasks").mutate({
  operation: "insert",
  record: { title: "Hello DataFn", completed: false },
});

// Create a reactive signal
const signal = client.table("tasks").signal({
  filters: { completed: false },
  sort: ["-createdAt"],
});

signal.subscribe((result) => {
  console.log("Active tasks:", result.data);
});
```

## Native-backed Apple WebView Mode

When the same web app is embedded inside a SwiftUI host, configure the client with native-backed bridge adapters instead of IndexedDB:

```typescript
import { createDatafnClient } from "@datafn/client";
import {
  createNativeBackedRemoteAdapter,
  createNativeBackedSearchProvider,
  createNativeBackedStorageAdapter,
  createNativeSyncController,
  createWKWebViewBridgeBus,
} from "@datafn/swift-bridge";

const bus = createWKWebViewBridgeBus({ handlerName: "datafn" });

const client = createDatafnClient({
  schema,
  clientId: "apple-webview-device",
  namespace: "org-1:user-1",
  storage: createNativeBackedStorageAdapter(bus),
  searchProvider: createNativeBackedSearchProvider(bus),
  sync: {
    owner: "native",
    mode: "sync",
    offlinability: true,
    remoteAdapter: createNativeBackedRemoteAdapter(bus),
    native: {
      syncController: createNativeSyncController(bus),
      remoteMode: "datafn-server",
      expectedSchemaHash: "todo-app-example-v1",
      failIfUnavailable: true,
      remoteProfile: "default",
    },
  },
});
```

For CloudKit-backed personal apps, change `remoteMode` to `"icloud"`. In both native-backed modes:

- Swift owns persistence and synchronization.
- Swift also owns the SearchFn-backed local index.
- The JavaScript `SyncEngine` must stay inactive.
- DataFn must fail before persistence starts if the bridge is unavailable.
- IndexedDB must not be used as a fallback persistence or search-index layer.
- CloudKit syncs records only. Search index files remain derived local state on each device.

---

## Client Configuration

### createDatafnClient(config)

```typescript
interface DatafnClientConfig<S extends DatafnSchema> {
  /** Your DataFn schema definition */
  schema: S;

  /** Stable client/device identifier — required for offline + idempotency */
  clientId: string;

  /** Sync configuration (see below) */
  sync?: DatafnSyncConfig;

  /**
   * Local persistence adapter.
   * Can be a direct adapter instance or a factory function for multi-user isolation.
   */
  storage?: DatafnStorageAdapter | DatafnStorageFactory;

  /** Auth context for multi-user/multi-tenant data isolation */
  authContext?: AuthContext | AuthContextProvider;

  /** Default for every signal's `cache.staleTimeMs` (see "Stale time") */
  signals?: { staleTimeMs?: number };

  /** Optional plugins for hook execution */
  plugins?: DatafnPlugin[];

  /** Custom timestamp function (for testing) */
  getTimestamp?: () => number;

  /**
   * Custom ID generator for insert operations.
   * Default: `${idPrefix || resource}:${crypto.randomUUID()}`
   */
  generateId?: (params: { resource: string; idPrefix?: string }) => string;
}
```

### DatafnSyncConfig

```typescript
interface DatafnSyncConfig {
  /**
   * Explicit mode selection.
   * - "sync": requires remote or remoteAdapter
   * - "local-only": no server required; all tables start as "ready"
   */
  mode?: "sync" | "local-only";

  /** Enable offline support (requires storage) */
  offlinability?: boolean;

  /** Remote server URL for the default HTTP transport */
  remote?: string;

  /** Injected remote adapter (takes precedence over remote URL) */
  remoteAdapter?: DatafnRemoteAdapter;

  /** Enable WebSocket for real-time server-push updates */
  ws?: boolean;

  /** WebSocket URL (derived from remote if omitted) */
  wsUrl?: string;

  /** Push engine: interval between batches (ms). Default 2000. */
  pushInterval?: number;

  /** Push engine: records per batch. Default 100. */
  pushBatchSize?: number;

  /** Push engine: max retries per mutation. Default 3. */
  pushMaxRetries?: number;

  /** Hydration plan for large datasets */
  hydration?: {
    /** Resources that MUST be cloned before the app is considered "ready" */
    bootResources?: string[];
    /** Resources that hydrate in the background after boot */
    backgroundResources?: string[];
    /** Per-resource clone page size (or a single number for all) */
    clonePageSize?: number | Record<string, number>;
  };

  /** Wait and retry when the server rate limits a clone. Default 6 retries. */
  cloneRateLimitRetry?: DatafnRateLimitRetryConfig;

  /** Wait and retry when the server rate limits a query or search. Default 3 retries. */
  readRateLimitRetry?: DatafnRateLimitRetryConfig;
}
```

### Rate-limited reads

When the server refuses a remote query or search with a rate limit (HTTP 429, `RATE_LIMITED` or `DATAFN_ROUTE_RATE_LIMITED`), the client waits for the time the server gives in `Retry-After` and sends it again. Without that time it backs off exponentially. No other error is retried.

```typescript
const client = createDatafnClient({
  schema,
  clientId: "device-1",
  sync: {
    mode: "sync",
    remote: "https://api.example.com/datafn",
    // These are the defaults. `maxRetries: 0` turns retrying off.
    readRateLimitRetry: {
      maxRetries: 3,
      baseDelayMs: 1000,
      multiplier: 2,
      maxDelayMs: 60000, // caps the computed backoff, not Retry-After
      jitterMs: 500,
    },
  },
});
```

- One read waits at most 65 seconds in total, enough for a full 60-second window. If the server asks for more, the refusal is reported right away.
- While it waits, a signal stays `loading` (first read) or `refreshing` (re-read after a change). Its `error` is set only when the retries end; a re-read that follows a failed read keeps that earlier `error` until it ends.
- Waiting queries share one wake-up time, each with its own jitter, so they do not all return at once. Searches share another, because the server counts them separately.
- Disposing the signal, destroying the client or aborting the read's `signal` cancels the wait, and nothing more is sent. A cancelled query or search rejects with `DFQL_ABORTED`. A batch query is one request, so its wait ends once every query in it is aborted. Disposing a combined signal (such as `resourceCountsSignal`) does the same for each of its reads that nothing else follows.
- If a sync makes the resource available in storage while its signal waits, the signal reads storage at once instead.

---

## Table API

The `client.table(name)` method returns a scoped handle for a specific resource. You can also access tables as properties: `client.tasks` is equivalent to `client.table("tasks")`.

```typescript
const tasks = client.table("tasks");
// or equivalently:
const tasks = client.tasks;
```

### table.query(fragment)

Execute a query scoped to this resource.

```typescript
const result = await tasks.query({
  select: ["id", "title", "completed"],
  filters: { completed: false },
  sort: ["-createdAt"],
  limit: 20,
});
// result.data = [{ id: "task:...", title: "...", completed: false }, ...]
```

**Query features:**
- `select` / `omit` — field selection
- `filters` — operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `is_null`, `is_not_null`, `in`, `nin`, `contains`
- Logical groups: `$and`, `$or`
- `sort` — multi-field: `["name", "-createdAt"]` (prefix `-` = descending)
- `limit` / `offset` — offset-based pagination
- `cursor` — cursor-based pagination (`{ after: {...} }`)
- `count` — return count only
- `groupBy` / `aggregations` / `having` — aggregation queries
- `search` — full-text search

### Search (Provider-Backed, Local-First)

DataFn search is provider-backed when `searchProvider` is configured. In sync mode, search is local-first after hydration is ready.

Topology-specific search ownership:

- Browser-owned mode: use a JavaScript SearchFn provider, typically `@searchfn/datafn-provider` with `@searchfn/adapter-indexeddb`.
- Native-backed Apple WebView mode: use `createNativeBackedSearchProvider(bus)` so Swift executes search against the shared native SearchFn backend.
- Native-backed CloudKit mode: the same native SearchFn backend is used, but CloudKit syncs records only; index files are rebuilt and maintained locally per device.

`table.query()` search block options:

```typescript
const result = await tasks.query({
  search: {
    query: "test",
    prefix: true,
    fuzzy: 0.2,
    fieldBoosts: { title: 2, description: 1 },
  },
});
```

Cross-resource search with explicit source routing:

```typescript
const result = await client.search({
  query: "test",
  resources: ["tasks", "projects"],
  prefix: true,
  fuzzy: 0.2,
  fieldBoosts: { title: 2, name: 1 },
  source: "auto", // auto | local | remote
});
```

`source` semantics:

- `auto` (default): local-first; falls back to remote if local provider path is unavailable.
- `local`: force local provider execution.
- `remote`: force remote `/datafn/search` execution.

If the requested source is unavailable, DataFn returns `DFQL_UNSUPPORTED`.

MiniSearch-only plugin mode is still supported for compatibility, but provider-backed mode is the recommended path.

### table.mutate(fragment)

Execute a mutation scoped to this resource.

```typescript
// Insert
await tasks.mutate({
  operation: "insert",
  record: { title: "New task", completed: false },
});

// Merge (partial update)
await tasks.mutate({
  operation: "merge",
  id: "task:abc",
  record: { completed: true },
});

// Replace (full update)
await tasks.mutate({
  operation: "replace",
  id: "task:abc",
  record: { title: "Updated", completed: true },
});

// Delete
await tasks.mutate({
  operation: "delete",
  id: "task:abc",
});
```

**Mutation operations:**

| Operation | Description |
|-----------|-------------|
| `insert` | Create a new record |
| `merge` | Partial update (only specified fields) |
| `replace` | Full update (replaces entire record) |
| `delete` | Delete a record |

**Relation operations** (use `client.mutate()` with full resource/version):

| Operation | Description |
|-----------|-------------|
| `relate` | Create a relation between records |
| `unrelate` | Remove a relation between records |
| `modifyRelation` | Update relation metadata |

```typescript
// Tag a todo with a category (many-many relation)
await client.mutate({
  resource: "todos",
  version: 1,
  operation: "relate",
  id: "todo:1",
  relation: "tags",
  targetId: "cat:work",
});

// Remove a tag
await client.mutate({
  resource: "todos",
  version: 1,
  operation: "unrelate",
  id: "todo:1",
  relation: "tags",
  targetId: "cat:work",
});
```

**Advanced mutation features:**
- **Idempotency**: `clientId` + `mutationId` for deduplication
- **Optimistic concurrency**: `if` guards are checked for writes sent to `/datafn/mutation` or `/datafn/transact` (as `client.transact` does), but `@datafn/server` does not check them for the mutations `mutate` queues in offline storage, which are sent through `/datafn/push`
- **Context**: pass arbitrary context data to plugins and events

### table.signal(fragment)

Create a reactive signal — a live query that auto-refreshes when data changes.

```typescript
const activeTasks = tasks.signal({
  filters: { completed: false },
  sort: ["-createdAt"],
});

// Get current value
console.log(activeTasks.get());

// Subscribe to changes
const unsub = activeTasks.subscribe((result) => {
  console.log("Tasks:", result.data);
  console.log("Loading:", result.loading);
});

// Check states
activeTasks.loading;     // true while initial fetch is in progress
activeTasks.error;       // non-null if last fetch failed
activeTasks.refreshing;  // true while background refresh is in progress
```

**Signal features:**
- Lazy fetch: only loads data when first subscribed
- Auto-refresh: re-runs when mutations affect the query footprint
- Debounced batching: multiple rapid mutations trigger a single refresh
- Caching: signals with the same query share a single cached instance (via `dfqlKey`)

#### Stale time

When a signal without subscribers gets one again, it delivers its cached result and re-reads the query. Set `cache.staleTimeMs` to skip that re-read while the last successful read is younger than the given time. The default, 0, always re-reads.

```typescript
const activeTasks = tasks.signal(
  { filters: { completed: false } },
  { cache: { staleTimeMs: 30_000 } },
);

// Or for every signal of the client; a signal's own option wins.
const client = createDatafnClient({ schema, clientId: "device-1", signals: { staleTimeMs: 30_000 } });
```

- Any write made through this client causes a re-read on return, whatever the time and whichever resource it writes, since a server hook can make a query read any resource. That includes debounced, silent and failed writes, KV writes, imports, `sync.seed`, `sync.push` and `sync.cloneUp`, `publicLinks.create` and `publicLinks.revoke`, and transactions, except those with only query steps. A KV write with a delay (`debounceMs`) counts when it is sent, not from the call: until then, a returning reader may still use its cached result.
- A returning reader may use its cached result until the stale time expires, even if sync has already stored changes from another device.
- An account change or a timezone change that affects the query ends the freshness window.
- A query that groups by the user's timezone re-reads on every return when the client has a `temporal.timezoneResolver`, since its answers can change without notice.
- An unsubscribed signal is dropped after `cache.idleTtlMs` (default 5 minutes), so keep that at least as long as `staleTimeMs`. The client warns once in development when it is not. A batch signal looked up again after it was dropped can still reuse source results that are within the stale time.
- A relation signal from `table.relation(name).signal(id, query, options)` follows the same rules as a table signal: with zero or no stale time, it re-reads on every return.
- With a positive stale time, batch signals such as `resourceCountsSignal` re-read their source queries when those results expire or a write invalidates them. With the option unset or set to 0, they keep their existing write-driven refresh behavior. KV signals refresh on writes.

### table.subscribe(handler, filter?)

Subscribe to events for this resource only.

```typescript
tasks.subscribe((event) => {
  console.log(`${event.action} on ${event.resource}:`, event.ids);
});
```

---

## KV API

The built-in key-value store provides a schemaless storage layer that syncs alongside your typed resources. Access it via `client.kv`.

```typescript
// Set a value
await client.kv.set("user:theme", "dark");

// Get a value
const theme = await client.kv.get<string>("user:theme");
// → "dark"

// Merge into an object value
await client.kv.set("user:prefs", { fontSize: 14, lang: "en" });
await client.kv.merge("user:prefs", { fontSize: 16 });
// → { fontSize: 16, lang: "en" }

// Delete a key
await client.kv.delete("user:theme");

// Reactive signal for a key
const themeSignal = client.kv.signal<string>("user:theme", {
  defaultValue: "dark",
});

themeSignal.subscribe((value) => {
  document.body.className = value; // Updates reactively
});
```

### KV API Reference

| Method | Signature | Description |
|--------|-----------|-------------|
| `get` | `get<T>(key): Promise<T \| null>` | Read a value |
| `set` | `set<T>(key, value, params?): Promise<Result>` | Write a value (replace semantics) |
| `merge` | `merge(key, patch, params?): Promise<Result>` | Shallow-merge into existing object |
| `delete` | `delete(key, params?): Promise<Result>` | Remove a key |
| `signal` | `signal<T>(key, options?): DatafnSignal<T>` | Reactive signal for a key |

KV data is stored in the built-in `kv` resource and participates in sync (clone/pull/push) like any other resource.

---

## Offline-Only Mode

Run the client with no server at all. All data lives in local storage only.

```typescript
const client = createDatafnClient({
  schema,
  clientId: "local-device",
  storage: new IndexedDbStorageAdapter("my-app-local"),
  sync: {
    mode: "local-only",
  },
});

// No sync.start() needed — all tables are immediately "ready"
// Queries and mutations work against local storage
await client.table("tasks").mutate({
  operation: "insert",
  record: { title: "Offline task" },
});
```

When in `local-only` mode:
- All resource hydration states are set to `"ready"` immediately
- Queries execute against local storage only
- Mutations apply optimistically to local storage
- No network calls are made
- The sync facade methods (`clone`, `pull`, `push`) throw if called

---

## Synchronization

### Sync Facade

```typescript
client.sync.seed(payload)       // Seed data to server
client.sync.clone(payload)      // Full data download
client.sync.pull(payload)       // Incremental sync (cursor-based)
client.sync.push(payload)       // Upload local mutations
client.sync.cloneUp(options?)   // Upload local data to server
```

### Sync Engine

When `offlinability` is true, the sync engine manages the full lifecycle:

```typescript
await client.sync.start();       // Start sync engine (clone → pull loop → push loop)
client.sync.stop();              // Stop sync engine
await client.sync.pullNow();     // Trigger immediate pull
await client.sync.cloneNow();    // Trigger immediate clone
await client.sync.reconcileNow(); // Trigger reconcile
```

**Sync engine behavior:**
- On `start()`: clones boot resources, then starts pull and push intervals
- Pull on visibility change: re-fetches when tab becomes visible
- Push batching: queues mutations and pushes in batches at `pushInterval`
- Push retries: retries failed pushes up to `pushMaxRetries` times

### Hydration States

Each resource tracks its hydration state:

| State | Description |
|-------|-------------|
| `notStarted` | No data has been cloned yet |
| `hydrating` | Clone is in progress |
| `ready` | Data is available for queries |

Configure boot vs background resources to control app readiness:

```typescript
sync: {
  hydration: {
    bootResources: ["tasks", "projects"],     // Must clone before app is ready
    backgroundResources: ["audit_log"],        // Hydrates after boot
    clonePageSize: { tasks: 500, audit_log: 100 },
  },
}
```

### CloneUp

Upload local data to the server (e.g. after working offline):

```typescript
const result = await client.sync.cloneUp({
  resources: ["tasks"],         // Which resources to upload (default: all)
  includeManyMany: true,        // Upload join rows too
  recordOperation: "merge",     // "merge" | "replace" | "insert"
  batchSize: 100,               // Records per batch
  maxRetries: 3,                // Retries per batch
  failFast: false,              // Stop on first error?
  clearChangelogOnSuccess: true, // Drain changelog after upload
  setGlobalCursorOnSuccess: true,// Update cursors
  pullAfter: true,              // Pull new data after upload
});

console.log(result.uploadedCount);
```

---

## Event Bus

Subscribe to global events or filter by resource, type, action, and more.

```typescript
// Global subscription
const unsub = client.subscribe((event) => {
  console.log(event.type, event.resource, event.ids);
});

// Filtered subscription
const unsub2 = client.subscribe(
  (event) => console.log("Task mutated:", event),
  {
    type: "mutation_applied",
    resource: "tasks",
    action: ["insert", "merge"],
  },
);
```

### EventFilter

```typescript
type EventFilter = {
  type?: string | string[];
  resource?: string | string[];
  ids?: string | string[];
  mutationId?: string | string[];
  action?: string | string[];
  fields?: string | string[];
  contextKeys?: string[];
  context?: Record<string, unknown>;
};
```

### matchesFilter

Utility to check if an event matches a filter programmatically:

```typescript
import { matchesFilter } from "@datafn/client";

if (matchesFilter(event, { resource: "tasks", type: "mutation_applied" })) {
  // handle
}
```

---

## Transactions

Execute atomic multi-step operations:

```typescript
const result = await client.transact({
  transactionId: "tx-complete-all",
  atomic: true,
  steps: [
    {
      query: {
        resource: "tasks",
        version: 1,
        select: ["id"],
        filters: { completed: false },
      },
    },
    {
      mutation: {
        resource: "tasks",
        version: 1,
        operation: "merge",
        id: "task:1",
        record: { completed: true },
      },
    },
    {
      mutation: {
        resource: "tasks",
        version: 1,
        operation: "delete",
        id: "task:2",
      },
    },
  ],
});
```

---

## Storage Adapters

### IndexedDbStorageAdapter

Persistent browser storage backed by IndexedDB. Supports multi-user isolation.

```typescript
import { IndexedDbStorageAdapter } from "@datafn/client";

// Simple usage
const storage = new IndexedDbStorageAdapter("my-app-db");

// Multi-user isolation
const storage = IndexedDbStorageAdapter.createForUser(
  "my-app-db",
  userId,
  tenantId, // optional
);
// Creates database: "my-app-db_tenant-456_user-123"
```

To find out whether a namespace already has a database, without creating one, use
`probeNamespace` with the same first two arguments as `createForNamespace`,
`baseDbName` and `namespace`:

```typescript
const presence = await IndexedDbStorageAdapter.probeNamespace("my-app-db", "org-456:user-123");
// "present" | "absent" | "unsupported"
```

`"unsupported"` means that the host has no `indexedDB.databases()`, so presence is
unknown; do not treat it as absent. The call rejects when the host fails to list its
databases. The result is a snapshot: another tab can create or delete the database
right after it.

### MemoryStorageAdapter

In-memory storage for testing — data is lost on page refresh.

```typescript
import { MemoryStorageAdapter } from "@datafn/client";

const storage = new MemoryStorageAdapter();
```

### DatafnStorageAdapter Interface

Implement this interface for custom storage backends:

```typescript
interface DatafnStorageAdapter {
  // Records
  getRecord(resource: string, id: string): Promise<Record<string, unknown> | null>;
  listRecords(resource: string): Promise<Record<string, unknown>[]>;
  upsertRecord(resource: string, record: Record<string, unknown>): Promise<void>;
  deleteRecord(resource: string, id: string): Promise<void>;
  findRecords(resource: string, field: string, value: unknown): Promise<Record<string, unknown>[]>;
  countRecords(resource: string): Promise<number>;

  // Join rows (many-many relations)
  listJoinRows(relationKey: string): Promise<Array<Record<string, unknown>>>;
  getJoinRows(relationKey: string, fromId: string): Promise<Array<Record<string, unknown>>>;
  getJoinRowsInverse(relationKey: string, toId: string): Promise<Array<Record<string, unknown>>>;
  upsertJoinRow(relationKey: string, row: Record<string, unknown>): Promise<void>;
  setJoinRows(relationKey: string, rows: Array<Record<string, unknown>>): Promise<void>;
  deleteJoinRow(relationKey: string, from: string, to: string): Promise<void>;
  countJoinRows(relationKey: string): Promise<number>;

  // Sync state
  getCursor(resource: string): Promise<string | null>;
  setCursor(resource: string, cursor: string | null): Promise<void>;
  getHydrationState(resource: string): Promise<DatafnHydrationState>;
  setHydrationState(resource: string, state: DatafnHydrationState): Promise<void>;

  // Offline changelog
  changelogAppend(entry: Omit<DatafnChangelogEntry, "seq">): Promise<DatafnChangelogEntry>;
  changelogList(options?: { limit?: number }): Promise<DatafnChangelogEntry[]>;
  changelogAck(options: { throughSeq: number }): Promise<void>;
}
```

---

## Multi-User / Multi-Tenant Isolation

Isolate data per user in separate IndexedDB databases.

### Option 1: AuthContextProvider (recommended)

```typescript
import { createDatafnClient, IndexedDbStorageAdapter } from "@datafn/client";

const client = createDatafnClient({
  schema,
  clientId: "device-uuid",
  authContext: authClient.contextProvider, // implements { getContext(): AuthContext }
  storage: (ctx) =>
    IndexedDbStorageAdapter.createForUser("my-app", ctx.userId, ctx.tenantId),
  sync: { remote: "http://localhost:3000/datafn" },
});
```

### Option 2: Direct AuthContext

```typescript
const client = createDatafnClient({
  schema,
  clientId: "device-uuid",
  authContext: { userId: "user-123", tenantId: "tenant-456" },
  storage: (ctx) =>
    IndexedDbStorageAdapter.createForUser("my-app", ctx.userId, ctx.tenantId),
  sync: { remote: "http://localhost:3000/datafn" },
});
```

When a user logs out and another logs in, create a new client instance. Each user's data remains isolated in their own IndexedDB database.

## Password-wrapped E2EE keys

`createPasswordWrappedKeyProvider` is an optional `DatafnE2eeProvider` for JavaScript-owned client E2EE. Use a stable namespace identifier for the same data on every device. Give each namespace its own provider and client configuration. The application chooses the envelope store and handles password prompts, account authorization, recovery, and local data policy.

```typescript
import { createPasswordWrappedKeyProvider } from "@datafn/client";

const provider = createPasswordWrappedKeyProvider({ namespace, store });
await provider.unlock(password);

// Pass this config to createDatafnClient after unlocking.
const e2ee = { enabled: true, provider };

// In an unlocked session, change the wrapping password.
await provider.rewrap(newPassword);

// When signing out or retiring a device, stop its client and release its key.
provider.dispose();
```

Call `create(password)` in place of `unlock(password)` when provisioning a new namespace. Provisioning requires an absent envelope. Keep the envelope accessible to other authorized devices for as long as the encrypted records exist. `unlock` reads and authenticates it without writing. `rewrap` uses the unlocked session and an atomic write against the revision that session opened. It preserves the data key and key reference, so existing records stay readable. After a conflict, open the latest envelope with its current password in a fresh provider before retrying. After a rejected write, the prior password and envelope still work.

`getMetadata()` returns the authenticated `{ version, namespace, keyRef }` while unlocked and `null` while locked or disposed. Invalid transitions reject with a `PasswordWrappedKeyError` code such as `locked`, `conflict`, `disposed`, or `unlock-failed`. Keep a provider for the lifetime of its unlocked session. Each instance runs one lifecycle operation at a time. Disposal releases the in-memory key and prevents pending operations from restoring it. If a submitted write commits during disposal, the operation still resolves with the committed metadata. Use the password from that write to unlock a fresh provider. Other open sessions keep access to the same data key until they dispose. Anyone with an older envelope and its password can still open the same key.

### Envelope storage

Implement `PasswordWrappedKeyEnvelopeStore` in the application. `read(namespace)` returns a committed `{ revision, envelope }` or `null`. Store the envelope as an opaque JSON string. `compareAndSet(namespace, expectedRevision, envelope)` must atomically compare the current revision and write the entire new envelope with a fresh revision. It returns that revision on success and `null` on conflict. An expected `null` matches only an absent entry. Keep revisions unique within the namespace even across deletion and reinsertion. A thrown error must leave the write unapplied, so a store backed by a remote service must resolve ambiguous commit outcomes itself.

The provider uses Web Crypto in secure browser contexts and Node runtimes with global Web Crypto enabled. Version 1 derives a wrapping key with PBKDF2-HMAC-SHA-256 at 600,000 iterations and a fresh 16-byte salt, then wraps a random 256-bit data key with AES-GCM and a fresh 12-byte IV. The wrap authenticates the namespace, version, and key reference. Fields use AES-GCM with a fresh 12-byte IV and authenticate the namespace, key reference, record coordinates, and DataFn's field AAD. Binary envelope fields use unpadded base64url. Namespace identifiers and key references are limited to 256 UTF-16 code units. Passwords contain 1–1024 UTF-16 code units of well-formed Unicode and are encoded as UTF-8 without normalization.

### Legacy envelopes

An application can expose a legacy value through its store as the JSON string `{ "version": 0, "namespace": "your-namespace", "payload": "app-owned serialized envelope" }`. The serialized envelope limit is 16,384 UTF-16 code units. DataFn calls the optional `legacyDecoder({ namespace, password, payload })` once per valid version-0 unlock, after checking the outer namespace. The decoder must authenticate the legacy payload and its namespace with the supplied password, then return the original `keyRef` and transfer a 32-byte `Uint8Array` as `dataKey`. DataFn accepts `Uint8Array` values across JavaScript realms and clears the returned view after use, including on validation failure. Malformed envelopes, unknown versions, and failed version-1 authentication never reach the decoder.

Legacy unlock leaves storage intact. A successful `rewrap` replaces the version-0 envelope atomically with version 1. The hook upgrades key storage. Reading existing field ciphertext also requires the same key reference, field encoding, and authenticated data format as this provider.

Install Playwright's bundled Chromium with `npm exec -w @datafn/client -- playwright install chromium --only-shell`. Run `npm run test:browser:e2ee -w @datafn/client` to exercise the provider and round-trip suites in Chromium.

---

## Date Codec

Automatic serialization and parsing of `date` fields.

```typescript
import {
  serializeDateFields,
  parseDateFields,
  parseQueryResultDates,
} from "@datafn/client";

// Serialize Date objects to timestamps for mutations
const serialized = serializeDateFields(schema, "tasks", {
  title: "Hello",
  createdAt: new Date(),
});

// Parse timestamps back to Date objects
const parsed = parseDateFields(schema, "tasks", {
  title: "Hello",
  createdAt: 1707000000000,
});

// Parse all date fields in a query result
const result = parseQueryResultDates(schema, "tasks", queryResult);
```

---

## Plugins

Extend client behavior with plugins that intercept queries, mutations, and sync.

```typescript
import type { DatafnPlugin } from "@datafn/core";

const loggingPlugin: DatafnPlugin = {
  name: "logger",
  runsOn: ["client"],

  afterMutation(ctx, mutation, result) {
    console.log("Mutation:", mutation, "Result:", result);
  },

  afterSync(ctx, phase, payload, result) {
    console.log(`Sync ${phase}:`, result);
  },
};

const client = createDatafnClient({
  schema,
  clientId: "...",
  plugins: [loggingPlugin],
  // ...
});
```

---

## Remote Adapter

The default HTTP transport is used when you provide `sync.remote`. For custom transport (WebSocket-only, browser extension, etc.), implement `DatafnRemoteAdapter`:

```typescript
interface DatafnRemoteAdapter {
  query(q: unknown): Promise<unknown>;
  mutation(m: unknown): Promise<unknown>;
  transact(t: unknown): Promise<unknown>;
  seed(payload: unknown): Promise<unknown>;
  clone(payload: unknown): Promise<unknown>;
  pull(payload: unknown): Promise<unknown>;
  push(payload: unknown): Promise<unknown>;
  reconcile(payload: unknown): Promise<unknown>;
}
```

### Extension Adapter

For browser extensions, the remote adapter can include event subscription support:

```typescript
const client = createDatafnClient({
  schema,
  clientId: "extension-popup",
  sync: {
    remoteAdapter: {
      ...transportMethods,
      onEvent(handler) { /* wire inbound events */ },
      subscribeRemote(filter) { /* register subscription */ },
      unsubscribeRemote(id) { /* remove subscription */ },
    },
  },
});
```

---

## Request budgets in tests

Import `expectRequests` from `@datafn/client/testing`. For a unit test, give the
instrumented `fetch` to the transport under test. Supply a fetch stub to avoid
making a network call.

```typescript
import { DefaultHttpTransport } from "@datafn/client";
import { expectRequests } from "@datafn/client/testing";

await expectRequests(async (fetch) => {
  const remote = new DefaultHttpTransport("https://example.test/datafn", { fetch });
  await remote.query({ resource: "tasks", version: 1 });
}, {
  name: "read tasks",
  max: { query: 1 },
  fetch: async () => Response.json({ ok: true, result: [] }),
});
```

For a browser test, give the helper the page before performing the action.

```typescript
import { expectRequests } from "@datafn/client/testing";

await expectRequests(async () => {
  await page.getByRole("button", { name: "Refresh tasks" }).click();
}, {
  page,
  name: "refresh tasks",
  max: { query: 2, session: 1 },
  sessionPath: "/api/session",
});
```

A numeric `max` limits the total. A map limits the types it lists. The types are
`query`, `search`, `mutation`, `transact`, `push`, `pull`, `clone`, `reconcile` and
`session`. Requests to the `seed`, `status` and public-link routes do not count
toward any `max`. Each HTTP request counts once, including a request that carries a
batch. The default DataFn path is `/datafn`. Set `datafnPath` to the path where the
app mounts DataFn and `sessionPath` to the pathname of its session check. A value
with an origin, a query or a fragment is refused, because no request could match it.
A slash at the end of an address makes no difference, as on the server.

The helper waits for the flow to finish and observed requests to end. It then
keeps counting until no request has started or ended for `quietMs` (default
1000), so a request caused by a slow answer or by the last step of the flow is
counted. A fetch request ends when its response body has arrived in full, has
failed or was cancelled. A page request ends on its `requestfinished` or
`requestfailed` event. The deadline for the whole measurement is `timeoutMs`
(default 25000).

Return a real `Response` from a fetch stub, as `Response.json()` does. Any other
answer, such as a plain object or the response of node-fetch or the undici package,
counts as ended when its headers arrive, and so does every answer in a test
environment without a global `ReadableStream`. A request that such an answer causes after
more than `quietMs` can be missed.

Use `eachStorageMode(({ storage, expectRequests }) => ...)` to run the same unit
test with no storage and with a fresh `MemoryStorageAdapter`. Pass `storage` to
the client and return the counts from the supplied `expectRequests`, which labels
each result with its storage mode. When a mode exceeds its budget, the test fails
after both modes have run, and the message shows the counts of both.

In Node, call `writeRequestCounts()` after the runs to save counts and limits to
`.superfunctions/request-counts.json`. The call adds its flows to the report that
is already there, so test workers and separate suites can share one path. Delete
the report before each test run, or it keeps the flows of earlier runs. Use static
labels for flow names. Request bodies, filters, and record IDs are omitted from
the report.

## Exports

```typescript
// Client factory and types
export { createDatafnClient, type DatafnClient, type DatafnClientConfig, type DatafnRemoteAdapter }

// Table API
export { type DatafnTable }

// Event system
export { EventBus, type EventHandler }
export { matchesFilter, type EventFilter }

// Storage
export { type DatafnStorageAdapter, type DatafnStorageFactory }
export { type DatafnHydrationState, type DatafnChangelogEntry }
export { MemoryStorageAdapter }
export { IndexedDbStorageAdapter, type DatafnStoragePresence }

// KV API
export type { DatafnKvApi }
export { kvId, KV_RESOURCE_NAME }

// CloneUp
export type { CloneUpOptions, CloneUpResult }

// Date Codec
export { serializeDateFields, parseDateFields, parseQueryResultDates }

// Auth (re-exported from @superfunctions/auth)
export type { AuthContext, AuthContextProvider }

// Errors
export { type DatafnClientError, createClientError }
export { unwrapRemoteSuccess }
```

## License

MIT
