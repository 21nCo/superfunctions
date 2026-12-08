---
title: JSON output
description: Keep one result document on stdout and messages on stderr.
---

## Emit a document

Pass `{ mode: "json", jsonStyle: "document" }` to `runAction`, or use `resolveRunnerOptions({ json: true })`. The runner writes one document followed by a newline. Set `process.exitCode` from its return value.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { resolveRunnerOptions, runAction } from "@clifn/core";

let stdout = "";
let stderr = "";
const exitCode = await runAction(
  (_, ctx) => {
    ctx.output.info("Checking workspace");
    return { data: { count: 3 } };
  },
  undefined,
  {
    ...resolveRunnerOptions({ json: true }),
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
  },
);

assert.equal(exitCode, 0);
assert.equal(stdout, '{"ok":true,"data":{"count":3}}\n');
assert.match(stderr, /Checking workspace/);
```

A successful run has shape `{ ok: true, data, diagnostics? }`. The returned `data` takes precedence, including an explicit `null`. If it is `undefined` or omitted, the last value passed to `ctx.output.json(value)` supplies `data`. Without either value, `data` is `null`. A selected value that JSON omits, such as a function, a symbol or a `toJSON` result of `undefined`, also produces `data: null`. If serializing the selected value throws or exceeds the document budget, the runner emits a failure document.

A thrown failure has shape `{ ok: false, error: { code, message, details? }, diagnostics? }`. Return `exitCode` when your action completed and needs to report a status to the shell. A positive returned exit code can accompany `ok: true`. Throw a typed error to request an `ok: false` document.

Use `ctx.output` for logs, which go to stderr as JSON lines in document mode. Put data in the return value. Direct writes, including `console.log` and parser help, go around the runner. If a parser failure or `--help` or `--version` ends the command before its action, handle that in the parser adapter. The starter routes these exits through the same document writer, using `USAGE_ERROR` for parse failures and successful data for help and version.

Redaction covers the stdout document. The runner redacts sensitive keys in `data` and in error and diagnostic `details`. Stderr log lines from `ctx.output` print their messages and details as given. Keep sensitive values out of messages, paths and any details you send to stderr. The [diagnostics guide](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/output-and-diagnostics.md) covers building reports.

## Failure codes

Clients can branch on `error.code` and use `error.message` for display.

| Code | When it appears |
| --- | --- |
| A typed code, for example `CLIFN_MISSING_PROFILE` or your own `TARGET_NOT_FOUND` | The thrown value has a string `code` matching `^[A-Z][A-Z0-9_]{1,63}$`. This takes precedence over the message. |
| A code such as `CLIFN_CREDENTIAL_STORE_BUSY` | When there is no usable explicit code, a message consisting solely of `CLIFN_` followed by uppercase letters, digits or underscores is used as the code. The runner supplies a display message. |
| `CLIFN_RUNNER_FAILED` | A failure has no usable code, or the runner cannot prepare or serialize its result. |
| `USAGE_ERROR` | The starter's parser adapter rejected input, for example an unknown option or a missing argument. |

Thrown failures use a supplied integer `exitCode` from 1 to 125, otherwise 1. The compatibility default `{ mode: "json" }` still writes a series of JSON lines. Choose document mode for consumers that parse stdout as a single JSON value.
