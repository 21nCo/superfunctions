---
title: Built with CliFn
description: See how other CLIs use CliFn with their existing parsers and commands.
---

| CLI | What it uses |
| --- | --- |
| extfn | Wraps extension commands with `runAction`. Its build action uses shared diagnostics, environment reading and the runner's subprocess service. [Entry point](https://github.com/21nCo/superfunctions/blob/dev/extfn/cli/src/index.ts), [build command](https://github.com/21nCo/superfunctions/blob/dev/extfn/cli/src/commands/build.ts) |
| plugfn | Uses `loadConfig` to read local config files and `createOutput` to switch between text and JSON for runtime commands. [Config loader](https://github.com/21nCo/superfunctions/blob/dev/plugfn/cli/src/utils/load-config-file.ts), [runtime commands](https://github.com/21nCo/superfunctions/blob/dev/plugfn/cli/src/commands/runtime.ts) |
| mailfn | Uses `runAction` for shared output and exit handling around mail commands. [Entry point](https://github.com/21nCo/superfunctions/blob/dev/mailfn/cli/src/index.ts) |
| devfn | Uses `createOutput` to report results, `createScaffold` to write fixtures and `redactValue` to protect sensitive fields. [Entry point](https://github.com/21nCo/superfunctions/blob/dev/devfn/cli/src/index.ts) |

## What stays in your CLI

CliFn handles action execution, output, config discovery, environment reading, diagnostics, subprocesses and scaffolding. Each of these CLIs keeps its own command tree, validation, workflows and reports.
