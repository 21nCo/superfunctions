---
title: CLI and administration
description: Use local diagnostics and a scoped admin adapter.
---

`@plugfn/cli` supplies project initialization, provider scaffolding, and runtime diagnostics. Runtime commands discover only `plugfn.config.json` and can read explicitly selected JSON as data. For commands that need runtime methods, select a trusted config module with `--config ./plugfn.config.ts --trust-config`. The flag allows the selected module to run code, including in scripts and CI. See the [CLI source guide](https://github.com/21nCo/superfunctions/blob/dev/plugfn/cli/README.md) for commands and examples.

`@plugfn/admin` exposes a function-owned Super Console capability and adapter through a project-owned public PlugFn facade. The host maps admin context to PlugFn identity and supplies project scope, authorization, audit, and high-assurance confirmation for destructive actions. The [admin guide](https://github.com/21nCo/super-functions/blob/dev/plugfn/admin/README.md) lists supported actions and deliberately absent ones.
