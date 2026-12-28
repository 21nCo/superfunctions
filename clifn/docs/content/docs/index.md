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

- [Getting started](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/getting-started.md) shows how to build the starter and add a command.
- [JSON output](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/json-output.md) and [terminal behavior](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/terminal.md) explain the contract for scripts and interactive users.
- [App directories](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/app-directories.md), [update checks](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/update-checks.md) and [shell completion](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/completion.md) cover common CLI features.
- [OpenAPI commands](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/openapi.md) shows how to generate Commander commands from an API contract.
- [MCP tool commands](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/mcp.md) shows how to generate Commander commands from an MCP tool registry.
- [Built with CliFn](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/built-with-clifn.md) links to CLIs that use it.
- [Public exports](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/reference/exports.md) lists the package and subpath imports.
