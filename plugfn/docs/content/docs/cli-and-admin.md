---
title: CLI
description: Scaffold a project, add providers and diagnose a running setup.
---

`@plugfn/cli` supplies project initialization, provider scaffolding, and runtime diagnostics. Runtime commands discover only `plugfn.config.json` and can read explicitly selected JSON as data. For commands that need runtime methods, export your configured server as `plug` from a module of your own and select it with `--config ./plugfn.runtime.ts --trust-config`. The `plugfn.config.ts` that `init` writes exports the declaration and a `createPlug` factory, not a server. The flag allows the selected module to run code, including in scripts and CI. See the [CLI source guide](https://github.com/21nCo/superfunctions/blob/dev/plugfn/cli/README.md) for commands and examples.

`@plugfn/admin`, an admin adapter for managing connections from an operator console, is not published
on npm yet.
