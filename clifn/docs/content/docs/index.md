---
title: CliFn
description: Build a Node.js CLI with JSON results, shell completion, update notices and per-app settings.
---

Start a TypeScript CLI with Commander and CliFn:

```sh
npm create @clifn@latest my-cli -- --yes
```

The starter includes a runnable command, tests, global output flags and a CI workflow. For an existing CLI, install `@clifn/core` and call it from your own parser. Your CLI still defines its commands and their behavior.

**Status:** pre-1.0. `@clifn/core` 0.13.1 and `@clifn/create` 0.1.1 are on npm; minor releases can change the API. Use the scoped names: the unscoped `clifn` packages on npm and PyPI belong to other projects. There is no Python version.

- [Getting started](getting-started) shows how to build the starter and add a command.
- [JSON output](json-output) and [terminal behavior](terminal) explain the contract for scripts and interactive users.
- [App directories](app-directories), [update checks](update-checks) and [shell completion](completion) cover common CLI features.
- [OpenAPI commands](openapi) shows how to generate Commander commands from an API contract.
- [Built with CliFn](built-with-clifn) links to CLIs that use it.
- [Public exports](reference/exports) lists the package and subpath imports.
