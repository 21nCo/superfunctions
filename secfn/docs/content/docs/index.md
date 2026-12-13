---
title: SecFn
description: Encrypted secrets, scoped retrieval, scanning, and security services.
---

SecFn stores application secrets encrypted in your own database and hands them to trusted processes. `@secfn/server` serves the admin and runtime routes and handles RBAC, service tokens, rate limiting and audit events. `@secfn/runtime` reads secrets with a service token. `@secfn/core` has the encryption and the secret scanner.

**Status:** early. `@secfn/server` is 0.0.4, `@secfn/core` 0.0.5 and `@secfn/runtime` 0.0.2 on npm. Expect breaking changes between releases. Use the scoped names: the unscoped `secfn` 0.0.2 on npm and `secfn` 0.0.1 on PyPI are early releases from before the current design and don't have this API. There is no current Python client. `@secfn/keys` is not published yet.

Start with [getting started](/docs/getting-started), then the [server](/docs/server), [scope](/docs/scope-and-permissions) and [runtime](/docs/runtime) guides. Apply [schema and migrations](/docs/migrations) before you use a real database.
