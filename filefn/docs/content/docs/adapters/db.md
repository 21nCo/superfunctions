---
title: DB adapters
description: Configure the shared database adapter and provision FileFn tables.
---

# DB adapters

FileFn accepts `Adapter` from `@superfunctions/db`. Use `memoryAdapter` for disposable local state or `drizzleAdapter` for PostgreSQL, MySQL, or SQLite.

```ts
import { filefn } from "@filefn/server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const fileApp = filefn();
const database = memoryAdapter({ adapterSchema: fileApp.getSchema() });
```

The published entrypoints are `@superfunctions/db/adapters/memory` and `@superfunctions/db/adapters/drizzle`. Install `@superfunctions/db` itself; there are no separate per-database packages.

## Schema and migrations

```ts
// filefn-app.ts
import { filefn } from "@filefn/server";
export const fileApp = filefn({ namespace: "filefn" });
```

`fileApp.getSchema()` returns the schema version and seven table descriptors. For `generate-schema`, point the
CLI at that module without importing your server setup. For example, in `superfunctions.schema.config.mjs`:

```js
export default { libraries: ["./filefn-app.ts"] };
```

```bash
npx superfunctions generate-schema --config superfunctions.schema.config.mjs --library filefn --adapter drizzle --dialect postgres
```

The generated Drizzle module exports each table individually. Import the module as a namespace to pass all seven tables to Drizzle:

```ts
import * as schema from "./superfunctions/filefn-schema.js";

const db = drizzle(client, { schema });
```

Pass that instance to `drizzleAdapter`. The registry is required at runtime even after SQL migrations have created the tables.

Schema generation writes table definitions. Review them in your host's migration tooling and apply the migration before serving FileFn requests. The Drizzle adapter reports `schema.migrations: false`; it does not implement automatic DDL. Use the same declaration for generation and startup so the namespace agrees.

If you use only the declaration, give the generated table definitions to your host migration tool to generate the
SQL. For PostgreSQL, keep a host-owned copy of the generated Drizzle schema as the migration input. Add
`unique("filefn_parts_unique").on(table.uploadSessionId, table.partNumber)` to the `uploadParts` table's extra
configuration, with `unique` imported from `drizzle-orm/pg-core`. Use your namespace in the constraint name.
The generated module omits this table constraint. Check that the migration enforces uniqueness on the pair
before applying it, so concurrent retries cannot create duplicate rows for one upload part.

To keep using the Superfunctions migration command, put the target database adapter and a `libraries` entry
for your legacy `createFileFn({ namespace: "filefn", database, storage })` module in a separate config. Use the same
namespace as the declaration. The migration command reads the legacy call from source, so that module can stay
out of your runtime imports.

```bash
npx superfunctions generate-migration filefn --config superfunctions.migration.config.mjs
```

The generated SQL also omits the composite unique constraint on `(uploadSessionId, partNumber)`. Before applying
the migration, add a unique index on both columns if the database does not already enforce the pair. This prevents
concurrent retries from recording the same upload part twice. For SQLite with the `filefn` namespace, add this
after the table is created:

```sql
CREATE UNIQUE INDEX "filefn_parts_unique"
  ON "filefn_upload_parts" ("uploadSessionId", "partNumber");
```

Use the actual table and column names and your database's SQL syntax. If duplicate pairs already exist, resolve
them before applying the index.

To opt into [related paging](../core-concepts/visibility#listing), put `relatedPaging: true` in `filefn()` and
supply `adapterSchema: fileApp.getSchema()` to a supported adapter (memory or Drizzle on PostgreSQL). Use
`fileApp.createServer({ database, storage })` to start FileFn with the same schema. For PostgreSQL, keep the
`filePermissions.fileId` relation to `files.fileId` in `fileApp.getSchema()` for related reads. Before generating
migrations from the host-owned Drizzle schema, remove `.references(() => files.fileId)` from
`filePermissions.fileId` and keep the column required. A physical foreign key on that column can prevent a
concurrent file deletion from finishing after its stored data has been removed. Keep both generated grant
indexes and provision the ordered file-list index as described in the listing guide before using related paging.

FileFn wraps the supplied adapter with its schema internally. For a custom adapter, implement the exported `Adapter` type rather than a positional CRUD interface: methods receive objects such as `findOne({ model, where })` and `create({ model, data })`. Respect the adapter's transaction and constraint capabilities; pretending to support transactions can break consistency guarantees.

See [Drizzle](./db-drizzle), [PostgreSQL](./db-postgres), [SQLite](./db-sqlite), and the [schema reference](../reference/schema).
