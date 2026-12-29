---
package: "@superfunctions/queue"
description: Enqueue work and lease jobs with memory, SQL, or hosted adapters.
---

Use a queue adapter to accept work during a request and process it later, or to share a backlog across workers. Your application runs the worker loop and decides when to retry, acknowledge, or dead-letter a job.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/queue
```

The example uses Web Crypto (`globalThis.crypto.randomUUID()`). Run it on Node.js 20 or later, or enable Web Crypto on Node.js 18 with `--experimental-global-webcrypto`.

## Claim and acknowledge a job

```ts
import { MemoryQueueAdapter } from "@superfunctions/queue";

const queue = new MemoryQueueAdapter<{ task: string }>();
await queue.enqueue("tasks", { task: "refresh-catalog" });

const job = await queue.claim("tasks", { leaseMs: 30_000 });
if (job) {
  console.log(job.payload.task);
  await queue.ack(job.id, { attempt: job.attempt });
}
```

## Main exports

| Export or adapter | Use | Job lifecycle |
| --- | --- | --- |
| `MemoryQueueAdapter` | Tests and single-process workloads where restart loss is acceptable. | Lease, acknowledge, or retry. Dead-lettering discards the job. |
| `DatabaseQueueAdapter` | Durable work shared across processes on SQLite, Cloudflare D1, or Postgres. | Lease, acknowledge, retry, or retain a dead-letter row. |
| Hosted queue HTTP adapter | Import the [adapter class and configuration type](https://github.com/21nCo/superfunctions/blob/0260141d7988873f354b7249be776a95ad568543/packages/queue/src/index.ts#L34-L35) from `@superfunctions/queue`. Pass the service `baseUrl` and `apiKey` to the constructor. | `enqueue(queue, payload)` and destructive `dequeue(queue)`. This adapter has no claim leases. |

- `QueueAdapter<T>` is the lease contract implemented by the memory and database adapters. `QueueJob<T>` describes stored jobs and `ClaimedJob<T>` describes an active claim.
- `createSqliteQueueClient`, `createD1QueueClient`, and `createPostgresQueueClient` connect a driver directly. A custom driver can implement `QueueSqlClient`.
- `queueJobsMigrationSql` and `queueJobsMigrationStatements` produce initial schema SQL. `queueDeliveryIdMigrationSql` produces the delivery-ID upgrade SQL for a custom table name.
- `QueueError` exposes queue error codes, including invalid options and lost leases.

## Process leased jobs

| Operation | Effect |
| --- | --- |
| `enqueue` | Adds a job with optional `delayMs`. A matching `dedupeKey` reuses the existing job while it is pending or leased in the same queue. |
| `claim` | Leases the oldest available job and increments its `attempt`. Returns `null` when no job is available. |
| `extendLease` | Gives the current claimer more time to finish. |
| `ack` | Completes and removes the job. |
| `fail` | Uses `retryAt` to make the job available later, or `deadLetter: true` to stop delivery. |
| `peek`, `size` | Inspect pending and leased work. |

Pass the claimed `attempt` to `ack`, `fail`, and `extendLease` so a stale worker cannot change a newer lease. A crash between completing the work and acknowledging it can cause redelivery. Make handlers idempotent and use the stable `deliveryId` to recognize work already completed. An expired lease has the same delivery ID on the next claim and a new attempt number.

## Set up a durable queue

Give `DatabaseQueueAdapter` a `client` from one of the driver helpers or a `db` adapter exposing `rawSql`. Supported Drizzle and Kysely adapters can supply that executor. The SQL queue uses its own table and bypasses the database adapter's namespace mapping. Use a distinct `tableName` when applications sharing a database need separate queues. Use synchronized clocks across workers because lease times come from the adapter clock.

Run `migrate()` on the configured adapter at deploy time. The shipped SQL under `@superfunctions/queue/migrations/*` targets the default table, `queue_jobs`. To manage that table with a migration tool, apply the files for SQLite (also used by D1) or Postgres in order. For a custom table, use `migrate()` or generate the SQL with `queueJobsMigrationSql(dialect, tableName)`, using the adapter's `tableName`.

For a table created by the 0.2 adapter, add the delivery-ID column before starting a worker on the adapter that requires it. Use `migrate()` or apply the upgrade SQL once through your migration tool. For a custom table, generate the upgrade SQL with `queueDeliveryIdMigrationSql(dialect, tableName)`. The [queue README](https://github.com/21nCo/superfunctions/tree/dev/packages/queue#readme) has driver setup, custom table migrations, and upgrade details.

For background notifications, pair the queue with [Delivery](/docs/packages/runtime/delivery) or [Webhooks](/docs/packages/runtime/webhooks). Use [Config](/docs/packages/runtime/config) to validate lease durations and worker settings at startup.
