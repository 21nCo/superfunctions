# @catchfn/server

Server-side implementation for [CatchFn](../../typescript), enabling self-hosted bug reporting.

## Features

- 🪲 **Bug Storage** - Store and retrieve bug reports with full context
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
const { router } = catchFn.createServer({ database: db });

// 3. Mount in your app
const app = express();
app.use(express.json());
app.use('/api/catchfn', toExpress(router));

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

const catchFn = createCatchFnServer({ db });

app.use('/api/files', toExpress(fileFn.router));
app.use('/api/bugs', toExpress(catchFn.router));
```

## API Endpoints

- `POST /bugs` - Create a new bug report (`id`, `timestamp` in whole epoch milliseconds, `title` and `severity` are required)
- `GET /bugs` - List bugs
- `GET /bugs/:id` - Get bug details

## Access control

The routes have no authentication, tenant scoping or redaction of their own, and store report fields as sent. Mount them behind your app's own access check.
