---
title: CliFn
description: Add structured JSON output, terminal rules, app directories, update notices, and shell completion to Node.js CLIs.
---

CliFn is a toolkit for building Node.js command-line tools while keeping your own argument parser. Call it from your command actions for consistent text and JSON documents, color and non-interactive terminal detection, per-app config paths, npm update checks, and bash, zsh, or fish completion scripts. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You are building a Node.js CLI with Commander, cac, or `parseArgs` and want a uniform `--json` result contract on stdout with diagnostics on stderr.
- You need per-app config directories, credential storage, non-interactive checks, update notices, or shell completion.
- You want to generate Commander subcommands from an OpenAPI contract. Generating them from an MCP tool registry is not released yet.

## When not to use it

- You are looking for an argument parser to replace Commander or `parseArgs`. CliFn works alongside your parser.
- You need a Python CLI framework. CliFn is ESM TypeScript/Node.js only.

## Server pattern

CliFn does not follow [the common pattern](/docs/common-pattern). It is a Node.js CLI toolkit with no server and no database tables.

## Install

Use the scoped packages because the unscoped `clifn` package on npm belongs to another project:

```sh
npm install @clifn/core
```

To scaffold a new TypeScript CLI project instead, run `npm create @clifn@latest my-cli -- --yes`.

## Smallest example

Run an action with JSON output on stdout and a structured log line on stderr:

```js
import { resolveRunnerOptions, runAction } from "@clifn/core";

const exitCode = await runAction(
  ({ name }, ctx) => {
    ctx.output.info("Preparing greeting");
    return { data: { message: `Hello, ${name}!` } };
  },
  { name: "Ada" },
  resolveRunnerOptions({ json: true }),
);

process.exitCode = exitCode;
```

## What it works with

- Commander, cac, or Node.js `util.parseArgs` in Node.js 20 or newer.
- [ApiFn](/docs/functions/apifn) via `@clifn/core/openapi` to turn OpenAPI 3.1 operations into CLI commands.
- [McpFn](/docs/functions/mcpfn) through the `@clifn/core/mcp` adapter, to expose MCP tool registries on the command line. The adapter is unreleased: `@clifn/core` 0.14.0 does not export it.

## Full documentation

Read the [CliFn documentation](https://clifn.com/docs) for JSON output contracts, terminal precedence, completion, and OpenAPI/MCP command generation, or return to [Functions](/docs/functions).
