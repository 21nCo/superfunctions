---
title: Getting started
description: Generate a TypeScript CLI and add your first command.
---

## Create and run the starter

Use Node.js 20 or later. The starter creates an ESM project with Commander, TypeScript and Vitest.

```sh
npm create @clifn@latest my-cli -- --yes
cd my-cli
npm install
npm run build
node dist/cli.js hello Ada
node dist/cli.js hello Ada --json
npm test
```

The JSON invocation prints one line to stdout:

```json
{"ok":true,"data":{"message":"Hello, Ada!"}}
```

Omit `-- --yes` to answer the starter's prompts in an interactive terminal. The starter prints its next steps and expects a new or empty directory. Run `npm link` to use the installed command name, `my-cli`, in the guides below.

## Add a command

Use `src/commands/hello.ts` as a template. Put the action in `src/commands/`, register it in `src/cli.ts` and call the starter's `run` helper from Commander's action callback. Use `ctx.output` for human messages and return `{ data: ... }` for JSON. Rebuild and exercise both modes. Extend `test/cli.test.ts` to run the built command and inspect its stdout and exit code.

The starter also includes:

- `my-cli config set theme dark` and `my-cli config get theme`, which use the [per-app settings store](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/app-directories.md).
- `my-cli completion bash`, `my-cli completion zsh` and `my-cli completion fish`, with [install steps](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/completion.md).
- An [npm update check](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/update-checks.md) enabled by default for command actions. The starter skips it for `completion`, and the check skips JSON mode, CI and non-interactive sessions. Set `NO_UPDATE_NOTIFIER=1` or `MY_CLI_NO_UPDATE_CHECK=1` to disable it.

## Add cliFn to an existing CLI

```sh
npm install @clifn/core
```

Pass the flags from your parser into `resolveRunnerOptions` and call `runAction` with the handler and its parsed input. The [CLI builder guide](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/cli-builder.md) shows this with Node's built-in parser.
