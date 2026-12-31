---
title: Database and migrations
description: Trace a request to the database and plan schema changes for the functions your app uses.
---

A function defines the tables its features need. Your application supplies a database and is responsible for bringing its schema up to date. Include plugins that add tables in the declaration you use to generate the schema.

## From request to rows

```mermaid
flowchart TD
  accTitle: From HTTP request to database rows
  A[Framework HTTP adapter] --> B[Router]
  B --> C[Function service checks access]
  C --> D[Database adapter]
  D --> E[(Database)]
```

| Step | What it does |
| --- | --- |
| Framework adapter | Passes the incoming request to the function's router and sends back its response. |
| Router and service | Match the route, validate input and check whether the caller can act on the resource before reading or writing it. |
| Database adapter | Implements the data operations the function calls using the database connection, schema and dialect the application selected. |
| Database | Stores the rows and enforces constraints such as uniqueness and foreign keys. |

A shared connection can serve more than one function. Keep each function's namespace and schema mapping consistent across CLI configuration and server startup. Treat the function's tables as part of its API contract. Use the function's service API for writes that must preserve its invariants.

Configure database timeouts at the driver or adapter boundary. Keep retry budgets in one place near that boundary. For example, retry a PostgreSQL serialization failure by rerunning the entire transaction. If the connection drops during commit, check the outcome before retrying a write that could have succeeded. See the [database adapter reference](/docs/packages/data-files/db) for the selected dialect and transaction capabilities.

## Find who owns the migration

| Schema owner | How to change it |
| --- | --- |
| App declaration with a common schema, such as AuthFn | Use the configured declaration to discover the schema. Generate and apply a migration through your project's supported database tooling. |
| Function or helper with its own migrations | Follow its migration instructions. For example, the database queue adapter has its own `migrate()` method and shipped SQL files. |
| Your application's tables | Manage them with your application's migration tool. Keep any dependencies on function-owned tables in mind when ordering changes. |
| Server that owns no tables | There is no function schema to migrate. Provision the services its setup guide calls for. |

Here is an AuthFn declaration with no sign-in plugins. Importing the module or inspecting its schema needs no database connection. Before enabling plugins at runtime, include them in the declaration and rerun the same `generate-schema` command with `--force` to replace the existing ORM schema file with one that includes the plugin tables. The Superfunctions `generate-migration` command parses initialization files statically and can miss plugin tables or refuse to plan when it cannot resolve a plugin factory.

```ts
import { authfn } from "authfn";

export const authApp = authfn({ namespace: "authfn", plugins: [] });
const { version, schemas } = authApp.getSchema();

console.log("AuthFn schema version:", version, "tables:", schemas.length);
```

Save the sample as `src/auth.ts` for the CLI example below. The [common pattern](/docs/common-pattern) shows where the runtime database connection comes in.

## Generate, review and apply

1. **Configure the CLI and ORM.** Install [the Superfunctions CLI](https://github.com/21nCo/superfunctions/tree/dev/packages/cli#for-downstream-users-using-superfunctions-libraries) and add TypeScript 5 with `npm install -D typescript@5`. For PostgreSQL, install the driver with `npm install pg` before running either `generate-migration --dry-run` or `drizzle-kit migrate`. Set the dialect to match the destination and point the Superfunctions config at your function initialization files. The CLI guide describes which inputs each command reads.
2. **Generate the schema or migration.** For a Drizzle project using PostgreSQL, `npx superfunctions generate-schema --adapter drizzle --dialect postgres` writes ORM definitions. Choose one migration workflow for those tables. For Drizzle Kit, add the generated file (by default `./superfunctions/authfn-schema.ts`) to the `schema` inputs in `drizzle.config.ts`, keeping all existing schema paths. Use `"postgresql"` as the `dialect` and keep the project's existing `out` directory (`"./drizzle"` for a new project) and its migration history. Run `npx drizzle-kit generate` to produce SQL. For the standalone Superfunctions SQL workflow, [create the persistent version table and set `adapter.drizzle.schemaVersionsTable`](https://github.com/21nCo/superfunctions/tree/dev/packages/cli#4-apply-migrations) in the development setup, then run `npx superfunctions generate-migration --dry-run` to preview the plugin-free sample. Run the command without `--dry-run` to write the SQL files. Generate the files against a database at the starting schema version for that migration. If standalone SQL already created your tables, use a migration prepared against the existing schema or establish a matching Drizzle Kit baseline before applying Drizzle Kit migrations.
3. **Read and exercise the migration.** Review the SQL, schema version tracking and any data backfill. Test the migration on a clean database and on a copy at the previous deployed schema version. For standalone SQL, [create `_superfunctions_schema_versions`](https://github.com/21nCo/superfunctions/tree/dev/packages/cli#4-apply-migrations) once on every database that will receive the SQL, including each test database and the deployment target, before applying its first migration. Then apply the reviewed SQL files in order with your database client, each file in one transaction that stops at the first error. For PostgreSQL, use `psql "$DATABASE_URL" --single-transaction -v ON_ERROR_STOP=1 -f <file>`. For Drizzle Kit, run `npx drizzle-kit migrate` with `dbCredentials.url` set from each test database's `DATABASE_URL`. Check that the existing and updated servers can overlap during a rolling deployment.
4. **Apply once and verify.** After review and testing, apply the migration as a deployment step before servers need the new schema. For standalone SQL, apply the same reviewed files in the same way and order to the target after its version table is in place. For Drizzle Kit, run `npx drizzle-kit migrate` with `dbCredentials.url` set from the target database's `DATABASE_URL`. Give that step the privileges it needs and verify the schema version afterwards. Keep breaking changes in separate steps when old code still needs the original columns.

Match the adapter to the function and its runtime. Some capabilities require SQL features or an atomic store that a basic key-value adapter cannot provide. The in-memory setup in [Getting started](/docs/getting-started) is useful for checking the request path. A durable database is needed for data that must survive a restart.

Next, trace [how requests are handled](/docs/together/requests-sign-in-and-errors) or work through the [production checklist](/docs/together/going-to-production).
