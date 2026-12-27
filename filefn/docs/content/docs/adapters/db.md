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

`fileApp.getSchema()` returns the schema version and seven table descriptors. Point the CLI at that module
without importing your server setup. For example, in `superfunctions.config.mjs`:

```js
export default { libraries: ["./filefn-app.ts"] };
```

```bash
npx superfunctions generate-schema --config superfunctions.config.mjs --library filefn --adapter drizzle --dialect postgres
```

For Drizzle, generate the dialect-specific table definitions with your host schema tooling (the repository’s `@superfunctions/cli` provides `generate-schema`) and import the generated `schema` registry. Construct `drizzle(client, { schema })`, then pass that instance to `drizzleAdapter`. The registry is required at runtime even after SQL migrations have created the tables.

Schema generation writes table definitions. Review them in your host's migration tooling and apply the migration before serving FileFn requests. The Drizzle adapter reports `schema.migrations: false`; it does not implement automatic DDL. Use the same declaration for generation and startup so the namespace agrees.

To opt into [related paging](../core-concepts/visibility#listing), put `relatedPaging: true` in `filefn()` and
supply `adapterSchema: fileApp.getSchema()` to a supported adapter (memory or Drizzle on PostgreSQL). Use
`fileApp.createServer({ database, storage })` to start FileFn with the same schema. For PostgreSQL, provision the
ordered file-list index as described in the listing guide before using related paging.

FileFn wraps the supplied adapter with its schema internally. For a custom adapter, implement the exported `Adapter` type rather than a positional CRUD interface: methods receive objects such as `findOne({ model, where })` and `create({ model, data })`. Respect the adapter's transaction and constraint capabilities; pretending to support transactions can break consistency guarantees.

See [Drizzle](./db-drizzle), [PostgreSQL](./db-postgres), [SQLite](./db-sqlite), and the [schema reference](../reference/schema).
