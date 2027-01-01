---
title: SecFn
description: Encrypted secrets, scoped retrieval, scanning, and security services.
---

SecFn stores application secrets encrypted in your own database and hands them to trusted processes. `@secfn/server` serves the admin and runtime routes and handles RBAC, service tokens, rate limiting and audit events. `@secfn/runtime` reads secrets with a service token. `@secfn/core` has the encryption and the secret scanner.

From version 0.0.6, use `npx secfn --help` to explore the CLI or `npm install secfn` to use the core API from `secfn`.

SecFn is in early development. Expect breaking changes between releases. There is no current Python client. `@secfn/keys` is not published yet.

Start with [getting started](/docs/getting-started), then the [server](/docs/server), [scope](/docs/scope-and-permissions) and [runtime](/docs/runtime) guides. Apply [schema and migrations](/docs/migrations) before you use a real database.
