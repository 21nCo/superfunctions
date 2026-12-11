---
title: CLI
description: Scaffold a project, add providers and diagnose a running setup.
---

`@plugfn/cli` supplies project initialization, provider scaffolding, and runtime diagnostics. Runtime commands discover only `plugfn.config.json` and can read explicitly selected JSON as data. For commands that need runtime methods, select a trusted config module with `--config ./plugfn.config.ts --trust-config`. The flag allows the selected module to run code, including in scripts and CI. See the [CLI source guide](https://github.com/21nCo/superfunctions/blob/dev/plugfn/cli/README.md) for commands and examples.

`@plugfn/admin`, an admin adapter for managing connections from an operator console, is not published
on npm yet.
