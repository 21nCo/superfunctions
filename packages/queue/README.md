# @superfunctions/queue

Lease-based job queues for Superfunctions libraries. `MemoryQueueAdapter` keeps jobs in process; `DatabaseQueueAdapter` stores them in a SQL table so they survive restarts on SQLite, Cloudflare D1 and Postgres. Callers drive `claim`; there is no worker loop or scheduler.

```ts
import type { QueueJob } from "@superfunctions/queue";

interface QueueAdapter<T> {
  enqueue(queue: string, payload: T, options?: { delayMs?: number; dedupeKey?: string }): Promise<{ id: string; deliveryId: string; deduplicated: boolean }>;
  claim(queue: string, options: { leaseMs: number }): Promise<{ id: string; deliveryId: string; payload: T; attempt: number } | null>;
  ack(id: string, fence?: { attempt?: number }): Promise<void>;
  fail(id: string, options: { retryAt: Date | number; reason?: string; attempt?: number } | { deadLetter: true; reason: string; attempt?: number }): Promise<void>;
  extendLease(id: string, leaseMs: number, fence?: { attempt?: number }): Promise<void>;
  peek(queue: string, limit: number): Promise<QueueJob<T>[]>;
  size(queue: string): Promise<number>;
}
```

## Semantics

- A job is held by at most one claimer at a time. `claim` leases the oldest available job (by `availableAt`, then `id`) for `leaseMs` and returns it with `attempt` incremented, starting at 1.
- If the lease expires before `ack` or `fail`, the job can be claimed again with the next `attempt`. Use `extendLease` for long work.
- Pass `{ attempt: job.attempt }` to `ack`, `fail` and `extendLease`. Without it, a claimer whose lease expired and was reclaimed could act on the new claimer's lease. All three reject with `FLOWFN_QUEUE_JOB_NOT_LEASED` when the job is not leased (or the fence does not match).
- `ack` removes the job. `fail` with `retryAt` makes it pending again at that time; `fail` with `deadLetter` keeps it in the `dead` state (database adapter only) and it is never claimed again.
- `dedupeKey`: while a job with the same key is pending or leased in the same queue, `enqueue` is a no-op that returns the existing `id` and `deliveryId` with `deduplicated: true`. Acked or dead-lettered jobs release the key.
- `deliveryId` is an opaque string fixed when the job is enqueued. Every claim of the job returns the same value, including after an expired lease, a retry or an interrupted `ack`, and no other job ever has it.
- `peek` and `size` cover pending and leased jobs.
- `delayMs` and `leaseMs` are integer milliseconds up to 100 years; invalid input rejects with a `QueueError` code such as `FLOWFN_QUEUE_LEASE_INVALID` before storage is touched.
- Delivery is at least once: a claimer can crash after its side effects and before `ack`. Make handlers idempotent, and record finished work by `deliveryId`, not `id`: ids restart with a new `MemoryQueueAdapter` or a recreated jobs table, so an `id` alone cannot tell a redelivery from a new job.

## Durable adapter

`DatabaseQueueAdapter` runs on a `@superfunctions/db` SQL adapter. `drizzleAdapter` and `kyselyAdapter` (0.3.1 or later) expose `rawSql`, a parameterized-statement executor on the adapter's own connection, because the CRUD API cannot express the single-statement claim. Pass the same adapter the rest of the app uses.

In a Node.js project with a `package.json`, run
`npm install @superfunctions/queue@0.3.1 @superfunctions/db@0.6.2 drizzle-orm@0.44.7`.
Install the driver for your database
with `npm install better-sqlite3@12` or `npm install pg`.

Save this worker example as `run-job.mts`. The handler prints the URL as its
work, then the worker acknowledges the job. If the handler throws, the worker
schedules another try, up to five attempts.

```ts
import type { QueueAdapter } from '@superfunctions/queue';

type FetchJob = { url: string };

function handle(payload: FetchJob): void {
  console.log(`Handled ${payload.url}`);
}

export async function runJob(queue: QueueAdapter<FetchJob>): Promise<void> {
  await queue.enqueue('fetch', { url: 'https://example.com' }, { dedupeKey: 'https://example.com' });

  const job = await queue.claim('fetch', { leaseMs: 30_000 });
  if (!job) return;

  try {
    handle(job.payload);
  } catch (error) {
    await queue.fail(job.id, job.attempt >= 5
      ? { deadLetter: true, reason: String(error), attempt: job.attempt }
      : { retryAt: Date.now() + 2 ** job.attempt * 1_000, reason: String(error), attempt: job.attempt });
    return;
  }
  await queue.ack(job.id, { attempt: job.attempt });
}
```

For SQLite, save the following as `queue-sqlite.mts` next to `run-job.mts` and
run it with `node queue-sqlite.mts` on Node.js 22.18+.

```ts
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { DatabaseQueueAdapter } from '@superfunctions/queue';
import { runJob } from './run-job.mts';

const sqlite = new Database('app.db');
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('busy_timeout = 5000');
const db = drizzleAdapter({ db: drizzle(sqlite), dialect: 'sqlite' });

try {
  const queue = new DatabaseQueueAdapter<{ url: string }>({ db });
  await queue.migrate();
  await runJob(queue);
} finally {
  sqlite.close();
}
```

For PostgreSQL, set `DATABASE_URL` to your database's connection URL, save this
as `queue-postgres.mts` next to `run-job.mts`, and run `node queue-postgres.mts`.
The example calls `migrate()` at startup so it works on a fresh database.
Calling it again later is safe. In a deployment, run it once at deploy time
before starting the workers.

