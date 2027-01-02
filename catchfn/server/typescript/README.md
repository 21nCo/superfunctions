# @catchfn/server

Server-side implementation for [CatchFn](../../typescript), enabling self-hosted bug reporting.

## Features

- 🪲 **Bug Storage** - Store and retrieve bug reports with full context
- 🔒 **Checked and redacted** - Every request passes your `authorize`, and secrets are removed before a report is stored
- 🔌 **Framework Agnostic** - Works with Express, Hono, Fastify, Next.js, etc.
- 📂 **File Attachments** - Designed to work with `@filefn/server` for screenshots/recordings

## Installation

```bash
npm install @catchfn/server @superfunctions/http @superfunctions/db
# For the example below
npm install express @superfunctions/http-express kysely better-sqlite3
```

The 0.0.3 on npm is older than this page: it has no `catchfn()`, and its `createCatchFnServer()` ignores `http.authorize` and serves every caller. Use a later version, or build this package from the repository.

## Usage

### Basic Setup

```typescript
import { catchfn } from '@catchfn/server';
import { kyselyAdapter } from '@superfunctions/db/adapters'; // or another database adapter
import { toExpress } from '@superfunctions/http-express'; // or other adapter
import Database from 'better-sqlite3';
import express from 'express';
import { Kysely, SqliteDialect } from 'kysely';

// 1. Create the table and initialize DB Adapter (e.g. Postgres, SQLite)
const sqlite = new Database('reports.sqlite');
sqlite.exec(`CREATE TABLE IF NOT EXISTS bugs (
  "id" TEXT PRIMARY KEY, "app" TEXT NOT NULL, "timestamp" BIGINT NOT NULL, "receivedAt" BIGINT NOT NULL,
  "severity" TEXT NOT NULL, "tags" TEXT NOT NULL, "sessionId" TEXT, "replayId" TEXT, "issueId" TEXT,
  "payload" TEXT NOT NULL
)`);
const db = kyselyAdapter({
  db: new Kysely({ dialect: new SqliteDialect({ database: sqlite }) }),
  dialect: 'sqlite',
  schema: { bugs: 'bugs' },
});

// 2. Initialize CatchFn Server
const catchFn = catchfn({ tableName: 'bugs' }); // defaults to catchfn_bugs
const { router, service } = catchFn.createServer({
  database: db,
  app: 'my-app', // optional: bind this server to one application
  http: {
    // Required: your own check, such as a signed-in user
    authorize: (request) => request.headers.get('x-report-key') === process.env.REPORT_KEY,
  },
});

// 3. Mount in your app, with a request size limit and before any app.use(express.json())
const app = express();
// Express refuses an oversized body itself: answer that without its stack trace
const bodyError = (error, _request, response, _next) => {
  const status = error.status ?? 500;
  response.status(status).json({ error: status === 413 ? 'Payload too large' : 'Request failed' });
};
app.use('/api/catchfn', express.raw({ type: '*/*', limit: '256kb' }), toExpress(router), bodyError);

app.listen(3000);
```

Save it as `server.mjs`, start it, and send a first report from a second terminal:

```bash
REPORT_KEY=example-report-key node server.mjs
```

```bash
curl http://127.0.0.1:3000/api/catchfn/bugs \
  -H 'x-report-key: example-report-key' -H 'content-type: application/json' \
  -d '{"id":"bug-1","timestamp":1700000000000,"title":"Save fails","severity":"high"}'
```

In production, create the table with your migration tool before you serve requests. `catchFn.getSchema()` lists its columns and indexes.

### With File Uploads (Screenshots/Recordings)

To support file uploads (like screenshots from the browser), mount `@filefn/server` alongside CatchFn.

