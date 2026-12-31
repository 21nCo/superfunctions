---
title: Schema and migrations
description: Apply SecFn's schema and PostgreSQL changes in order.
---

`getSecFnSchema()` supplies the portable `@superfunctions/db` schema. A fresh installation still needs the PostgreSQL-specific version 4 migration for the null-safe secret-set uniqueness constraint. Migrations are the operator's responsibility; server startup does not apply them.

The current source also has `secfn()` in `@secfn/server`. Versions up to 0.0.6
do not export it. To generate ORM schema files with the declaration, export it
from a file listed in the Superfunctions CLI configuration. The CLI can load
it without database credentials or a master key.

```ts
// secfn-app.ts
import { secfn } from "@secfn/server";

export const secrets = secfn();
```

Save the CLI configuration as `superfunctions.config.mjs` in the same directory.

```js
export default { libraries: ["./secfn-app.ts"] };
```

Install the CLI and TypeScript in your project and generate the schema.

```sh
npm install --save-dev superfunctions typescript@^5.5.0
npx superfunctions generate-schema --config superfunctions.config.mjs --library secfn
```

The declaration supplies `{ version, schemas }` and uses the CLI's default
table prefix.

The current server guide describes four schema stages. Version 2 adds nullable `tenant_id` to scan runs. Version 3 adds `migrations/0003_scan_run_tenant_index.sql`, which resolves `secfn_scan_runs` through the session `search_path`; set `search_path` to the target schema before running it. Version 4 adds optional immutable environment bindings with `migrations/0004_secret_set_environment.sql`, which requires PostgreSQL 15+ and `NULLS NOT DISTINCT` uniqueness. Apply them in order against the intended deployment schema. These SQL files are PostgreSQL-specific; other adapters apply the generated schema diff instead. For the version 4 script on a shared database, set `secfn.migration_schema`; otherwise that script refuses to guess when it cannot uniquely find the table.

Version 4 preflights duplicate secret-set identities and aborts with an actionable unique-violation error. It does not merge or delete data. Resolve duplicate names by ID in a reviewed transaction, preserve set IDs and members, roll back failed migration transactions, and retry only after the duplicates are gone. The [server package reference](/docs/reference/server) includes the diagnostic SQL and detailed rollout notes.

Check the generated schema diff, existing row ownership and adapter capabilities before deploying, and run the migration against a copy of your data first.
