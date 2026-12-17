---
title: Drizzle adapter
description: Use Drizzle ORM with Postgres, MySQL, SQLite, or Cloudflare D1.
---

# Drizzle adapter

`drizzleAdapter` is the recommended adapter for production. It supports any database Drizzle supports: Postgres, MySQL, SQLite, and Cloudflare D1.

```bash
npm install drizzle-orm @superfunctions/db
npm install --save-dev @superfunctions/cli drizzle-kit
```

Point the Superfunctions CLI at the module that exports your `authApp`:

```js
// superfunctions.config.mjs
export default {
  adapter: {
    type: 'drizzle',
    drizzle: { dialect: 'postgres' },
  },
  libraries: ['./src/auth.ts'],
};
```

Then generate the schema. `--force` makes subsequent runs replace the stale
generated file after you add or remove a plugin:

```bash
npx @superfunctions/cli generate-schema --config ./superfunctions.config.mjs --adapter drizzle --dialect postgres --output ./db/generated --force
```

The generated file is `authfn-schema.ts` for an authfn declaration. Import it
and pass it to every `drizzle()` constructor below; `drizzleAdapter` resolves
tables from Drizzle's schema registry and cannot operate without it. Set
`--dialect` to the database you use: `postgres`, `mysql`, or `sqlite`. Cloudflare
D1 uses the `sqlite` dialect.

## Postgres

```ts
import { authfn, authFnPlugins } from 'authfn';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './db/generated/authfn-schema.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool, { schema });

const authApp = authfn({ plugins: authFnPlugins(/* your plugins */) });
const auth = authApp.createServer({ database: drizzleAdapter({ db, dialect: 'postgres' }) });
```

## SQLite (better-sqlite3)

```ts
import { authfn, authFnPlugins } from 'authfn';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import * as schema from './db/generated/authfn-schema.js';

const db = drizzle(new Database('authfn.db'), { schema });

const authApp = authfn({ plugins: authFnPlugins(/* your plugins */) });
const auth = authApp.createServer({ database: drizzleAdapter({ db, dialect: 'sqlite' }) });
```

## MySQL

```ts
import { authfn, authFnPlugins } from 'authfn';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import * as schema from './db/generated/authfn-schema.js';

const pool = await mysql.createPool({ uri: process.env.DATABASE_URL });
const db = drizzle(pool, { schema });

const authApp = authfn({ plugins: authFnPlugins(/* your plugins */) });
const auth = authApp.createServer({ database: drizzleAdapter({ db, dialect: 'mysql' }) });
```

## Cloudflare D1

```ts
import { authfn, authFnPlugins } from 'authfn';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from './db/generated/authfn-schema.js';

export default {
  fetch(request: Request, env: { DB: D1Database }) {
    const db = drizzle(env.DB, { schema });
    const authApp = authfn({ plugins: authFnPlugins(/* your plugins */) });
    const auth = authApp.createServer({ database: drizzleAdapter({ db, dialect: 'sqlite' }) });
    return auth.router.handle(request);
  },
};
```

For workers, hoist the `auth` instance outside the handler if you want it to persist across invocations within the same isolate (the kernel itself is stateless; only the adapter holds connections).

## Applying migrations

After generating the Drizzle TypeScript schema from your enabled plugin set,
configure Drizzle Kit to read the same file. This complete example is for
PostgreSQL:

```ts
// drizzle.config.ts
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './db/generated/authfn-schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL! },
});
```

Keep Drizzle Kit's dialect aligned with the schema command and runtime adapter:

| Target | CLI `--dialect` | Drizzle Kit `dialect` | Credentials / apply step |
| --- | --- | --- | --- |
| PostgreSQL | `postgres` | `postgresql` | `dbCredentials: { url: DATABASE_URL }`; `drizzle-kit migrate` |
| MySQL | `mysql` | `mysql` | `dbCredentials: { url: DATABASE_URL }`; `drizzle-kit migrate` |
| local SQLite | `sqlite` | `sqlite` | `dbCredentials: { url: './authfn.db' }`; `drizzle-kit migrate` |
| Cloudflare D1 | `sqlite` | `sqlite` | Generate SQL with Drizzle Kit, then apply it with Wrangler's D1 migration command. |

For MySQL, every string field used as a primary key, unique key, foreign key,
or index member must declare `maxLength`. Generation fails instead of silently
narrowing an unbounded string contract.
AuthFn applies the same 255-character ceiling at runtime to caller- or
provider-controlled keys, including custom user IDs, normalized email keys,
provider account IDs, and region IDs.

