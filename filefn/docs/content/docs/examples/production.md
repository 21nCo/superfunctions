---
title: Production setup
description: Multi-policy filefn server with auth, processing, S3 storage, and Postgres rows — production-shaped reference.
---

# Production setup

The production example mirrors what a small real deployment looks like:

- Three policies (`images`, `documents`, `general`) with realistic limits.
- Drizzle + Postgres rows.
- S3 (or MinIO / LocalStack) for bytes.
- Auth gating with a demo-mode override.
- Thumbnail processing.
- A `/filefn/*` mount with explicit prefix stripping.
- An idempotent `bootstrap()` that creates tables and indexes on first run.

Located at `filefn/examples/production/`.

## Layout

```
filefn/examples/production/
├── client/                       # SvelteKit (production-shaped UI)
└── server/
    ├── .env.example
    ├── package.json
    ├── tsconfig.json
    └── src/
        ├── filefn-app.ts          # Shared filefn() declaration
        ├── db.ts                  # Drizzle + Postgres
        ├── schema.ts              # Drizzle schema declarations
        └── index.ts               # Hono + filefn + S3 + processing
```

## .env

```
DATABASE_URL=postgres://user:pass@host:5432/filefn_demo
FILEFN_DEMO_MODE=true
AWS_REGION=us-east-1
# AWS_ACCESS_KEY_ID=...
# AWS_SECRET_ACCESS_KEY=...
# S3_BUCKET=filefn-demo
# S3_ENDPOINT=http://localhost:9000   # for MinIO
PORT=3001
```

## Server entry

`src/filefn-app.ts` declares FileFn without runtime dependencies so `src/db.ts` and `src/index.ts` share the same schema and namespace:

```ts
// src/filefn-app.ts
import { filefn } from "@filefn/server";

export const fileApp = filefn();
```

`src/db.ts` loads `.env`, validates `DATABASE_URL`, and passes `fileApp.getSchema()` to `drizzleAdapter` alongside the host-owned Drizzle schema and `uploadParts` upsert key:

```ts
// src/db.ts
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { schema, __superfunctions_schema_versions } from "./schema.js";
import { config } from "dotenv";
import { fileApp } from "./filefn-app.js";

config();

const { Pool } = pg;

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is required");
}

export const pool = new Pool({ connectionString: DATABASE_URL });
export const db = drizzle(pool, { schema });

export const adapter = drizzleAdapter({
  db,
  dialect: "postgres",
  adapterSchema: fileApp.getSchema(),
  schemaVersionsTable: __superfunctions_schema_versions,
  upsertKeys: {
    uploadParts: ["uploadSessionId", "partNumber"],
  },
});
```

`src/index.ts` starts the FileFn server from the same `fileApp` declaration (excerpt — see `filefn/examples/production/server/src/index.ts` for the full setup of `storage`, `demoMode`, and `createThumbnailProcessor`):

```ts
// src/index.ts (excerpt — see filefn/examples/production/server/src/index.ts for full setup)
import { adapter } from "./db.js";
import { fileApp } from "./filefn-app.js";

// storage, demoMode, and createThumbnailProcessor are configured earlier in src/index.ts.
const fileFn = fileApp.createServer({
  database: adapter,
  storage,
  policies: [
    { name: "images", contentTypes: ["image/png", "image/jpeg", "image/gif", "image/webp"], maxSizeBytes: 50 * 1024 * 1024, visibility: "public" },
    { name: "documents", contentTypes: ["application/pdf", "text/plain", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"], maxSizeBytes: 100 * 1024 * 1024, visibility: "private" },
    { name: "general", maxSizeBytes: 200 * 1024 * 1024, visibility: "private" },
  ],
  auth: {
    required: !demoMode,
    resolveSession: async (request) => {
      if (demoMode) return { principalId: "demo-user", tenantId: "demo-org" };
      // wire authfn / your IDP here
      return null;
    },
  },
  processing: {
    enabled: true,
    processors: [createThumbnailProcessor()],
  },
});
```

The route mount strips `/filefn` prefix and forwards the request to the kernel:

