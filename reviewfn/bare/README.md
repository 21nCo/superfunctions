# reviewfn

ReviewFn is a portable, evidence-backed pull-request reviewer. It captures an immutable base/head change, freezes authoritative issue and repository context, runs approved tests in a disposable checkout, asks a compatible review harness for structured assessments, validates every source/evidence/code reference, and publishes one current-head advisory summary.

The first release is deliberately advisory. It cannot edit code, push, merge, or treat a completed model invocation as proof that the requested behavior is complete.

## Install

```bash
npx reviewfn help        # run the CLI without installing anything
npm install reviewfn     # the library: import ... from "reviewfn"
```

The `reviewfn` command runs the ReviewFn CLI at exactly this package's version: the copy installed in the repository
when there is one, or else one npm fetches the first time, as `npx` would. Installing `reviewfn` as a library installs
only the core, not the CLI.

## Quick start

Requires Node.js 22 or newer, Git, a supported Codex CLI installation, and Docker with the pinned test image (see
[security](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/security.md)): `preflight` checks the execution environment even when the policy lists no tests. The
configuration `init` writes reads the model credential from `CODEX_API_KEY` (`inference.credentialEnv` in
`.reviewfn/config.json`), so set it, or change that setting, before the first run.

```sh
npx reviewfn init
npx reviewfn preflight --base origin/main --head HEAD --issue ENG-123
npx reviewfn review --base origin/main --head HEAD --issue ENG-123
```

`npx reviewfn` runs `@superfunctions/reviewfn-cli` at the `reviewfn` package's own version: a copy installed in the
repository when it is that version, or else one npm fetches. To pin the version in the repository, install the front
door at that version (`npm install --save-dev reviewfn@<version>`).

Publishing to a pull request is a separate step: generate the report for that pull request (`--pull-request N`) with
the PR authentication described in [GitHub setup](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/github-action.md), then run `reviewfn publish` in its own job
with `GITHUB_TOKEN`.

Reports are written to `.reviewfn/output/report.json` and `.reviewfn/output/report.md`, with content-addressed evidence under `.reviewfn/output/artifacts` (`--output` moves all three). `reviewfn panel` keeps its evidence under `.reviewfn/artifacts`. Add `.reviewfn/output` and `.reviewfn/artifacts` to the consumer repository's ignore rules.

For a connection-free setup, retain only the `repository-markdown` context adapter. For Linear, add `composio-linear` with an explicit `account`, `expectedWorkspace`, and `issue`. ReviewFn never embeds a personal connected-account ID.

## Commands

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
| `evaluate` | Scores frozen evaluation cases against observed outcomes (see [evaluation](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/evaluation.md)) |

Configuration and policy are loaded from `.reviewfn/`, and the panel policy from `.reviewfn/panel.json`. Review is
advisory by default. The Codex harness adapter is a direct dependency; the `claude-code` and `cli` adapters
(`@superfunctions/reviewfn-harness-claude-code`, `@superfunctions/reviewfn-harness-cli`) are optional and resolve once
installed next to the CLI.

## Panel review

`reviewfn panel` runs several harness slots over the same frozen change and combines their findings into one panel report. It uses the `config.json` and `policy.json` that `reviewfn init` writes, so run that first; `reviewfn init --panel` then adds a `.reviewfn/panel.json` template. Set each slot's `harness.version` to the exact version the harness reports (for Codex, the output of `codex --version`): a slot that reports another version never counts.

```sh
npx reviewfn init --panel
npx reviewfn panel --base origin/main --head HEAD --issue ENG-123
npx reviewfn report --panel
```

