# @superfunctions/reviewfn-cli

Installs the `reviewfn` binary. The `reviewfn` package runs it as `npx reviewfn`, at the same version. Run it from a Git
worktree with Node.js 22 or newer.

## Commands

<!-- region:commands -->
```text
reviewfn --version
reviewfn init [--root PATH] [--panel]
reviewfn preflight --base REF --head REF [--issue ID] [--trusted-config-from-base]
reviewfn review --base REF --head REF [--pull-request N] [--issue ID] [--output DIR]
reviewfn panel --base REF --head REF [--since SHA] [--issue ID] [--pull-request N] [--panel FILE] [--output DIR] [--trusted-config-from-base] [--json]
reviewfn report [--panel] [--input FILE]
reviewfn publish --input report.json --repository OWNER/REPO --pull-request N --head SHA --profile NAME
reviewfn publish --input panel-report.json --repository OWNER/REPO --pull-request N --head SHA [--profile panel]
reviewfn render --input report.json
reviewfn evaluate --input evaluation.json
```

| Command | What it does |
| --- | --- |
| `init` | Writes `.reviewfn/config.json` and `.reviewfn/policy.json`; with `--panel`, a `.reviewfn/panel.json` template instead |
| `preflight` | Checks the change, context, harness and test environment without running a review |
| `review` | Reviews one change with one harness and writes the report |
| `panel` | Runs several harness slots over the same frozen change and combines their findings |
| `report` | Re-renders a stored report (`--panel` for a panel report) |
| `publish` | Publishes a report generated for a pull request (`--pull-request` with PR authentication) to it as one summary and a neutral check, in its own job with `GITHUB_TOKEN` |
| `render` | Renders a report JSON file as Markdown |
| `evaluate` | Scores frozen evaluation cases against observed outcomes (see [evaluation](../docs/evaluation.md)) |

Configuration and policy are loaded from `.reviewfn/`, and the panel policy from `.reviewfn/panel.json`. Review is
advisory by default. The Codex harness adapter is a direct dependency; the `claude-code` and `cli` adapters
(`@superfunctions/reviewfn-harness-claude-code`, `@superfunctions/reviewfn-harness-cli`) are optional and resolve once
installed next to the CLI.
<!-- endregion:commands -->

See [panel review](../docs/panel.md) for `reviewfn panel` and its exit codes.
