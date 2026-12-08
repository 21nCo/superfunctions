---
title: "Quick start"
description: "Ingest and query events with in-memory storage, then switch to durable SQLite storage."
---

```ts
import { createMemoryStorage, createWatch } from "@watchfn/core";

const watch = createWatch({ storage: createMemoryStorage() });
await watch.start();

const receipt = await watch.ingest({
  type: "sdk.failure",
  attributes: { operation: "tasks.get", release: "1.2.0", status: 503 },
  data: { message: "upstream unavailable" },
});
if (!receipt.ok) console.error(receipt.error.code, receipt.error.issues);

const { events, truncated } = await watch.query({
  from: "2026-10-01T00:00:00Z",
  attributes: { operation: "tasks.get", release: "1.2.0" },
});

await watch.stop();
```

## Durable SQLite storage

`@watchfn/core/sqlite` is on the `dev` branch and not yet in an npm release; see
the install steps on the [docs home](/docs).

`createSqliteStorage` writes through the `rawSql` executor of a `@superfunctions/db` SQL adapter on SQLite. It is tested with the Drizzle adapter on better-sqlite3. Other SQLite drivers (libSQL, or Kysely as the adapter) are untested. Cloudflare D1 is not supported, because D1 rejects `BEGIN`. The SQLite build must include JSON support.

```sh
npm install /path/to/superfunctions/superfunctions-db-*.tgz drizzle-orm better-sqlite3
```

```ts
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { createWatch } from "@watchfn/core";
import { createSqliteStorage } from "@watchfn/core/sqlite";

const sqlite = new Database("telemetry.db");
const watch = createWatch({
  storage: createSqliteStorage({ adapter: drizzleAdapter({ db: drizzle(sqlite), dialect: "sqlite" }) }),
});
await watch.start(); // creates the watchfn_events table and its indexes if they are missing
```

By default, `open()` runs `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` for the `watchfn_events` table. To manage the schema yourself, pass `ensureSchema: false` and apply the statements exported as `SQLITE_SCHEMA`.

Each write, whether one event or a batch, runs in a transaction the storage begins (`BEGIN IMMEDIATE`) and commits itself. The receipt arrives only after `COMMIT` succeeds. If the insert or the commit fails, the storage rolls back its own transaction and the receipt is `storage_failed`. How durable the commit is depends on the connection's `journal_mode` and `synchronous` settings. With the better-sqlite3 defaults, a commit is synced to disk.

The storage borrows your connection, so it guards your work:

- If the connection is already inside a transaction you started, the write fails with `storage_failed`. The storage never writes into your transaction, because you could still roll it back after the receipt. It also never commits or rolls back your transaction.
- Writes, queries and schema setup from every storage on the same adapter run one at a time, so concurrent ingests never interleave their transactions.
- A statement you run on the same connection while a storage write is open joins the storage's transaction: it commits or rolls back with that write. For example, if the write then fails, your insert is rolled back too, and a `sqlite.transaction()` you start in that window nests as a savepoint inside it. Use a dedicated connection for the storage, or do not run your own statements on its connection while ingestion is in flight.
