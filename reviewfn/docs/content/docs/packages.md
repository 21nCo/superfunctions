---
title: Packages
description: Choose the ReviewFn package for each integration layer.
---

| Package | Consumer responsibility |
| --- | --- |
| `@superfunctions/reviewfn-cli` | `reviewfn` binary for init (and `init --panel`), preflight, review, panel, render, report (and `report --panel`), publish, and evaluate. See the [panel reference](/docs/reference/panel) for `panel`. |
| `@superfunctions/reviewfn-core` | Versioned contracts, identity, policy, coordinator, validation, artifacts, and rendering. |
| `@superfunctions/reviewfn-harness-codex` | Supported Codex CLI capability checks, bounded execution, and structured output normalization. |
| `@superfunctions/reviewfn-context-composio` | Explicit-account Linear issue, comment, and document context snapshots. |
| `@superfunctions/reviewfn-github` | Exact Git source snapshots and idempotent advisory GitHub publication. |
| `@superfunctions/reviewfn-testing` | Fakes, fixtures, replay metrics, and evaluation comparison checks. |
| `@superfunctions/reviewfn-harness-claude-code` | Claude Code harness for panel slots. Install it next to the CLI to use `claude-code` slots. |
| `@superfunctions/reviewfn-harness-cli` | Generic harness for panel slots: any CLI that reads a prompt and writes JSON. Install it next to the CLI to use `cli` slots. |
| `reviewfn` | The unscoped package: `npx reviewfn` runs the CLI and `import ... from "reviewfn"` gives the core. |

Each package installs on its own, and all are at 0.1.3 on npm. The CLI depends on core, the Codex harness, the Composio context adapter, the GitHub package and the testing package. Import the lower-level packages when embedding ReviewFn in a trusted host, and preserve their identity, policy, and artifact boundaries. The [source package list](https://github.com/21nCo/superfunctions/tree/dev/reviewfn) is the current implementation map.
