# @superfunctions/reviewfn-core

Framework-independent ReviewFn contracts, policy, immutable identity, coordinator, report validation, repository Markdown context, artifact retention and rendering. It has no Superfunctions runtime dependency. The `reviewfn` package re-exports it: `import ... from "reviewfn"`.

## Usage

<!-- region:usage -->
The core holds everything the CLI is built from, for tools that read, check or render ReviewFn files and reports:

```ts
import { readFile } from "node:fs/promises";
import { renderMarkdownReport, validateConfig, validatePolicy, type ReviewReport } from "@superfunctions/reviewfn-core";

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
[report-schema.md](../docs/report-schema.md) and [panel-report-schema.md](../docs/panel-report-schema.md).
<!-- endregion:usage -->
