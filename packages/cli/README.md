# @superfunctions/cli

Command-line tool for managing Superfunctions library schemas and migrations. The `superfunctions` package runs it as
`npx superfunctions`, at the same version.

## Installation

```bash
npm install @superfunctions/cli --save-dev

# Plus your ORM of choice (peer dependencies)
npm install drizzle-orm         # For Drizzle
npm install @prisma/client      # For Prisma  
npm install kysely              # For Kysely
```

---

## For Downstream Users (Using Superfunctions Libraries)

### Quick Start

<!-- region:quickstart -->
#### 1. Initialize Your Libraries

Configure your libraries once in your application code. The CLI finds each library's initialization call by the
function its package names in the `superfunctions` field of its `package.json` (for example `authfn` for AuthFn, after
`npm install authfn`):

```typescript
// src/auth.ts
import { authfn } from 'authfn';

export const authApp = authfn({ namespace: 'authfn', plugins: [] });
```

Other libraries work the same way, each with its own initialization function (`plugFn` for PlugFn, for example).

#### 2. Configure CLI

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

#### 3. Generate Migrations

```bash
npx superfunctions generate-migration
```

It connects to the database, compares each library's schema with the tables there, and writes a migration file into
`migrationsDir` for each library that is behind.

On MySQL, `generate-migration` refuses to move an AuthFn namespace from a recorded schema version below v4
to v4 or later. A namespace that reads as version 0 also hits this guard. The whole command stops before
previewing or writing migrations, even when other libraries are selected or `--dry-run` is set. AuthFn
targets through v3, namespaces with a recorded version of v4 or later, and invocations that select only
other libraries continue through normal migration planning. With Drizzle, configure
`adapter.drizzle.schemaVersionsTable` so the CLI can read the recorded version. MySQL support for the
v4 token-table upgrade is tracked in [AUTH-67](https://linear.app/21n/issue/AUTH-67).
On SQLite, create the version table configured by `adapter.drizzle.schemaVersionsTable` before running `generate-migration`.
Keep the table in place while generation runs. If it disappears between version checks, generation can continue.
If SQLite rejects the suggested `CREATE TABLE` because an index already uses that name, choose a different version
table name. Use namespaces that differ by more than letter case when generating migrations together, since the
command treats case-only variants as the same version row.

#### 4. Apply Migrations

Review the generated files, then apply them to the database `generate-migration` connected to. These steps are for the
Drizzle setup above; this guide does not cover applying migrations with Prisma or Kysely yet. Every migration also
records the library's new version in the `_superfunctions_schema_versions` table, which nothing creates for you. Create
it once per database, before the first migration (PostgreSQL and SQLite; on MySQL make `namespace` a `VARCHAR(255)`):

```sql
CREATE TABLE IF NOT EXISTS _superfunctions_schema_versions (
  namespace TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

Drizzle migrations are plain SQL files (`<timestamp>_<library>_v<version>.sql`). The Drizzle connection reads the version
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

`npx superfunctions how-to-migrate` suggests `drizzle-kit` for Drizzle, which applies a Drizzle schema rather than
these SQL files, so apply them with your database client as shown.
<!-- endregion:quickstart -->

### Benefits of This Approach

✅ **Single source of truth**: Configure libraries once in your app code  
✅ **No duplication**: CLI reads from your actual initialization  
✅ **Type safety**: Full IDE autocomplete and type checking  
✅ **Less boilerplate**: No separate `*.config.ts` files needed  

---

## For Library Authors (Building with @superfunctions/db)

If you're building a library that uses `@superfunctions/db` adapter, you need to export a `getSchema` function for CLI integration.

### Required Export

```typescript
// your-library/src/schema/index.ts
import type { TableSchema } from '@superfunctions/db';

export interface YourLibraryConfig {
  // Your library's config structure
  additionalFields?: Record<string, Record<string, FieldDefinition>>;
  plugins?: Plugin[];
  // ... other options
}

/**
 * Generate schema from config
 * This is called by @superfunctions/cli to generate migrations
 */
export function getSchema(config: YourLibraryConfig = {}): {
  version: number;
  schemas: TableSchema[];
} {
  const baseSchema = getBaseSchema(config);
  const pluginSchemas = getPluginSchemas(config);
  
  return {
    version: 1,  // Increment when schema changes
    schemas: [
      ...baseSchema,
      ...pluginSchemas,
    ],
  };
}

function getBaseSchema(config: YourLibraryConfig): TableSchema[] {
  return [
    {
      modelName: 'your_table',
      fields: {
        id: { type: 'number', required: true },
        name: { type: 'string', required: true },
        ...config.additionalFields?.your_table,  // Apply custom fields
      },
    },
    // ... more tables
  ];
}

function getPluginSchemas(config: YourLibraryConfig): TableSchema[] {
  if (!config.plugins || config.plugins.length === 0) {
    return [];
  }
  
  const schemas: TableSchema[] = [];
  for (const plugin of config.plugins) {
    if (plugin.schema) {
      // Plugins can contribute additional tables
      schemas.push(...Object.values(plugin.schema));
    }
  }
  return schemas;
}
```

### Export from Main Entry Point

```typescript
// your-library/src/index.ts

// Runtime exports
export { createYourLibrary } from './main.js';
export type { YourLibraryConfig } from './types.js';

// CLI integration export
export { getSchema } from './schema/index.js';
export type { YourLibraryConfig as YourLibrarySchemaConfig } from './schema/index.js';
```

### Describe the App Without a Database

`getSchema(config)` is enough for the CLI to read your tables. If your library also starts a server, let apps describe it first and start it second. `superfunctions generate-schema` then loads the exported description itself, so options it cannot read from source, such as plugins, count too.

```typescript
// your-library/src/app.ts
export function yourLibrary(config: YourLibraryConfig = {}) {
  const app = {
    config,
    getSchema: () => getSchema(config),
    createServer: (server: { database: Adapter }) => startServer(config, server),
  };
  Object.defineProperty(app, Symbol.for('superfunctions.app'), {
    value: { libraryName: 'yourLibrary', packageName: '@your-org/your-library' },
  });
  return app;
}
```

The app exports the description from a file that its CLI config lists in `libraries`:

```typescript
// app.ts
export const app = yourLibrary({ plugins });
```

Importing the package and calling `yourLibrary()` must not open a connection, load a database driver, start a process or need a secret. Those belong to `createServer({ database, ... })`.

### Add Package Metadata

Add `superfunctions` metadata to your `package.json`:

```json
{
  "name": "@your-org/your-library",
  "version": "1.0.0",
  
  "superfunctions": {
    "initFunction": "createYourLibrary",
    "schemaVersion": 1
  },
  
  "exports": {
    ".": "./dist/index.js"
  }
}
```

**Fields:**
- `initFunction` (required): Name of your library's initialization function
- `schemaVersion` (optional): Current schema version number

The CLI will automatically discover your library by scanning `node_modules` for packages with this metadata. **No registration with the CLI repo needed!**

### Plugin Schema Support

Plugins can add their own tables:

```typescript
// Plugin example
export function yourLibraryAuditPlugin() {
  return {
    name: 'audit',
    schema: {
      audit_log: {
        modelName: 'audit_logs',
        fields: {
          id: { type: 'number', required: true },
          entity_type: { type: 'string', required: true },
          entity_id: { type: 'string', required: true },
          action: { type: 'string', required: true },
          user_id: { type: 'string', required: false },
          timestamp: { type: 'date', required: true },
          changes: { type: 'json', required: false },
        },
      },
    },
    // ... plugin logic
  };
}
```

When users enable the plugin in their config:

```typescript
createYourLibrary({
  plugins: [
    yourLibraryAuditPlugin(),
  ]
});
```

The CLI will automatically include the audit_logs table in the generated migrations.

---

## CLI Commands

<!-- region:commands -->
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
<!-- endregion:commands -->

---

## How It Works

### High-Level Flow

1. **Parse initialization files**: CLI reads files specified in `libraries` array
2. **Extract configs**: Uses TypeScript AST parser to extract library initialization calls and their configs
3. **Generate schemas**: For each library, calls `libraryPackage.getSchema(extractedConfig)`
4. **Introspect database**: Connects to database and reads current schema
5. **Diff schemas**: Compares desired schema with current state
6. **Generate migrations**: Creates ORM-specific SQL migration files
7. **Track versions**: Stores schema versions in database for tracking

### What Gets Parsed

The CLI can extract configs from:

✅ **Object literals**
```typescript
createLibrary({
  additionalFields: { ... },
  plugins: [ ... ]
});
```

✅ **Variable references**
```typescript
const config = { ... };
createLibrary(config);
```

✅ **Spread operators**
```typescript
const baseConfig = { ... };
createLibrary({ ...baseConfig, plugins: [ ... ] });
```

✅ **Plugin function calls**
```typescript
plugins: [
  conductAuditPlugin(),
  conductMetricsPlugin({ ... })
]
```

⚠️ **Runtime values are marked as `undefined`**
```typescript
// These cannot be evaluated statically:
connectionString: process.env.DATABASE_URL  // → undefined
name: `${prefix}_table`  // → undefined
```

**Workaround**: Keep database/storage/auth in runtime config, keep schema customizations as static objects.

---

## Adapter Support

### Drizzle

```javascript
export default defineConfig({
  adapter: {
    type: 'drizzle',
    drizzle: {
      dialect: 'postgres',  // or 'mysql'; for 'sqlite', pass `filename` instead of connectionString
      connectionString: process.env.DATABASE_URL,
    }
  },
});
```

Generated Drizzle migrations are plain SQL files; apply them with your database client (see step 4 of the quick start).

#### Existing AuthFn tables on SQLite

When the version tracker records no installed version for an AuthFn namespace, `generate-migration` plans a fresh
install. On SQLite it first looks up the table the runtime adapter uses for each AuthFn model, and refuses, naming the
table, if one already exists (for example, when an earlier install recorded its version in a different tracker). For
Drizzle, give the CLI the same table registry and namespace settings as the runtime adapter:

```javascript
drizzle: {
  dialect: 'sqlite',
  filename: './app.db',
  schema,                 // the registry you pass to drizzle(client, { schema })
  schemaVersionsTable,
  namespace: {            // the runtime adapter's namespace settings; omitted means disabled
    enabled: true,
    prefix: 'acme',       // optional
    separator: '_',       // default '_'
    name: 'default',      // library namespace the adapter factory uses; drizzleAdapter uses 'default'
  },
}
```

With these settings the `users` model is read only from the `acme_default_users` registry key; with namespacing disabled
or omitted, only from `users`. Other keys and tables, such as an app's own `users` table, never block the install. Set
`name` only when your adapter comes from a custom adapter factory that passes its own library namespace. Model
names pluralized by such a factory (`usePlural`) are not supported. One config describes one runtime adapter, so use a
separate config file for each adapter with different settings.

Prisma tables come from `adapter.prisma.modelMap`. The check can't run for Drizzle without `schema`, or for Kysely, whose
CLI config has no model-to-table mapping.

#### Conduct schema fallback for composite unique + CHECK constraints

When a downstream app needs schema details not yet represented in generated output, use a direct Drizzle schema module and import it next to your generated schema.

This fallback is the supported path for Conduct's required constraints:

- Composite unique key on `spec_id` + `phase_number`
- CHECK constraint on `status` (`pending | in_progress | complete | failed | blocked`)

```typescript
import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';

export const conductSpecs = pgTable(
  'conduct_specs',
  {
    id: text('id').notNull(),
    specId: text('spec_id').notNull(),
    phaseNumber: integer('phase_number').notNull(),
    status: text('status').notNull(),
  },
  (table) => ({
    specPhaseUnique: uniqueIndex('conduct_specs_spec_phase_unique').on(table.specId, table.phaseNumber),
    statusCheck: check(
      'conduct_specs_status_check',
      sql`${table.status} in ('pending','in_progress','complete','failed','blocked')`
    ),
  })
);
```

The repository includes a local harness proving this path in `packages/cli/src/__tests__/conduct-schema-fallback.test.ts`.

### Prisma

```javascript
import { prisma } from './src/db.js'; // your app's initialized Prisma client

export default defineConfig({
  adapter: {
    type: 'prisma',
    prisma: {
      prisma,
    }
  },
});
```

Generated migrations are Prisma migration folders (`<timestamp>_<library>_v<version>/migration.sql`) that also write to
`_superfunctions_schema_versions`. Setting up Prisma's migration history and that table is not covered here yet.

### Kysely

```javascript
export default defineConfig({
  adapter: {
    type: 'kysely',
    kysely: {
      dialect: 'postgres',  // or 'mysql'; for 'sqlite', pass `filename` instead of connectionString
      connectionString: process.env.DATABASE_URL,
    }
  },
});
```

Generated migrations are Kysely migration modules with `up` and `down` that also write to
`_superfunctions_schema_versions`. Running them with a Kysely migrator is not covered here yet.

---

## Troubleshooting

<!-- region:troubleshooting -->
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
<!-- endregion:troubleshooting -->

---

## FAQ

### Why not use separate config files like before?

**Problem with separate configs**: Users had to maintain two configs - one for CLI (`conduct.config.ts`) and one for runtime (`app.ts`). This creates duplication and drift risk.

**Solution**: Configure once in your app code. CLI parses those files directly.

### Can I still use separate config files?

Yes, if needed:

```typescript
// conduct.config.ts
export const conductConfig = {
  additionalFields: { ... },
  plugins: [ ... ]
};

// app.ts
import { conductConfig } from './conduct.config';
export const conduct = createConductBackend({
  database: adapter,
  ...conductConfig
});
```

Point CLI to `app.ts` - it will resolve the import and extract the config.

### How does the CLI discover libraries?

The CLI scans `node_modules` for packages with `superfunctions` metadata in their `package.json`. This allows any library to integrate without needing changes to the CLI itself.

### How does this compare to better-auth?

**better-auth**: Single library, single config  
**superfunctions**: Multiple libraries, need to identify which is which

**Solution**: Point to specific files containing each library's initialization. CLI uses function names (`createConductBackend`, `createAuthFn`) to identify libraries.

### What if I have multiple instances of the same library?

CLI will detect all instances and generate schemas for each. Make sure they use different namespaces to avoid conflicts.

### Can the parser handle TypeScript?

Yes, uses TypeScript compiler API to parse both `.ts` and `.js` files.

### What about JavaScript projects?

Works with JavaScript too. Just point to `.js` files in `libraries` array.

### Should I use explicit paths or auto-discovery?

**Use explicit paths (`libraries`) when:**
- ✅ Production applications
- ✅ Monorepos with multiple packages
- ✅ Complex project structures
- ✅ Need predictable behavior
- ✅ Want fast CLI performance

**Use auto-discovery (`autoDiscover`) when:**
- ✅ Small/simple projects
- ✅ Prototyping
- ✅ Don't want to maintain file list
- ✅ Standard project structure (src/, lib/, etc.)

In a Git worktree, automatic discovery of library initializations and configs skips untracked files
that Git ignores. To generate migrations or schemas from an ignored initialization file, list its
path explicitly in `libraries`.

In a Git worktree, automatic discovery needs Git on your `PATH`. If Git is missing or cannot list the
files, discovery stops with an error and does not scan the filesystem instead. Outside a worktree,
Git is not needed.

Custom `patterns` and `exclude` entries support `**`, `*`, `?` and comma-separated braces such as
`{ts,js}`. Other glob forms, such as character classes (`[ab]`), extglobs (`!(b)`) and brace ranges
(`{1..3}`), are matched as literal text. Write character classes and ranges out with braces instead,
for example `{a,b}` or `{1,2,3}`. Braces cannot express a negated form such as `!(b)`: match more
broadly in `patterns` and list what to leave out in `exclude`.

**Performance note:** Auto-discovery scans your codebase which can be slow in large projects. Explicit paths are always faster.

---

## Examples

### Full Stack App Example

```
my-app/
├── superfunctions.config.js
├── src/
│   ├── db.ts                    # Database adapter
│   ├── conduct.ts               # Conduct initialization
│   ├── auth.ts                  # AuthFn initialization
│   └── server.ts                # Main app
├── migrations/
│   ├── 1234567890_conduct_v1.sql
│   └── 1234567891_authfn_v1.sql
└── package.json
```

**superfunctions.config.js:**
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
  libraries: [
    './src/conduct.ts',
    './src/auth.ts',
  ],
  migrationsDir: './migrations',
});
```

**src/db.ts:**
```typescript
import { createDrizzleAdapter } from '@superfunctions/db/drizzle';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

const client = postgres(process.env.DATABASE_URL!);
const db = drizzle(client);

export const adapter = createDrizzleAdapter({ db });
```

**src/conduct.ts:**
```typescript
import { createConductBackend } from 'conduct';
import { adapter } from './db';

export const conduct = createConductBackend({
  database: adapter,
  storage: { /* ... */ },
  
  additionalFields: {
    project: {
      department: { type: 'string', required: false },
      owner: { type: 'string', required: true },
    }
  },
  
  plugins: [
    conductAuditPlugin(),
  ]
});
```

**src/auth.ts:**
```typescript
import { createAuthFn } from '@superfunctions/authfn';
import { adapter } from './db';

export const auth = createAuthFn({
  database: adapter,
  
  additionalFields: {
    user: {
      role: { type: 'string', required: true },
      department: { type: 'string', required: false },
    }
  },
  
  plugins: [
    authFnTwoFactorPlugin(),
  ],
});
```

**src/server.ts:**
```typescript
import express from 'express';
import { toExpressRouter } from '@superfunctions/http-express';
import { conduct } from './conduct';
import { auth } from './auth';

const app = express();

app.use('/api/conduct', toExpressRouter(conduct));
app.use('/api/auth', toExpressRouter(auth));

app.listen(3000);
```

---

## License

MIT
