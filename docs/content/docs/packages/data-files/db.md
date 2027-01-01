---
package: "@superfunctions/db"
description: Use one database adapter interface across supported databases and query builders.
---

Keep persistence logic portable when your library must support several database stacks. The adapter contract covers structured records, filters, counts, and writes, with capabilities that depend on the chosen adapter.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/db
```

For a database-backed adapter, install its ORM or query builder and any driver your database requires. The in-memory adapter can run without a database.

## Create and read a record

With Node.js 22.18 or later, save this as `example.mts`:

```ts
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const db = memoryAdapter();
await db.create({ model: "users", data: { email: "user@example.com" } });

const user = await db.findOne({
  model: "users",
  where: [{ field: "email", operator: "eq", value: "user@example.com" }],
});
console.log(user?.email);
```

Run `node example.mts`. It prints `user@example.com`.

Keep the memory adapter for tests or temporary process-local state. In a service, construct a durable adapter at startup and pass its `Adapter` instance into the code that works with records.

## Main exports

- `Adapter` describes the record operations available to callers.
- `AdapterCapabilities` describes support for operations such as transactions and joins. Check the chosen adapter before relying on an optional feature.
- `WhereClause` describes one filter. The pattern operators `like`, `ilike`, `not_like` and `not_ilike` need `capabilities.operations.likePatterns`, which the memory and Drizzle adapters report.
- `WhereGroup` combines filter clauses. On Cloudflare D1, Drizzle reports `capabilities.operations.whereGroups` for reads, counts, `updateMany`, and `deleteMany`. A grouped statement that exceeds a D1 limit raises `SchemaValidationError` before it is sent.
- `OrderBy` sorts `findMany` results by a field. Its optional `nulls` setting, `"first"` or `"last"`, places `NULL` values explicitly on adapters that report `capabilities.operations.orderNullPlacement`.
- `createAdapterFactory` helps adapter authors implement the shared contract.
- `wrapWithRowLevelNamespace` scopes operations by a namespace field in the same table.

For filters over text, Drizzle and Kysely treat `%`, `_` and backslashes as literal input to `contains`, `starts_with` and `ends_with`. Check the limits for your dialect and column type in the database README.

The [database README](https://github.com/21nCo/superfunctions/tree/dev/packages/db#readme) shows setup with Drizzle, Prisma, and Kysely. For file bytes, use an [object storage adapter](/docs/packages/data-files/storage) and keep the object key or file ID with your records.
