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
```

## Usage

### Basic Setup

```typescript
import { catchfn } from '@catchfn/server';
import { toExpress } from '@superfunctions/http-express'; // or other adapter
import express from 'express';

// 1. Initialize DB Adapter (e.g. Postgres, SQLite)
const db = ...;

// 2. Initialize CatchFn Server
const catchFn = catchfn({ tableName: 'bugs' }); // defaults to catchfn_bugs
const { router, service } = catchFn.createServer({
  database: db,
  app: 'my-app', // optional: bind this server to one application
  http: { authorize: (request) => isSignedIn(request) }, // your own check, required
});

// 3. Mount in your app, with a request size limit and before any app.use(express.json())
const app = express();
app.use('/api/catchfn', express.raw({ type: '*/*', limit: '256kb' }), toExpress(router));

app.listen(3000);
```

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

const catchFn = createCatchFnServer({ db, http: { authorize } });

app.use('/api/files', toExpress(fileFn.router));
app.use('/api/bugs', toExpress(catchFn.router));
```

Create the table from `getSchema()` with your migration tool before you serve requests.

## API Endpoints

- `POST /bugs` - Create a new bug report (`id`, `timestamp` in whole epoch milliseconds, `title` and `severity` are required)
- `GET /bugs` - List bugs, newest first. Accepts `limit` (1 to 200, default 50), `offset`, `app`, `severity`, `sessionId`, `replayId`, `issueId`, a repeated `tag`, and `from` and `to` in epoch milliseconds
- `GET /bugs/:id` - Get bug details

Errors carry a fixed message: 400 for an invalid request, 401, 404, 409 for an id that exists with other content, 413 for a body over the limit, and 500. Sending the same report again returns the stored one.

## Access control

`authorize` is required: the router cannot be built without it. It runs on every request, and anything but `true`, or an error, answers 401.

One server instance is one trust boundary: everybody `authorize` admits can read and create every report in its reach. `app` narrows that to one application and does not replace `authorize`. Take it from your own configuration, never from the request. The scope compares exact text. Where the database adapter cannot do that itself (MySQL and Prisma), the server leaves other applications' rows out after reading them, which costs extra reads; give the `app` column a collation that compares exact bytes to avoid them.

Report ids are unique across the table, so an id that another application holds answers 409.

## Limits

A request body and a stored report may each hold 256 KiB; change this with `http.maxBodyBytes` and `maxPayloadSize`. Also set a request size limit in the framework that mounts the router: it may read the whole body before the router sees it.

In Express, `express.raw()` passes the body on unparsed, so the router checks `authorize` first and answers malformed JSON itself. `express.json()` would answer that before `authorize`. Express also answers a body over its own limit itself, with a stack trace unless `NODE_ENV` is `production` or your app has an error handler.

## What is stored

Reports are checked against the types this package exports. Fields the types do not name are kept. Before a report is stored:

- values under sensitive names, such as `password`, `token`, `apiKey` and `authorization`, become `[REDACTED]`;
- `Cookie`, `Set-Cookie` and other credential headers in `requestHeaders` and `responseHeaders` become `[REDACTED]`;
- URLs in fields named like `url` or `href` lose their user information and the values of sensitive query parameters;
- numbers that look like a payment card become `XXXX-XXXX-XXXX-XXXX`, also in the report `id`. Use the `id` from the answer.

Secrets in free text, such as a log line, are not found. An attachment's own `url` and `dataUrl` are kept as sent, because a presigned URL would stop working. The `url` must be `http:`, `https:` or a relative path without user information, and the `dataUrl` a `data:` URL.

`service.cleanup()` deletes reports received more than `retentionDays` (default 30) ago. Schedule it in your app.

The Python package `catchfn` serves the same routes from the same table.

## Upgrading from 0.0.3

- Pass `authorize`.
- 0.0.3 stored each report field in its own column. Add the columns that `getSchema()` lists. Rows without a `payload` are still read from their old columns, as they were stored: they are not redacted afterwards. Fill in `payload`, `app` and `tags` to filter them. New rows fill only the new columns, so drop or relax `NOT NULL` on the old ones, such as `title`.
