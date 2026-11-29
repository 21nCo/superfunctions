# superfunctions

Super functions is a self-deployed stack for building modern software: data, files, search, auth, billing,
integrations, memory, mail and more, each a library you run inside your own app on your own database (see the
[list of functions](https://github.com/21nCo/superfunctions/blob/dev/README.md#functions)). The `superfunctions` command manages their database schemas: it reads
how your app initializes each library, generates the migrations and ORM schema files they need (Drizzle, Prisma or
Kysely), and reports which libraries need migrating.

Super functions is alpha software: APIs and behavior may change without notice.

## Install

```bash
npm install --save-dev superfunctions typescript
npx superfunctions init
```

The CLI parses your initialization files with TypeScript, so install `typescript` too (above). Install your ORM and
its database driver next to it (for the PostgreSQL examples below, `npm install drizzle-orm pg`;
or `@prisma/client`, or `kysely`), then follow the quick start to point the
config at your libraries and database before generating migrations. The `superfunctions` command, and its
alias `sfs`, run the Superfunctions CLI at exactly this package's version: the copy installed in the project when
there is one, or else one npm fetches the first time, as `npx` would. This package exports no modules; install the
Superfunctions libraries by their own names.

`npx sfs` looks for an npm package named `sfs`, so use the alias once `superfunctions` is installed
(`npx sfs status`), or name the package: `npm exec --package=superfunctions -- sfs status`.

## Quick start

### 1. Initialize Your Libraries

Configure your libraries once in your application code. The CLI finds each library's initialization call by the
function its package names in the `superfunctions` field of its `package.json` (for example `authfn` for AuthFn, after
`npm install authfn`):

```typescript
// src/auth.ts
import { authfn } from 'authfn';

export const authApp = authfn({ namespace: 'authfn', plugins: [] });
```

Other libraries work the same way, each with its own initialization function (`plugFn` for PlugFn, for example).

### 2. Configure CLI

Create `superfunctions.config.js`. It is an ES module: in a project whose `package.json` has `"type": "commonjs"`
(or no `type`), name it `superfunctions.config.mjs` and pass `--config superfunctions.config.mjs` to each command.

**Option A: Explicit file paths (recommended for production)**

```javascript
import { defineConfig } from '@superfunctions/cli';

export default defineConfig({
  adapter: {
    type: 'drizzle',
    drizzle: {
      dialect: 'postgres',
      connectionString: process.env.DATABASE_URL,
    }
  },
  
  // Point to files that initialize libraries
  libraries: [
    './src/auth.ts',
  ],
  
  migrationsDir: './migrations',
});
```

**Option B: Auto-discovery (good for small projects/prototyping)**

```javascript
import { defineConfig } from '@superfunctions/cli';

export default defineConfig({
  adapter: {
    type: 'drizzle',
    drizzle: {
      dialect: 'postgres',
      connectionString: process.env.DATABASE_URL,
    }
  },
  
  // Auto-discover initialization files
  autoDiscover: true,  // Scans src/, lib/, server/, app/ directories
  
  migrationsDir: './migrations',
});
```

**Option C: Custom auto-discovery patterns** (Option B with `autoDiscover` narrowed)

```javascript
import { defineConfig } from '@superfunctions/cli';

export default defineConfig({
  adapter: {
    type: 'drizzle',
    drizzle: {
      dialect: 'postgres',
      connectionString: process.env.DATABASE_URL,
    }
  },
  
  // Custom patterns
  autoDiscover: {
    patterns: [
      'src/**/*.ts',
      'api/**/*.ts',
    ],
    exclude: [
      '**/*.test.ts',
      '**/*.spec.ts',
      '**/examples/**',
    ]
  },
  
  migrationsDir: './migrations',
});
```

### 3. Generate Migrations

```bash
npx superfunctions generate-migration
```

It connects to the database, compares each library's schema with the tables there, and writes a migration file into
`migrationsDir` for each library that is behind.

### 4. Apply Migrations

Review the generated files, then apply them to the database `generate-migration` connected to. Every migration, for
every adapter, also records the library's new version in the `_superfunctions_schema_versions` table, which nothing
creates for you. Create it once per database, before the first migration (PostgreSQL and SQLite; on MySQL make
`namespace` a `VARCHAR(255)`):

```sql
CREATE TABLE IF NOT EXISTS _superfunctions_schema_versions (
  namespace TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

The format depends on the adapter:

- **Drizzle** writes plain SQL files (`<timestamp>_<library>_v<version>.sql`). The Drizzle connection reads the version
  table only when you give it the table's Drizzle definition as `adapter.drizzle.schemaVersionsTable`, so
  `generate-migration` and `status` see each library's current version (without it they plan every run from version 0):

  ```javascript
  import { integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

  const schemaVersionsTable = pgTable('_superfunctions_schema_versions', {
    namespace: text('namespace').primaryKey(),
    version: integer('version').notNull(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  });
  // adapter: { type: 'drizzle', drizzle: { dialect: 'postgres', connectionString, schemaVersionsTable } }
  ```

  Then apply each file, in order, with your database client, stopping at the first error. For PostgreSQL, substituting
  the generated filename:

  ```bash
  psql "$DATABASE_URL" --single-transaction -v ON_ERROR_STOP=1 -f "migrations/1700000000000_authfn_v1.sql"
  ```

- **Prisma** writes Prisma migration folders (`<timestamp>_<library>_v<version>/migration.sql`); with `migrationsDir`
  set to `prisma/migrations`, apply them with `npx prisma migrate deploy`.
- **Kysely** writes TypeScript migration modules with `up` and `down`; apply them with your Kysely migrator, for example
  `npx kysely-ctl migrate up` (install `kysely-ctl` first).

`npx superfunctions how-to-migrate` prints the Prisma and Kysely commands above; for Drizzle it suggests `drizzle-kit`,
which applies a Drizzle schema rather than these SQL files, so apply them with your database client as shown.

`superfunctions init` writes the config as a plain object, which loads without `@superfunctions/cli` installed. The
examples above import `defineConfig` from `@superfunctions/cli` for editor types; that needs `@superfunctions/cli` as
a direct dependency at the same version (see "Moving from `@superfunctions/cli`" below).

## Commands

Every command that reads the config takes `-c, --config <path>` (default `superfunctions.config.js`).

```bash
npx superfunctions init                                # write superfunctions.config.js (--force to overwrite)
npx superfunctions validate                            # check the config's structure
npx superfunctions status                              # schema version status for every library
npx superfunctions generate-migration                  # migrations for every library
npx superfunctions generate-migration authfn           # one library
npx superfunctions generate-migration --dry-run        # preview without writing files
npx superfunctions generate-schema --adapter drizzle --dialect postgres
npx superfunctions stores generate --dry-run           # provisioning artifacts for configured RuntimeStores
npx superfunctions how-to-migrate                      # how to apply migrations with your ORM
```

| Command | What it does |
| --- | --- |
| `init` | Writes a `superfunctions.config.js` for the ORM found in `package.json` (`-f, --force` overwrites one) |
| `validate` | Checks that the config has `adapter.type` and `migrationsDir` |
| `status` | Shows each library's current and latest schema version |
| `generate-migration [library]` | Writes migration files from schema diffs, for every library or one (`--dry-run` previews) |
| `generate-schema` | Writes ORM schema files from the libraries' abstract schemas (`--library`, `--adapter` drizzle, prisma or kysely, `--dialect` postgres, mysql or sqlite, `--output` default `./superfunctions`, `--force`) |
| `stores generate` | Writes provisioning artifacts for configured RuntimeStores (`--output` default `./superfunctions/stores`, `--force`, `--dry-run`) |
| `how-to-migrate` | Prints the ORM migration command for the configured adapter (see quick start step 4 for Drizzle) |

`status` connects to the database and compares each library's stored schema version with its latest. It reads the
libraries' own config files, `<library>.config.ts` (or `.js`, `.mjs`) in the project root or under `src/`, `lib/` or
`server/` (for example `authfn.config.ts`), not the `libraries` list that `generate-migration` uses.

## Troubleshooting

### No library initializations found

**Problem**: CLI can't find library initialization calls in your files.

**Solution**: 
- Make sure files are specified correctly in `libraries` array
- Verify each call uses the function the library's `package.json` names in `superfunctions.initFunction` (e.g., `authfn`, `plugFn`)
- Check that initialization calls are at the top level (not inside functions/conditions)

### Cannot extract config

**Problem**: Config uses complex expressions that can't be statically analyzed.

**Solution**:
```typescript
// Instead of:
export const authApp = authfn(getConfig());

// Do this:
export const authApp = authfn({
  namespace: 'authfn',
  plugins: [],
});
```

### Library doesn't export getSchema

**Problem**: Library hasn't integrated with CLI yet.

**Solution**: Contact library maintainer or see "For Library Authors" section to add support.

## Moving from `@superfunctions/cli`

`@superfunctions/cli` provides the same `superfunctions` and `sfs` commands. If a project depends on both packages
directly at different versions, npm links those commands to one of them, possibly the older scoped CLI. Remove the
direct `@superfunctions/cli` dependency when you add `superfunctions`, or keep the two at the same version. Likewise,
uninstall a global `@superfunctions/cli` (`npm uninstall -g @superfunctions/cli`), or `npx superfunctions` keeps
running it.

## Documentation

The [CLI README](https://github.com/21nCo/superfunctions/blob/dev/packages/cli/README.md) covers the rest:

- [making a library work with the CLI](https://github.com/21nCo/superfunctions/blob/dev/packages/cli/README.md#for-library-authors-building-with-superfunctionsdb) (the
  `getSchema` export and the `superfunctions` field in `package.json`);
- [how it works](https://github.com/21nCo/superfunctions/blob/dev/packages/cli/README.md#how-it-works) and what the parser reads;
- [adapter support](https://github.com/21nCo/superfunctions/blob/dev/packages/cli/README.md#adapter-support) for Drizzle, Prisma and Kysely;
- the [FAQ](https://github.com/21nCo/superfunctions/blob/dev/packages/cli/README.md#faq) and a [full-stack example](https://github.com/21nCo/superfunctions/blob/dev/packages/cli/README.md#examples).

## Packages

| Package | What it is |
| --- | --- |
| `superfunctions` | The front door: the `superfunctions` and `sfs` commands |
| `@superfunctions/cli` | The CLI they run, at the same version, and its `defineConfig` helper and config types |

## License

MIT
