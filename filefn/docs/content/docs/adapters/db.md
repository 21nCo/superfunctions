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

`fileApp.getSchema()` returns the schema version and seven table descriptors. Install the CLI and TypeScript
in your project with `npm install --save-dev superfunctions typescript@^5.5.0`. For `generate-schema`, point the
CLI at the declaration module without importing your server setup. For example, in `superfunctions.schema.config.mjs`:

```js
export default { libraries: ["./filefn-app.ts"] };
```

```bash
npx superfunctions generate-schema --config superfunctions.schema.config.mjs --library filefn --adapter drizzle --dialect postgres
```

For a local database, follow the [SQLite setup](https://filefn.com/docs/adapters/db-sqlite)
to generate the SQLite definitions and initial SQL.

The generated Drizzle module exports each table individually. Import the module as a namespace to pass all seven tables to Drizzle:

```ts
import * as schema from "./superfunctions/filefn-schema.js";

const db = drizzle(client, { schema });
```

Pass that instance to `drizzleAdapter`. The registry is required at runtime even after SQL migrations have created the tables.

Schema generation only writes table definitions. Review the schema descriptors with your host's migration
tooling and use that tooling to provision the database before serving FileFn requests. The Drizzle adapter
reports `schema.migrations: false`. Use the same declaration for generation and startup so the namespace agrees.
For FileFn, the Superfunctions `generate-migration` command only reads modules that call `createFileFn()`.

When preparing a migration, add a unique constraint on the upload parts pair `(uploadSessionId, partNumber)`
if it is missing. On MySQL, use bounded types for indexed text columns within the database's key length
limits. The generated module uses the column names declared by FileFn. If your existing database uses different
names, keep your Drizzle column mappings and extend them with the new columns. Use the upgrade statements for
your dialect in the [schema reference](https://filefn.com/docs/reference/schema), adapting them to your database's names.

To opt into [related paging](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/core-concepts/visibility.md#listing), put `relatedPaging: true` in `filefn()` and
supply `adapterSchema: fileApp.getSchema()` to a supported adapter (memory or Drizzle on PostgreSQL). Use
`fileApp.createServer({ database, storage })` to start FileFn with the same schema. Keep the
`filePermissions.fileId` relation to `files.fileId` in the declaration for related reads. On PostgreSQL, use your
host's migration tooling to add both grant indexes and the ordered file-list index in the
[schema reference's List indexes section](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/reference/schema.md#list-indexes). Leave the physical
foreign key off `filePermissions.fileId` so concurrent file deletion can finish after removing stored data.
With related paging enabled, the generated Drizzle module `filefn-schema.ts` adds
`.references(() => files.fileId)` to `filePermissions.fileId`. Remove that call from the generated table
definition before generating the migration.

FileFn wraps the supplied adapter with its schema internally. For a custom adapter, implement the exported `Adapter` type rather than a positional CRUD interface: methods receive objects such as `findOne({ model, where })` and `create({ model, data })`. Respect the adapter's transaction and constraint capabilities; pretending to support transactions can break consistency guarantees.

See [Drizzle](https://filefn.com/docs/adapters/db-drizzle), [PostgreSQL](https://filefn.com/docs/adapters/db-postgres), [SQLite](https://filefn.com/docs/adapters/db-sqlite), and the [schema reference](https://filefn.com/docs/reference/schema).
