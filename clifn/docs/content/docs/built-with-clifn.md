---
title: Built with cliFn
description: See how production CLIs use cliFn with their existing parsers and commands.
---

| CLI | What it uses |
| --- | --- |
| extfn | Wraps extension commands with `runAction`. Its build action uses shared diagnostics, environment reading and the runner's subprocess service. [Entry point](https://github.com/21nCo/superfunctions/blob/dev/extfn/cli/src/index.ts), [build command](https://github.com/21nCo/superfunctions/blob/dev/extfn/cli/src/commands/build.ts) |
| plugfn | Uses `loadConfig` to read local config files and `createOutput` to switch between text and JSON for runtime commands. [Config loader](https://github.com/21nCo/superfunctions/blob/dev/plugfn/cli/src/utils/load-config-file.ts), [runtime commands](https://github.com/21nCo/superfunctions/blob/dev/plugfn/cli/src/commands/runtime.ts) |
| mailfn | Uses `runAction` for shared output and exit handling around mail commands. [Entry point](https://github.com/21nCo/superfunctions/blob/dev/mailfn/cli/src/index.ts) |
| devfn | Uses `createOutput` to report results, `createScaffold` to write fixtures and `redactValue` to protect sensitive fields. [Entry point](https://github.com/21nCo/superfunctions/blob/dev/devfn/cli/src/index.ts) |

## Adoption boundary

cliFn owns reusable action execution, output, config discovery, environment reading, diagnostics, subprocesses and deterministic scaffolding. Each CLI defines its command graph, validation, deployment or packaging workflow and product-specific reports.

## Representative adoption notes

These integrations illustrate where the shared APIs fit.

- [Superfunctions CLI config loading](https://github.com/21nCo/superfunctions/blob/dev/packages/cli/src/utils/load-library-config.ts) and its [path fallback](https://github.com/21nCo/superfunctions/blob/dev/packages/cli/src/utils/config.ts) are candidates for `config-loader`. Library schema and config semantics belong to Superfunctions.
- [apifn](https://github.com/21nCo/superfunctions/blob/dev/apifn/cli/src/index.ts) can keep cac and use cliFn for action execution, [config discovery](https://github.com/21nCo/superfunctions/blob/dev/apifn/cli/src/config.ts) and [output](https://github.com/21nCo/superfunctions/blob/dev/apifn/cli/src/utils/output.ts). Its OpenAPI generation, diff, mock and collection rules stay with apifn.
- [hostfn](https://github.com/21nCo/superfunctions/blob/dev/hostfn/cli/src/index.ts) can keep Commander and share action execution, [log formatting](https://github.com/21nCo/superfunctions/blob/dev/hostfn/cli/src/utils/logger.ts) and subprocess handling. It owns deployment, SSH orchestration and runtime adapters.
- [plugfn test reporting](https://github.com/21nCo/superfunctions/blob/dev/plugfn/cli/src/commands/test.ts) can use shared diagnostic formatting. Provider diagnostics, webhook fixtures and integration data shapes are plugfn concerns.

### extfn adoption contract

Use the shared runner, output, diagnostics, config loader, environment readers, subprocess and scaffold APIs for generic CLI concerns as extfn needs them. Keep its parser and extension-specific formatters local, along with Vite orchestration, browser launching, archive layout, manifest scans, plugin wiring and target validation. Add any missing generic capability to cliFn first so other CLIs can use it.
