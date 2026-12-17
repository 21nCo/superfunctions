---
title: Terminal behavior
description: Resolve color, interactivity and CI behavior from global flags and streams.
---

Use `resolveTerminal` to inspect a terminal, or `resolveRunnerOptions` to turn parser flags into runner settings. Color follows this order:

1. A non-empty `NO_COLOR` disables color.
2. `FORCE_COLOR=0` or `false` disables color. `1`, `2`, `3` and `true` enable it. Other values are ignored.
3. `TERM=dumb` disables color.
4. Otherwise, color follows stderr's TTY status.

`resolveTerminal` considers a run interactive when stdin and stderr are TTYs, JSON mode is off, and `CI` is unset, empty, `0` or `false`. Redirecting stdout leaves an interactive stderr and stdin available.

`resolveRunnerOptions` applies explicit `color: true` or `false` to both streams. With automatic color and no environment override, text on stdout also requires a stdout TTY. For a parser that defaults a lone `--no-color` option to true, pass `color: flags.color === false ? false : "auto"`.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { resolveRunnerOptions } from "@clifn/core/terminal";

const options = resolveRunnerOptions({}, {
  env: {},
  streams: { stdin: { isTTY: true }, stdout: { isTTY: false }, stderr: { isTTY: true } },
});

assert.equal(options.color, false);
assert.equal(options.stderrColor, true);
assert.equal(options.nonInteractive, false);
```

Wire `--yes` to `yes` and `--non-interactive` to `nonInteractive`. Either sets `ctx.nonInteractive`, just as JSON mode does. Have your handler use a flag or a documented default when input is unavailable. [Prompts and JSON pipes](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/interaction-and-stdio.md) shows how to pass the decision to the prompt service.
