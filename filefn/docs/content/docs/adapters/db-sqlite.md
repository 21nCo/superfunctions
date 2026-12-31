---
title: SQLite adapter
description: Connect FileFn to SQLite through Drizzle.
---

# SQLite

## Generate and apply the initial schema

From your app's root, with `@filefn/server` installed directly, export the
`filefn()` declaration and create `superfunctions.schema.config.mjs` as shown in
[Schema and migrations](https://filefn.com/docs/adapters/db#schema-and-migrations).
Install the CLI, TypeScript and Drizzle Kit as dev dependencies. Use the
SQLite dialect for both generators:

```sh
npm install @superfunctions/db drizzle-orm
npm install --save-dev superfunctions typescript@^5.5.0 drizzle-kit
npx superfunctions generate-schema --config superfunctions.schema.config.mjs --library filefn --adapter drizzle --dialect sqlite
npx drizzle-kit generate --dialect sqlite --schema ./superfunctions/filefn-schema.ts --name filefn-initial
```

Drizzle Kit prints the path to its SQL file. For a new project with the
default namespace, append this index to that initial SQL file if the file
doesn't already enforce uniqueness on the pair:

```sql
CREATE UNIQUE INDEX filefn_upload_parts_session_number_idx
  ON filefn_upload_parts ("uploadSessionId", "partNumber");
```

With the SQLite CLI installed, apply the SQL to the database your app opens.
In a fresh project the generated file is `drizzle/0000_filefn-initial.sql`:

```sh
sqlite3 -bail filefn.sqlite < drizzle/0000_filefn-initial.sql
```

For an existing database, use the [schema upgrade guide](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/reference/schema.md#upgrade-to-schema-version-3).

## Open the database in your app

On Node, install the SQLite driver:

```sh
npm install better-sqlite3
npm install --save-dev @types/better-sqlite3
```

```ts
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import * as schema from "./superfunctions/filefn-schema.js";

const sqlite = new Database("filefn.sqlite");
sqlite.pragma("journal_mode = WAL");
const database = drizzleAdapter({ db: drizzle(sqlite, { schema }), dialect: "sqlite" });
```

On Bun, use these imports and open the same database file:

```ts
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import * as schema from "./superfunctions/filefn-schema.js";

const sqlite = new Database("filefn.sqlite");
sqlite.exec("PRAGMA journal_mode = WAL");
const database = drizzleAdapter({ db: drizzle(sqlite, { schema }), dialect: "sqlite" });
```

After applying the SQL, pass `database` to `fileApp.createServer({ database, storage, ... })`
and close `sqlite` during application shutdown. Drizzle needs the generated runtime
table registry as well as the SQL tables. Include every library sharing the adapter
and use the same dialect and namespace when generating and starting the app.

SQLite concurrency and filesystem durability depend on deployment topology. A
local database file is usable by the app on the machine that hosts it. See
[DB adapters](https://filefn.com/docs/adapters/db).