The generated schema reserves up to 767 characters for user primary and
foreign keys. This is a compatibility allowance for persisted AuthFn v1 users;
new user IDs remain limited to 255 characters. The 767-character bound keeps a
user reference plus a timestamp within MySQL's 3072-byte `utf8mb4` composite
index limit.

### Upgrading an existing AuthFn v1 MySQL schema

Do not use `drizzle-kit generate` to diff an existing AuthFn v1 MySQL schema
against the v2 generated schema. V1 used unbounded `TEXT` for key columns, and
that direct diff can emit unsafe narrowing operations. Route this upgrade
through the Superfunctions compatibility planner instead. Give the CLI access
to the existing database and use the same directory as your reviewed SQL
migrations:

```js
// superfunctions.config.mjs
import { schemaVersionsTable } from './src/db/schema.js';

export default {
  adapter: {
    type: 'drizzle',
    drizzle: {
      dialect: 'mysql',
      connectionString: process.env.DATABASE_URL,
      schemaVersionsTable,
    },
  },
  libraries: ['./src/auth.ts'],
  migrationsDir: './migrations',
};
```

```bash
npx @superfunctions/cli generate-migration authfn --config ./superfunctions.config.mjs
```

Review and apply the generated SQL file (named
`<timestamp>_authfn_v<version>.sql`) with your normal SQL deployment tool. It
preserves compatible v1 `TEXT` columns and advances AuthFn's recorded schema
version. Do not run a second Drizzle Kit schema diff for this v1-to-v2 MySQL
step.

### AuthFn v4 token-table upgrades on MySQL

`superfunctions generate-migration` refuses to advance a MySQL AuthFn namespace
from a recorded version below v4 to v4 or later. For Drizzle, pass your MySQL
Drizzle definition of `_superfunctions_schema_versions` as
`adapter.drizzle.schemaVersionsTable`, as shown above. The CLI reads version 0
if your Drizzle config omits the table definition or the table has no row for
the namespace. The command stops before previewing or writing any migrations,
including with `--dry-run` or when other libraries are selected in the same
invocation. The guard allows AuthFn targets through v3, namespaces with a
recorded version of v4 or later, and invocations that select only other
libraries. Upgrading a MySQL namespace to v4 is not supported yet.

### AuthFn v4 token-table upgrades on PostgreSQL

Set the CLI connection's `search_path` to resolve AuthFn tables in one application schema.
If a mixed upgrade could target multiple schemas, restrict `search_path` to the schema containing
the application tables. If no planned table exists there yet, supply a qualified model mapping to
establish the application schema.
Generate other schemas separately. The CLI qualifies table, index and tracker changes. For Prisma,
use a model schema or a resolvable datasource schema. The CLI refuses a retry when it cannot
verify the tracker relation or the namespace row read by the adapter. Restore the original tracker
if it was renamed or dropped, and restore any missing recorded rows.

The CLI also refuses a retry when the pending AuthFn migration would only update its tracker version.
For a fresh upgrade, this refusal applies if AuthFn or any other library in the same batch would only
update its tracker version. In either version-only case, the CLI refuses even with an intact tracker.
Keep the current schema and tracker versions until a later release can verify the tracker.

The tracker version column must store the current and target versions exactly as nonnegative safe
integers. For mixed upgrades, use a namespace column whose equality distinguishes the selected namespaces.
Mixed AuthFn upgrades record the identities of the application schema and the tracker until
all files apply. If either is renamed or replaced during the upgrade, restore it under its
original name before resuming. The migration
role needs permission to create tables in the tracker schema. For a Kysely mixed upgrade,
keep the history receipt table beside the tracker. It stores the last operation per namespace and batch.
The CLI and migration runner refuse receipt tables with inheritance children, a partition bound,
or nondeterministic column collations. Correct the named relationship or column before retrying.
If SQL committed before Kysely recorded or removed the history entry, rerun the same migration
in the same direction with its original files. Kysely retries the history write using the receipt.
Resume with the same configuration and libraries or apply the remaining original files. Correct
any token mapping or `search_path` disagreement before generating again.

The CLI requires a UTF-8 database and a nullable `placement_retired_index_id` that accepts at least
255 characters and defaults to NULL. It creates the marker as `pg_catalog.text` and preserves
unrelated validated checks. Declare the AuthFn config inline or with unshadowed local constants
used only in the config. Use a nonempty namespace if specified and omit custom `__proto__` entries.
Use a nonempty, NUL-free ID that fits the marker. Keep the current schema if the CLI names an
unresolved plugin, including one declared with `authFnPlugins(...)`, until a later release can resolve it.