```ts
app.all("/filefn/*", async (c) => {
  const url = new URL(c.req.raw.url);
  const newPath = url.pathname.replace(/^\/filefn/, "") || "/";
  const newUrl = url.origin + newPath + url.search;
  const newReq = new Request(newUrl, {
    method: c.req.method,
    headers: c.req.header() as any,
    body: c.req.raw.body,
    duplex: "half",
  } as any);
  return (await fileFn.router.handle(newReq)) ?? c.notFound();
});
```

## Bootstrap

The database steps on this page are for a new database. A database that the example's `bootstrap()` already created can hold the same idempotency key for several owners or tenants, so do not apply the generated schema to it, and do not clear a stored key to make a migration pass: that key's owner would lose the replay of their upload.

`bootstrap()` runs `CREATE TABLE IF NOT EXISTS` for every FileFn table and creates indexes on the hot lookup paths (`owner_id`, `tenant_id`, `checksum_sha256_base64`, `idempotency_key`, `expires_at`). If you keep `bootstrap()`, make its SQL and the Drizzle mappings agree on physical table and column names before its first run. For example, the bootstrap index uses `idempotency_key` and the CLI generates `idempotencyKey`.

Before serving uploads, align both the Drizzle table mapping (`src/schema.ts`) and the new database's PostgreSQL tables with the current `fileApp.getSchema()` declaration — the checked-in `src/schema.ts` and `bootstrap()` DDL omit columns the current server requires, including `uploadSessions.completionClaim` (used by every upload completion) and `uploadSessions.scopedIdempotencyKey` (used by keyed upload initialization).

For real production, manage the database with your host migration tool (Drizzle Kit, Atlas, or custom SQL migrations). Apply the migrations before starting the server. In `src/index.ts`, remove the `bootstrap()` function and its invocation, and move `serve({ fetch: app.fetch, port })` from inside `bootstrap()` to the end of the module so HTTP starts without running the example's DDL.

When you generate PostgreSQL Drizzle table definitions from the `fileApp` declaration with the Superfunctions CLI:

- Retain the composite unique constraint on `uploadParts(uploadSessionId, partNumber)` (defined as `filefn_parts_unique` in `src/schema.ts`) before generating migrations so overlapping part completions cannot write duplicate rows.
- Keep `src/db.ts` imports aligned with the generated module: the CLI exports each FileFn table individually rather than a named `schema` aggregate or `__superfunctions_schema_versions`, so either merge the generated tables into your host `src/schema.ts` (preserving `schema` and `__superfunctions_schema_versions`) or update `src/db.ts` to namespace-import the generated tables, include `__superfunctions_schema_versions` in the Drizzle schema object, and pass it as `schemaVersionsTable`.

To set up the new database, follow the host-owned schema and migration instructions in [Adapters › DB adapters](https://filefn.com/docs/adapters/db#schema-and-migrations). The [schema reference](https://filefn.com/docs/reference/schema) lists the tables, columns and indexes.

## Auth

`FILEFN_DEMO_MODE=true` returns a static `{ principalId: "demo-user", tenantId: "demo-org" }`. In real deployments, replace it with `authFn.getSession(request)` — see [Frameworks › Hono](https://filefn.com/docs/frameworks/hono).

## Storage

The example wires `createS3StorageAdapter`. Set `S3_ENDPOINT=http://localhost:9000` and `forcePathStyle: true` to point at MinIO / LocalStack instead of AWS. The same adapter works against R2 with `endpoint` set to your account's R2 URL.

## Run it

Before running `npm run dev`, prepare the database and startup path as described in [Bootstrap](#bootstrap).

```bash
cd filefn/examples/production/server
cp .env.example .env
# Fill in DATABASE_URL and (optional) S3 creds.
npm install
npm run dev
```

The server listens on `:3001`. Hit `GET /health` to confirm DB connectivity. Then point the example client at `http://localhost:3001/filefn`.

## See also

- [Adapters › S3](https://filefn.com/docs/adapters/storage-s3).
- [Adapters › Postgres](https://filefn.com/docs/adapters/db-postgres).
- [Recipes › CDN integration](https://filefn.com/docs/recipes/cdn-integration) — for production read paths.