```ts
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { DatabaseQueueAdapter } from '@superfunctions/queue';
import { runJob } from './run-job.mts';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzleAdapter({ db: drizzle(pool), dialect: 'postgres' });

try {
  const queue = new DatabaseQueueAdapter<{ url: string }>({ db });
  await queue.migrate();
  await runJob(queue);
} finally {
  await pool.end();
}
```

The other connection options work with the same worker:

- D1: `drizzleAdapter({ db: drizzle(env.DB), dialect: 'sqlite' })` with `drizzle-orm/d1`.
- Postgres through Kysely: `kyselyAdapter({ db: new Kysely({ dialect: new PostgresDialect({ pool }) }), dialect: 'postgres', schema: {} })`.
- SQLite through Kysely: `kyselyAdapter({ db: new Kysely({ dialect: new SqliteDialect({ database }) }), dialect: 'sqlite', schema: {} })`.

An adapter without `rawSql` (memory, Prisma, DynamoDB, Cloudflare KV) is rejected with `FLOWFN_QUEUE_RAW_SQL_UNAVAILABLE`, and a MySQL one with `FLOWFN_QUEUE_DIALECT_INVALID`. `rawSql` bypasses the db adapter's schema mapping and row-level namespaces, so the queue table is shared by every namespace; use `tableName` to separate queues per app.

Without `@superfunctions/db`, pass a driver client instead of `db`:

- `createSqliteQueueClient(db)` for a better-sqlite3 database (SQLite >= 3.35 for `RETURNING`). Use WAL and a `busy_timeout` when several processes share the file.
- `createD1QueueClient(env.DB)` for a Cloudflare D1 binding.
- `createPostgresQueueClient(pool)` for a node-postgres `Pool` or `Client`, or anything with `query(text, values) => { rows }`, such as PGlite.

Any other driver can implement `QueueSqlClient`, which has the shape of `rawSql`: `dialect`, `query(sql, params)` returning rows and `execute(sql, params)`, where each `?` is a positional parameter.

`claim` is one statement, `UPDATE … WHERE id = (SELECT … ORDER BY available_at, id LIMIT 1) RETURNING …`. On Postgres the subquery uses `FOR UPDATE SKIP LOCKED`, so concurrent claimers take different rows without waiting; SQLite and D1 run the statement under their single writer lock.

Lease times come from the adapter's `now` option (default `Date.now`), not the database clock. Processes sharing a table need synchronized clocks, with leases much longer than any skew.

### Migrations

The `queue_jobs` table (`id`, `queue`, `payload` JSON, `state`, `attempt`, `available_at`, `lease_until`, `dedupe_key`, `last_error`, `created_at`, `updated_at`, `delivery_id`; times in epoch milliseconds) is created by:

- `await queue.migrate()`, which creates what is missing, upgrades a table created by 0.2, and is safe to run again. Run it once at deploy time. Avoid running it concurrently from multiple processes.
- The shipped files `0001_queue_jobs.sql` and `0002_queue_delivery_id.sql`, applied in order, from `@superfunctions/queue/migrations/sqlite/` (SQLite and D1, for example with `wrangler d1 migrations`) or `@superfunctions/queue/migrations/postgres/`.
- `queueJobsMigrationSql(dialect, tableName)` for a custom table name, which must match the adapter's `tableName` option.

If the jobs table is missing, the adapter returns a `QueueError` with code
`FLOWFN_QUEUE_TABLE_MISSING`. Run `queue.migrate()`, or apply the shipped SQL for
the default table or the SQL from `queueJobsMigrationSql(dialect, tableName)`
for a custom table.

#### Upgrading a 0.2 table

Add the `delivery_id` column before you deploy the 0.3 adapters; without it their statements fail. Use one of:

- `await queue.migrate()`.
- The shipped `0002_queue_delivery_id.sql` for your dialect. The SQLite file is a plain `ALTER TABLE … ADD COLUMN`, which fails if the column already exists, so apply it once through your migration tool and do not combine it with `migrate()`.
- `queueDeliveryIdMigrationSql(dialect, tableName)`, the same upgrade for a custom table name.

0.2 adapters keep working on the upgraded table, so running producers and workers do not need to stop. Jobs they enqueued get a delivery ID the first time a 0.3 adapter claims, peeks or deduplicates against them, and keep it. Claims made before that are not identified retroactively. While such jobs remain, `peek` needs write access to the table, so do not run it on a read-only connection or replica until they are gone.

0.3 needs the Web Crypto global `globalThis.crypto`, which Node 20 or later and Workers have. Browsers offer its `randomUUID()` only in a secure context (HTTPS or `localhost`). Node 18 has it only with `--experimental-global-webcrypto`.

Dead-lettered rows stay in the table with `state = 'dead'` and `last_error`; delete them when they are no longer needed.

## Memory adapter

`new MemoryQueueAdapter({ maxSize?, now? })` has the same semantics in one process. Jobs are lost on restart, payloads are kept by reference, and dead-lettered jobs are discarded. `maxSize` caps pending and leased jobs per queue (`FLOWFN_QUEUE_FULL`).

## FlowFn client

`FlowFnQueueAdapter` calls a hosted FlowFn queue over HTTP with `enqueue(queue, payload)` and a destructive `dequeue(queue)`. The FlowFn API has no leases, so it does not implement `QueueAdapter`.

## Tests

`npm test` runs the shared contract against memory, a better-sqlite3 file, D1 under workerd (Miniflare) and Postgres via PGlite, each through a driver client and through `@superfunctions/db` (`drizzleAdapter`, plus `kyselyAdapter` on SQLite), and 8 claimer threads against 500 jobs on SQLite through both paths. Set `SUPERFUNCTIONS_QUEUE_POSTGRES_URL` to also run the contract (client, Drizzle and Kysely), an 8-connection concurrency test on each path and concurrent dedupe against a Postgres server; each test uses its own table and drops it.
