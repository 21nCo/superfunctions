---
title: cliFn documentation
description: Build a Node.js CLI with JSON results, shell completion, update notices and per-app settings.
---

Start a TypeScript CLI with Commander and cliFn:

```sh
npm create @clifn@latest my-cli -- --yes
```

The starter includes a runnable command, tests, global output flags and a CI workflow. For an existing CLI, install `@clifn/core` and call it from your own parser. Your CLI still defines its commands and their behavior.

- [Getting started](/docs/getting-started) shows how to build the starter and add a command.
- [JSON output](/docs/json-output) and [terminal behavior](/docs/terminal) explain the contract for scripts and interactive users.
- [App directories](/docs/app-directories), [update checks](/docs/update-checks) and [shell completion](/docs/completion) cover common CLI features.
- [OpenAPI commands](/docs/openapi) shows how to generate Commander commands from an API contract.
- [Built with cliFn](/docs/built-with-clifn) links to production CLI source.
- [Public exports](/docs/reference/exports) lists the package and subpath imports.
