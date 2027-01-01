---
title: Super Console
description: A self-hosted operator console whose modules come from the functions you install.
---

**Alpha. Available as a source build only.** The npm package named `superconsole` belongs to a different project. Build Super Console from the public Superfunctions repository. [Source and installation guide](https://github.com/21nCo/superfunctions/tree/dev/superconsole#readme)

## What it does

Super Console is a self-hosted operator shell. Your installation declares which modules operators can use. The adapters you supply describe each module's resources, operations and navigation. The console uses those declarations to render resource pages and dispatch authorized operations to the function that owns them.

An installation can run an empty shell or enable selected adapters. The same administration contracts also support REST and OpenAPI, a TypeScript admin client, and McpFn tools. Operations use the installation's authorization, redaction and safety controls across these surfaces.

## What you supply

| Service | Your installation provides |
| --- | --- |
| Sign-in | An operator authentication provider and a way to resolve the signed-in operator and their scope. |
| Policy | Rules for entering the shell and for allowing each administrative operation in the requested scope. |
| Audit log | A durable, append-only audit sink for operations that require audit. |
| Idempotency store | Durable, atomic storage that lets eligible operations be retried safely. |
| Confirmations | A service that issues and verifies confirmations bound to the operator, scope, operation and input. |

Also supply your function adapters and list the modules you want enabled. Super Console checks that enabled operations have the services their safety requirements call for. [Administrative contracts](https://github.com/21nCo/superfunctions/tree/dev/packages/admin#readme)