```typescript
import { createFileFn } from '@filefn/server';
import { createCatchFnServer } from '@catchfn/server';

// ... initialize storage adapter ...

const fileFn = createFileFn({
  db,
  storage,
  policies, // upload policies and auth: see the @filefn/server README
  auth
});

// The table that db maps, and your own check: see Basic Setup
const catchFn = createCatchFnServer({ db, tableName: 'bugs', http: { authorize } });

app.use('/api/files', toExpress(fileFn.router));
app.use('/api/bugs', express.raw({ type: '*/*', limit: '256kb' }), toExpress(catchFn.router), bodyError); // bodyError: see Basic Setup
```

## API Endpoints

- `POST /bugs` - Create a new bug report (`id`, `timestamp` in whole epoch milliseconds, `title` and `severity` (`critical`, `high`, `medium` or `low`) are required)
- `GET /bugs` - List bugs, newest first. Accepts `limit` (1 to 200, default 50), `offset`, `app`, `severity`, `sessionId`, `replayId`, `issueId`, a repeated `tag`, and `from` and `to` in epoch milliseconds
- `GET /bugs/:id` - Get bug details

Errors carry a fixed message: 400 for an invalid request, with the name of the wrong report field, 401, 404, 409 for an id that exists with other content, 413 for a body over the limit, and 500. Sending the same report again returns the stored one.

## Access control

`authorize` is required: the router cannot be built without it. It runs on every request to an endpoint above, and anything but `true`, or an error, answers 401. Other paths and methods answer 404 or 405 without it. Decide from the URL and the headers, and leave the request body unread: the router reads it afterwards.

One server instance is one trust boundary: everybody `authorize` admits can read and create every report in its reach. `app` narrows that to one application and does not replace `authorize`. Take it from your own configuration, never from the request. The scope compares exact text. Where the database adapter cannot do that itself (MySQL and Prisma), the server leaves other applications' rows out after reading them, and a list with an `offset` also reads the rows before it. A collation that compares exact bytes on the `app` column avoids the first cost, not the second.

Report ids are unique across the table, so an id that another application holds answers 409.

## Limits

A request body and a stored report may each hold 256 KiB; change this with `http.maxBodyBytes` and `maxPayloadSize`. Also set a request size limit in the framework that mounts the router: it may read the whole body before the router sees it.

In Express, `express.raw()` passes the body on unparsed, so the router checks `authorize` first and answers malformed JSON itself. `express.json()` would answer that before `authorize`. Express also refuses a body over its own limit itself, before `authorize`. Keep the error handler `bodyError` from the setup above: without one, Express answers with a stack trace unless `NODE_ENV` is `production`.

## What is stored

Reports are checked against the types this package exports. Fields the types do not name are kept. Before a report is stored:

- values under sensitive names, such as `password`, `token`, `apiKey` and `authorization`, become `[REDACTED]`;
- `Cookie`, `Set-Cookie` and other credential headers in `requestHeaders` and `responseHeaders` become `[REDACTED]`;
- URLs in fields named like `url`, `href` or `Referer` lose their user information and the values of sensitive query parameters;
- numbers that look like a payment card become `XXXX-XXXX-XXXX-XXXX`, also in the report `id`. Use the `id` from the answer.

Secrets in free text, such as a log line, are not found. An attachment's own `url` and `dataUrl` are kept as sent, because a presigned URL would stop working. The `url` must be `http:`, `https:` or a relative path without user information, and the `dataUrl` a `data:` URL.

`service.cleanup()` deletes reports received more than `retentionDays` (default 30) ago. Schedule it in your app.

The Python package `catchfn` serves the same routes from the same table.

## Upgrading from 0.0.3

- Pass `authorize`.
- 0.0.3 stored each report field in its own column. Add the columns that `getSchema()` lists. Rows without a `payload` are still read from their old columns, as they were stored: they are not redacted afterwards. If `tags` is a JSON column, change it to text, because new rows hold no JSON there. Fill in `payload`, `app` and `tags` to filter them: `tags` is `|app:<name>|`, then `|<tag>|` for each tag, with the name and the tags as lowercase hex of their UTF-8 bytes. New rows fill only the new columns, so drop or relax `NOT NULL` on the old ones, such as `title`.
