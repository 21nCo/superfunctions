---
title: Prompts and JSON stdio
description: Interactive input, terminal feedback, and machine-readable pipes.
---

`@clifn/core/prompt` exports the named, preconfigured `prompt` object and `createPrompt()` for an injected ask function. It supports `select`, `multiSelect`, `text`, and `confirm`. Use the runner's `nonInteractive` flag to decide whether your command should prompt or require flags; the prompt API itself does not infer that policy. Invalid answers throw `PromptInputError` (code `CLIFN_PROMPT_INPUT_ERROR`): `confirm` accepts only y, yes, n, or no; `select` and `multiSelect` accept a listed choice or its 1-based number and also throw for an empty choice list. When stdin ends before an answer, `confirm` returns false and the other prompts throw `PromptInputError`; an input error or Ctrl+C also throws it. On a pipe, a final answer without a trailing newline counts, and answers piped ahead are kept for the questions that follow.

In JSON mode this example uses a parsed `--target` value. It writes the selected target as one JSON document on stdout and logs the selection on stderr.

<!-- example -->
```ts
import { resolveRunnerOptions, runAction } from "@clifn/core";
import { createPrompt } from "@clifn/core/prompt";

process.exitCode = await runAction(async ({ targetFlag }, ctx) => {
  const prompt = createPrompt({ output: process.stderr, nonInteractive: ctx.nonInteractive });
  const targets = ["local", "staging"];
  const target = ctx.nonInteractive
    ? targets.find((choice) => choice === targetFlag)
    : await prompt.select("Target environment", targets);
  if (!target) throw new Error("--target must be one of local, staging in non-interactive mode");
  if (ctx.nonInteractive || (await prompt.confirm(`Continue with ${target}?`))) {
    ctx.output.success(`selected ${target}`);
    return { data: { target } };
  }
}, { targetFlag: "local" }, resolveRunnerOptions({ json: true }));
```

The default `prompt` still writes questions to stdout. Pass an output stream and the runner's `nonInteractive` flag to keep prompts off stdout and guard every prompt call. See [terminal behavior](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/terminal.md).

`@clifn/core/ui` retains the established `success`, `error`, `warn`, `info`, `spinner`, and `table` terminal helpers. For new CLI output policies, prefer the configurable `createOutput()` service described in [output and diagnostics](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/output-and-diagnostics.md).

`@clifn/core/stdio` exports `readJsonStdin<T>()` and `writeJsonStdout(value)`. The reader parses one JSON document from stdin and raises `InvalidJsonStdinError` (code `CLIFN_INVALID_STDIN_JSON`) on empty, malformed or oversized input, with a fixed message that never repeats the input. It reads at most `DEFAULT_MAX_STDIN_JSON_BYTES` (1 MiB) and stops reading as soon as the input passes the limit; pass `readJsonStdin(process.stdin, { maxBytes })` to change it. The writer emits one serialized JSON document followed by a newline. Both accept injected streams for testing. Keep progress and human messages off stdout when a command promises machine-readable output.