Correct named restrictions, dependencies, expression indexes, unvalidated checks, write rules,
triggers, row security or policies. Resolve duplicate physical models, column additions, marker
indexes and catalog name collisions. Rename identifiers containing CR, LF, U+2028 or U+2029.
Before replacing attached partition indexes, replica identity indexes, unique indexes with
`NULLS NOT DISTINCT`, or indexes supporting constraints such as incoming foreign keys, coordinate
changes with the owning application. Apply in a transaction without concurrent schema changes.

### AuthFn v4 token-table upgrades on SQLite

Run `superfunctions generate-migration` against the v3 database, with the same
adapter mappings and persistent attachments the migration will run with, on
Node.js 22.13 or later (the CLI proves the plan with `node:sqlite`). For
Drizzle, pass the token table in `adapter.drizzle.schema` and the tracker as
`adapter.drizzle.schemaVersionsTable`, with explicit column names. For Prisma,
map the token delegate in `adapter.prisma.modelMap` and expose the marker field
in the generated client. An existing marker must be nullable, writable, have
TEXT affinity and default to NULL. The tracker must store the version as an
INTEGER.

The CLI stops before previewing or writing any file, naming the object, when it
finds a TEMP shadow, a trigger on an affected table, an incompatible or
dependent marker, an unresolved plugin, an occupied index name, an index
replacement that would leave an incoming foreign key without a parent key, or
another library in the same run that changes the token table or the tracker
or writes the same tracker row. Correct the reported schema or mapping, or
generate the other library separately, and regenerate from v3.

The generated migration checks the catalog and the tracker row, runs the
planned DDL, checks the catalog again and advances the tracker only when every
check holds, all in one transaction. It rolls back with the tracker still at
v3 if the schema changed after generation: an object that shadows the token
table or tracker, a reordered or detached attachment, or SQL that drops,
renames or recreates the marker. Apply the file with the runner for your
adapter (Drizzle's `migrate()` with the file and its `meta/_journal.json`
entry, or `prisma migrate deploy`) and stop on the first error. A runner that
continues after an error rolls the whole file back and cannot record v4. After
a rollback, correct the schema and regenerate. Updating the tracker timestamp
keeps its storage type. Kysely configurations are not supported for this
upgrade yet: the CLI cannot read the token table mapping from a Kysely config
and refuses before generating.

### Generating migrations with Drizzle Kit

For new MySQL installations targeting AuthFn v3 or earlier, PostgreSQL, and
local SQLite, generate and apply the migration with Drizzle Kit:

```bash
npx drizzle-kit generate
npx drizzle-kit migrate
```

For D1, point the binding's Wrangler migration directory at the same Drizzle
Kit output directory:

```jsonc
// wrangler.jsonc
{
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "authfn",
      "database_id": "replace-me",
      "migrations_dir": "./drizzle"
    }
  ]
}
```

The repository-pinned Drizzle Kit 0.31.x release writes migration SQL files
directly under `./drizzle`, which is the layout Wrangler scans by default. If
you upgrade to a Drizzle version that emits `./drizzle/<timestamp>/migration.sql`,
also set `"migrations_pattern": "drizzle/*/migration.sql"` as documented for
Wrangler's nested migration layouts.

Then generate the SQL and apply it locally or remotely with Wrangler instead
of `drizzle-kit migrate`:

```bash
npx drizzle-kit generate
npx wrangler d1 migrations apply authfn --local
npx wrangler d1 migrations apply authfn --remote
```

## Schema visibility

The generated schema includes only the tables for plugins you have enabled.
After disabling a plugin, rerun the `generate-schema` command above with
`--force`; then Drizzle Kit can produce a migration that drops those tables.
Review drop migrations carefully before running them in production.

## Transactions

authfn does not open database transactions. Sign-up removes the user it created
if a later step fails, and unique indexes reject concurrent duplicates.
`drizzleAdapter` reports transaction support for Postgres and MySQL but not for
SQLite or D1. See
[Self-hosting authfn on SQLite and D1](../../recipes/self-hosting-sqlite-d1)
for the SQLite and D1 setup.

## Performance notes

- Set `pool.max` based on your concurrency. authfn's reads-per-request are typically ≤ 5 (session lookup, plugin-specific reads).
- Add an explicit index on `authfn_sessions.token_hash` (the kernel does this in the generated schema).
- For multi-region deployments, use a regional pool per region. Don't share a global writer pool.

## Related

- [Drizzle ORM docs](https://orm.drizzle.team/docs/overview)
- [Adapters → Postgres](./postgres) — raw pg without Drizzle.
- [Adapters → SQLite](./sqlite) — better-sqlite3 directly.