The run writes `.reviewfn/output/panel-report.json` and `.reviewfn/output/panel-report.md`, with its evidence under `.reviewfn/artifacts`. Harness adapters resolve only from a fixed table (`codex`, `claude-code`, `cli`). The Codex adapter ships as a direct dependency of the CLI; the `claude-code` and `cli` adapters (`@superfunctions/reviewfn-harness-claude-code`, `@superfunctions/reviewfn-harness-cli`) are optional and resolve once installed next to the CLI. A slot whose adapter package is missing fails preflight with `REVIEWFN_HARNESS_NOT_INSTALLED`. The exit code is 0 for complete coverage, 2 for incomplete coverage or an unmet quorum, 3 for a failed preflight, 4 for a canceled run and 1 for any other error. The verdict never changes it. See [panel review](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/panel.md).

## Library

The core holds everything the CLI is built from, for tools that read, check or render ReviewFn files and reports:

```ts
import { readFile } from "node:fs/promises";
import { renderMarkdownReport, validateConfig, validatePolicy, type ReviewReport } from "reviewfn";

// Parse and check a repository's configuration and policy (throws on invalid input).
const config = validateConfig(JSON.parse(await readFile(".reviewfn/config.json", "utf8")));
const policy = validatePolicy(JSON.parse(await readFile(".reviewfn/policy.json", "utf8")));

// Render a stored report as Markdown.
const report = JSON.parse(await readFile(".reviewfn/output/report.json", "utf8")) as ReviewReport;
console.log(renderMarkdownReport(report));
```

It also exports `DEFAULT_CONFIG` and `DEFAULT_POLICY`, `validateReport` (checks every source, evidence and code
reference of a report against its policy), `ReviewCoordinator` (runs a review with the source control, context,
execution, harness, artifact and publisher adapters you supply), the panel types, validation and
`renderPanelMarkdownReport`, and the report and harness-output JSON schemas. The report contracts are in
[report-schema.md](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/report-schema.md) and [panel-report-schema.md](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/panel-report-schema.md).

## Guarantees

- Run identity records base, head, merge-base, diff, context, policy, prompt, harness, model and budget provenance.
- Every requirement must resolve to exactly one assessment.
- Incomplete context, quota, timeout, malformed output, cancellation and stale heads cannot produce or publish a passing review.
- Repository tests receive no model, context, or GitHub publishing credentials.
- A PR that changes auto-loaded agent instruction/configuration paths is rejected before inference.
- GitHub publication maintains one profile summary and idempotently updates the same run's check.
- Advisory output uses a neutral GitHub check; gating remains a separately authorized, calibrated policy.

## Documentation

- [Configuration](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/configuration.md)
- [Security](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/security.md), including the pinned test image and credential isolation
- [GitHub setup](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/github-action.md): identity checks, concurrency, retries and permissions for a publishing job
- [Report contract](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/report-schema.md) and [panel report contract](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/panel-report-schema.md)
- [Panel review](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/panel.md) and [evaluation](https://github.com/21nCo/superfunctions/blob/dev/reviewfn/docs/evaluation.md)

## Packages

`reviewfn` is the front door; each scoped package installs one part.

| Package | What it is |
| --- | --- |
| `reviewfn` | The core as `import "reviewfn"`, and the `reviewfn` command |
| `@superfunctions/reviewfn-core` | Contracts, identity, policy, orchestration, validation, artifacts and rendering; `reviewfn` re-exports it at the same version |
| `@superfunctions/reviewfn-cli` | The command line that `npx reviewfn` runs, at the same version |
| `@superfunctions/reviewfn-harness-codex` | Codex CLI capability checks, bounded execution, JSONL normalization and structured output |
| `@superfunctions/reviewfn-harness-claude-code`, `@superfunctions/reviewfn-harness-cli` | Optional harness adapters for `claude-code` and generic CLI panel slots |
| `@superfunctions/reviewfn-context-composio` | Explicit-account Linear issue, comment and document snapshots through the Composio CLI |
| `@superfunctions/reviewfn-github` | Exact Git snapshots and idempotent GitHub summary and check publication |
| `@superfunctions/reviewfn-testing` | Fake adapters, deterministic fixtures, replay metrics and comparison-confound reporting |
