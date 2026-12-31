# Changelog

## 0.3.1

- A missing jobs table raises `FLOWFN_QUEUE_TABLE_MISSING` and tells callers how to apply the migration.
- The optional `@superfunctions/db` peer also accepts `^0.4.0`, `^0.5.0` and `^0.6.0`. `^0.3.1` works as before.

## 0.3.0

Breaking: every job carries a `deliveryId`, and the jobs table gains a `delivery_id` column.

- `ClaimedJob`, `QueueJob` and `EnqueueResult` have a required `deliveryId: string`. It is a random UUID fixed at enqueue, returned unchanged by every claim of the job and never shared by two jobs, even across `MemoryQueueAdapter` instances, restarts or a recreated jobs table. A `dedupeKey` no-op returns the existing job's `deliveryId`. `id` keeps its meaning.
- `DatabaseQueueAdapter` stores it in a new nullable `delivery_id TEXT` column. `migrate()` creates the column and upgrades a 0.2 table; it is safe to run again on SQLite, D1 and Postgres. `migrations/sqlite/0002_queue_delivery_id.sql` and `migrations/postgres/0002_queue_delivery_id.sql` hold the same upgrade, and `queueDeliveryIdMigrationSql(dialect, tableName)` returns it for a custom table name.
- Jobs enqueued by 0.2 get a `deliveryId` the first time a 0.3 adapter claims, peeks or deduplicates against them, and keep it.

### Migrating from 0.2

1. Run `migrate()`, or apply `0002_queue_delivery_id.sql`, before deploying the 0.3 adapters. 0.2 adapters keep working on the upgraded table.
2. Run on Node 20 or later, or start Node 18 with `--experimental-global-webcrypto`: delivery IDs come from `globalThis.crypto.randomUUID()`. In a browser, that needs a secure context (HTTPS or `localhost`).
3. Do not `peek` over a read-only connection while jobs enqueued by 0.2 remain, because it stores their `deliveryId`.
4. If you implement `QueueAdapter` yourself, return a `deliveryId` from `enqueue`, `claim` and `peek`.

## 0.2.0

Breaking: `QueueAdapter` is now a lease-based, fully async interface, and a durable SQL adapter is added.

- `QueueAdapter<T>` methods are `enqueue(queue, payload, { delayMs?, dedupeKey? })`, `claim(queue, { leaseMs })`, `ack(id)`, `fail(id, { retryAt } | { deadLetter: true, reason })`, `extendLease(id, leaseMs)`, `peek(queue, limit)` and `size(queue)`. All return Promises.
- `ack`, `fail` and `extendLease` accept an optional `{ attempt }` fence (the `attempt` returned by `claim`), so a claimer whose lease expired and was reclaimed cannot act on the new lease.
- New `DatabaseQueueAdapter` stores jobs in a `queue_jobs` table on SQLite (SQLite >= 3.35), Cloudflare D1 and Postgres. Construct it with `{ db }`, a `@superfunctions/db` 0.3.1 `drizzleAdapter` or `kyselyAdapter`, whose new `rawSql` executor runs the statements; or with `{ client }` from `createSqliteQueueClient`, `createD1QueueClient` or `createPostgresQueueClient`. `@superfunctions/db` is an optional peer dependency; the `db` option is typed structurally (`QueueRawSqlSource`), so the published declarations do not import it. `claim` is one atomic `UPDATE … WHERE id = (SELECT … LIMIT 1) RETURNING` statement (`FOR UPDATE SKIP LOCKED` on Postgres). Migrations ship in `migrations/sqlite` and `migrations/postgres`, and `adapter.migrate()` applies the same DDL.
- `MemoryQueueAdapter` implements the new interface. `maxSize` now counts pending and leased jobs.
- Errors are `QueueError` instances whose `message` and `code` are the error code, for example `FLOWFN_QUEUE_JOB_NOT_LEASED`.
- `FlowFnQueueAdapter` no longer implements `QueueAdapter`, because the FlowFn HTTP API has no leases. It keeps `enqueue(queue, payload)` and `dequeue(queue)`; `dequeueMatching`, `peek` and `size`, which always threw, are removed.

### Migrating from 0.1

| 0.1 | 0.2 |
| --- | --- |
| `await queue.enqueue(name, payload)` | Unchanged; now resolves `{ id, deduplicated }` |
| `const payload = await queue.dequeue(name)` | `const job = await queue.claim(name, { leaseMs })`, use `job.payload`, then `await queue.ack(job.id, { attempt: job.attempt })` |
| Retrying by enqueueing again | `await queue.fail(job.id, { retryAt, attempt: job.attempt })` |
| Dropping a poison message | `await queue.fail(job.id, { deadLetter: true, reason, attempt: job.attempt })` |
| `queue.dequeueMatching(name, matcher)` | Removed; use separate queue names or filter after `claim` and `fail` with an immediate `retryAt` |
| `queue.peek(name)` returning payloads | `await queue.peek(name, limit)` returning `QueueJob` records; use `.map((job) => job.payload)` |
| `queue.size(name)` | `await queue.size(name)` |

A job that is claimed but never acked or failed becomes claimable again when its lease expires, with `attempt` incremented. Callers that do not want redelivery should dead-letter when `attempt` exceeds their limit.

## 0.1.0

- Initial `MemoryQueueAdapter` and `FlowFnQueueAdapter`.
