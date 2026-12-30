---
title: Getting started
description: Run your first Superfunction with AuthFn and an in-memory database.
---

Start with one task. This guide runs AuthFn's session endpoint in a new Node.js project. It uses an in-memory database, so you can make your first request before setting up a database or a sign-in provider.

## Install AuthFn

Use Node.js 22 or newer. In an empty directory, run:

```sh
npm init -y
npm install authfn@0.13.1 @superfunctions/db@0.3.4
```

## Make a request

Save this as `auth.mjs`:

```js
import { authfn } from "authfn";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const app = authfn({ namespace: "authfn", plugins: [] });
const auth = app.createServer({ database: memoryAdapter({ debug: false }) });

const request = new Request("http://localhost/auth/session");
const response = await auth.router.handler(request);
console.log(response.status, await response.text());
```

Run it with Node:

```sh
node auth.mjs
```

Expect HTTP 200 and a `data.session` value of `null` because the request has no session cookie. This calls the same router you can mount in an API server. The in-memory adapter drops its data when the process exits, and the empty plugin list leaves sign-in methods disabled.

## Take the next step

- See how to configure a database and mount the router in your framework. [AuthFn docs](https://authfn.com/docs)
- Learn why the example declares the app before it supplies the database. [The common pattern](/docs/common-pattern)
- Find a function for another job or start from a shared package. [Choosing](/docs/choosing)
