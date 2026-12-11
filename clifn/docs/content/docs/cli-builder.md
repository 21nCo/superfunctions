---
title: Build a CLI
description: Wire any parser to the shared action runner and preserve command ownership.
---

`runAction(action, options, runnerOptions)` executes a parsed action and returns a numeric exit code. Pass the parser's resolved options to it; keep command names, flags, validation, and help text in your CLI package. Parser packages remain consumer dependencies.

```ts
import { parseArgs } from "node:util";
import { resolveRunnerOptions, runAction } from "@clifn/core";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string" },
    json: { type: "boolean" },
  },
});

if (positionals[0] === "greet") {
  process.exitCode = await runAction(
    ({ name }, ctx) => {
      if (ctx.output.mode !== "json") ctx.output.info(`Hello, ${name}!`);
      return { data: { greeting: `Hello, ${name}!` } };
    },
    { name: values.name ?? "world" },
    resolveRunnerOptions({ json: values.json }),
  );
}
```

In text mode, emit user-facing messages with `ctx.output`. With `resolveRunnerOptions({ json: true })`, returned `data` goes into a single [JSON result document](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/json-output.md). Use `onDiagnostics` or the action's output service when your text mode needs to show diagnostics. The runner's `exec` and `scaffold` services inherit its working directory, and `exec` also inherits its environment.

Return an `exitCode` to tell the shell about a handled result. The runner normalizes a negative or invalid returned exit code to zero. In document mode, throw a typed error to produce `ok: false`. The JSON guide describes failure codes and how to handle parse errors before an action starts.

For Commander and cac, use the parser's command tree to [generate shell completions](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/completion.md). The [starter's Commander entry point](https://github.com/21nCo/superfunctions/blob/dev/clifn/create/template/src/cli.ts) shows how to pass global options, handle early exits and skip update checks for shell completion.
