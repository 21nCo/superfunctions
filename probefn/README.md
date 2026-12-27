# probefn

Probefn is the Superfunctions browser evidence function for coding agents and humans who need to:

- drive local web apps through Playwright-backed automation
- inspect runtime evidence instead of guessing root causes
- review design quality and responsive behavior
- detect and explain visual regressions
- persist reusable local auth profiles

## Validation dependency compatibility

Probe packages require Zod 4.6.6 or newer. Configuration defaults are parsed
before use, including nested deterministic settings and named dev-server entries.
MCP argument schemas remain strict; missing required fields retain their structured
error code and message, and invalid raw inputs are not included in error details.
Consumers extending exported Zod schema helpers must use Zod 4 types. No Zod 3
compatibility entry point is used by the runtime.

## Local-First Guarantees

Core operation does not require a hosted Probefn service. Session orchestration, artifacts, design audits, baseline storage, report export, and auth profiles all live in the repository workspace.

## Workspace commands

ProbeFn uses the root Superfunctions npm lock and Turbo graph. The `@probefn/workspace`
workspace owns integration tests and their cross-package development dependencies;
private runtime packages keep an acyclic production dependency graph. Run
`npx turbo run test typecheck --filter=@probefn/workspace` from the repository root, or
`npm test --workspace=@probefn/workspace -- packages/contracts/test` for a focused suite.
The MCP dependency must be built first (`npm run build --workspace=@mcpfn/core`)
when invoking tests directly instead of through Turbo. Install the matching
browser using `npm exec --workspace=@probefn/workspace -- playwright install chromium`.
Private runtime packages expose compiled ESM and declarations from `dist`. They
remain private; local distribution does not imply public npm publication or full
browser support. Build the closure before running commands directly.

## Quick Start

```bash
npm ci # from the Superfunctions repository root
npx turbo run build --filter=@probefn/workspace...
npm exec --workspace=@probefn/workspace -- playwright install chromium
npm run test:vectors --workspace=@probefn/workspace
npm run --silent probefn --workspace=@probefn/workspace -- session start --config test/fixtures/vite-healthy/probefn.config.ts --mode mixed --browser chromium --json
npm run --silent probefn --workspace=@probefn/workspace -- checkpoint create --session sess_healthy --name landing --json
npm run --silent probefn --workspace=@probefn/workspace -- audit design --session sess_healthy --checkpoint chk_landing --json
```

## Docs

- [Getting Started](docs/getting-started.md)
- [Agent Consumption](docs/agent-consumption.md)
- [Artifacts](docs/artifacts.md)
- [Baselines](docs/baselines.md)
- [macOS app flows](docs/macos-flows.md)

## Key Commands

```bash
npm run --silent probefn --workspace=@probefn/workspace -- session start --config test/fixtures/vite-healthy/probefn.config.ts --mode mixed --browser chromium --json
npm run --silent probefn --workspace=@probefn/workspace -- page find --session sess_healthy --query "Save button" --json
npm run --silent probefn --workspace=@probefn/workspace -- checkpoint create --session sess_healthy --name landing --include-trace --include-styles --json
npm run --silent probefn --workspace=@probefn/workspace -- report export --session sess_healthy --format json
npm run --silent probefn --workspace=@probefn/workspace -- run flow --session sess_console_error --file test/fixtures/vite-console-error/flows/trigger-error.yaml --json
npm run --silent probefn --workspace=@probefn/workspace -- auth profile save --session sess_auth --profile customer-admin --json
npm run --silent probefn --workspace=@probefn/workspace -- mcp serve --stdio
```

## Paginated MCP event reads

`probefn_page_get_console`, `probefn_page_get_network`, and
`probefn_page_get_page_errors` accept `{sessionId, limit?, cursor?}`. The default
is 100 events; `limit` accepts 1–1000. Each successful data object contains
`events`, parallel `provenance` entries (`relativePath`, physical `lineNumber`),
and `nextCursor`. Preserve the session/tool and pass `nextCursor` as `cursor`
until it is null, including after short pages. A full final page can require an
extra empty terminal request. Event payloads retain their original JSON shape.

Serialized page data, including provenance, field names and cursor, is capped at
1 MiB; MCP's text and structured envelopes duplicate this bounded data and add
formatting overhead. A single event that cannot fit returns
`E_STORAGE_CAP_EXCEEDED` rather than truncation. Missing/corrupt rollover segments
fail explicitly. Count/byte boundaries never skip an unreturned event.

Cursors are authenticated, sink/repository-bound and process-local. A process
restart invalidates them; restart traversal without a cursor. Reads assume
append-only sink files, not a retained snapshot: later pages can include later
appends. Inode/size/mtime and the last emitted record's hash detect replacement,
shrinkage, same-size edits and changes at the resume record. They do not certify
all earlier bytes against edits combined with growth. Do not modify historical
segments during traversal. Extending a previously unterminated final record
invalidates its cursor. Earlier segment contents are not reparsed per page;
directory discovery still validates the complete numeric rollover sequence.

The legacy array collector and final report document retain output-sized memory;
this change bounds the three MCP event tools only.

### Checkpoint redaction

Checkpoint capture masks recognized form values and credential text before
writing the DOM, accessibility, layout, and style files. The browser source
identifies sensitive controls in the same evaluation that captures the
accessibility tree. It masks each control's rendered value even if the page
changes it after capture. Values of at least eight characters can also be
masked in surrounding snapshot text, including percent-encoded copies in URLs.
Values of four to seven characters are masked where they make up a whole text
field, name or label. Layout and styles exclude sensitive
textarea content and mask label rows that match a sensitive control's value at
capture time, before deriving text, names, and IDs. The DOM scan bounds
`noscript` fallback and other HTML text elements at their serialized end tags.
It inspects literal markup within those bounds for sensitive form controls,
including children inserted through the DOM. A form control cut off by the
end tag is masked after its tag name. Literal markup in a sensitive HTML
textarea body can hide its actual end tag, so capture fails before writing
artifacts. Escaped text in a sensitive textarea is masked. Layout and styles
omit `noscript` fallback markup when the browser holds it as inert text.
Credential values found across DOM text nodes are also masked in the text
derived from those nodes in accessibility, layout, and style files.

Custom sources return DOM markup as a string or as `{ html: string }`. When
the markup contains sensitive controls with potentially visible values or
sensitive controls inside serialized text elements, the source must return
a `CapturedCheckpointAccessibility` with its control-level
redactions already applied and register its layout and optional styles with
`recordCheckpointMetadataRedactions` after masking their control values.
Accessibility snapshots use Playwright's single-line YAML rows. Sources without
sensitive controls can return those rows as a string or `{ snapshot: string }`.
Invalid snapshot shapes, missing capture-time redaction, and property names
that match recognized credential patterns cause capture to fail before writing
artifacts. A property name that matches a propagated long credential also causes
capture to fail unless it is a fixed ProbeFn snapshot key.

The manifest records a `redactionCount` for substitutions in each captured
text artifact and a total for the checkpoint. JSON reports preserve ProbeFn
session and run identifiers.

### Artifact-only report export

For large event histories, request an artifact-only response:

```bash
npm run --silent probefn --workspace=@probefn/workspace -- report export --session SESSION_ID --format json --artifact-only --json
```

The MCP `probefn_report_export` tool accepts `artifactOnly: true` with either
`json` or `markdown`. TypeScript callers can use
`SessionManager.exportReportArtifact({ sessionId, format })` or
`ReportService.exportReportArtifact({ session, format })`.

This mode writes the complete report and returns its path, trace reference and
inclusion metadata instead of embedding the event index in the response. JSON
values, event order and provenance, auth-profile exclusion, redaction and
correlation results are preserved; JSON whitespace/property order may differ.
Markdown output is unchanged. Output is prepared in a temporary file and renamed
only after successful completion. Failed reads or byte-cap failures preserve an
existing report and remove the temporary output.

Event history is processed incrementally with awaited writes and at most six
correlation witnesses. Memory still depends on individual record size,
run/checkpoint/regression metadata, checkpoint audit bundles, and segment enumeration. The existing
full-return APIs and default CLI/MCP behavior continue to retain output-sized
memory. Run artifacts now use durable per-run retained-volume accounting; see
[artifact quotas](docs/artifacts.md#durable-run-quotas). Report input still is not
an immutable snapshot across concurrent sink mutations.

Run `npm run test:report-streaming --workspace=@probefn/workspace` for the actual
160,000-event export acceptance under a 64 MiB V8 heap. It verifies every exported
event and removes its disposable input/output directory.


## Runtime compatibility

Probe requires **Node.js 22.13.0 or newer**. Its artifact quota coordinator uses
built-in `node:sqlite`; this replaces the previous 22.0 minimum without adding a
native package dependency. Use the same supported Node runtime on the PATH of
CLI/MCP subprocesses. Node 22 emits an experimental SQLite warning on stderr.

## Published package

`@probefn/cli` (`probefn/bare`) is the one package published to npm: the CLI and the MCP server, with the private
runtime packages bundled into `dist/bin.js` by `npm run build --workspace=probefn/bare`. npm refused the unscoped name
`probefn` as too similar to an existing package, so ProbeFn has no bare package and publishes under its scope only. The
private workspace the CLI is built from (`apps/cli`) is `@probefn/cli-app`. The release entry is `probefn-cli` in
`release-packages.json`, so the tag `probefn-cli-v<version>` releases it through `publish-tag.yml`. Its command is
`probefn`: `npx @probefn/cli` runs it without installing, and `npx probefn` runs it in a project that installed the
package. Playwright is a dependency but browsers are not downloaded on install; the package README says to run
`npx @probefn/cli browsers install`. `npm run verify:install --workspace=probefn/bare` packs it, installs the tarball in a clean
project, runs `probefn --help`, lists the MCP tools and checks the tarball and the production audit.

## Private installed distribution

Build the CLI closure from the root monorepo on Node >=22.13:

```sh
npx turbo run build --filter=@probefn/cli-app
node probefn/scripts/verify-distribution.mjs
```

The acceptance script packs the complete runtime workspace closure, installs its
tarballs in an isolated consumer with normal npm resolution, and exercises the
installed executable, MCP stdio, and TypeScript declarations.
Set `PROBEFN_NPM_CLI` to an npm CLI JavaScript entry point when selecting a
particular installed npm version. It removes its owned consumer after completion;
it neither publishes packages nor installs browser binaries. Production audit
results are checked separately and must report zero vulnerabilities.

An internal distributor must provide all ten `@probefn` runtime packages plus
`@mcpfn/core` together. Each package's
`npm pack` contains compiled JavaScript and declarations, excluding source/tests.
Private ProbeFn runtime dependencies are pinned to their matching local versions;
installing only a CLI tarball cannot fetch unpublished private dependencies.
Consumers installing the tarball closure can run `./node_modules/.bin/probefn`
from their project directory; `probefn mcp serve --stdio` starts the same MCP tools.
Config and artifact paths default to that working directory, never the package
installation directory. Programmatic CLI/MCP callers may explicitly set `repoRoot`.

The installed fixture initializes a real scoped session and exports its persisted
report through CLI and MCP. It does not launch a browser or certify every
operator workflow. Browser matrices, full original vector coverage and total
physical disk accounting (including SQLite/opaque scratch) remain separate gates.

For an installed local browser workflow, add `--browser` to the distribution
verification command. A compatible cached Playwright engine is required. Set
`PROBEFN_PLAYWRIGHT_VERSION` to explicitly select an installed-consumer Playwright
version within the package's supported range; this does not download a browser.
The fixture spawns and stops its own loopback app, exercises MCP browser actions
and checkpoints, and verifies the resulting artifacts and installed CLI report.

`ArtifactStore` also accepts `caps.maxAccountingDatabaseBytes` (default 16 MiB,
minimum 64 KiB) for its shared SQLite accounting database. The persisted minimum
cannot be raised by a later writer, and SQLite refuses page growth beyond it.
This is separate from the per-run artifact byte cap; it excludes active rollback
journal overhead and browser scratch, so it is not an aggregate physical disk
quota.

Config files can set `storageCaps.maxArtifactBytes`, `maxEventsPerSink`, and
`maxAccountingDatabaseBytes`. Artifact and event limits persist per run across
CLI/MCP processes; later explicit limits can tighten but cannot raise them.
Defaults apply to new policies, so previously configured values above defaults
remain effective. The accounting limit is shared by the artifact root.

For a stricter checkpoint allowance, use MCP/core `artifactCapBytes` or CLI
`checkpoint create --session ID --name NAME --artifact-cap-bytes 1 --json`.
This adds a per-checkpoint limit without changing the run policy. A failed cap
returns `E_STORAGE_CAP_EXCEEDED` and does not commit a partial checkpoint manifest.
Physical disk usage has separate operational limits.

`run flow` and `probefn_run_flow` keep one live browser page throughout their steps.
Transient form values and DOM state survive between actions and checkpoints. Each
flow finalizes a unique Playwright trace under its run directory before exporting
reports or returning success; `includeTrace` checkpoint entries link that real ZIP.
Flow report steps produce final run summaries after trace finalization. The trace
uses the persisted run artifact allowance and fails explicitly if it cannot fit.
Live MCP connections retain one browser/context per session across separate page,
action and checkpoint calls. Standalone operations flush real trace chunks under
the run allowance; reports expose `tracePaths` and the latest `tracePath`.
`includeTrace` checkpoints link a completed chunk before returning. A connection
owns its sessions exclusively: overlapping operations or another process's
mutating CLI/MCP calls fail with `E_SESSION_ALREADY_RUNNING`. Closing a connection
cancels and closes only its own sessions. Cleanup waits up to 30 seconds by default
(`ProbefnRuntime`'s `cleanupTimeoutMs`); a timeout reports `cleanupPending` and retains
ownership while cleanup finishes. It does not report successful release.

Separate CLI processes remain ephemeral browser invocations; use one `run flow`
for transient page continuity. Resident MCP video requests currently fail explicitly
because video finalization closes the page; ephemeral CLI video remains supported.

Ownership uses canonical run/session identities and held native SQLite locks.
`storageCaps.maxOwnershipSlots` configures the persisted metadata capacity
(default 256, range 2–65536). Exhaustion fails deterministically; an explicit higher
capacity permits growth. Never unlink live ownership databases. Offline maintenance
requires all writers stopped; preserve the registry and registered slot identities.

Run-scoped `ArtifactStore` mutations now acquire the same native ownership as
CLI/MCP, including writes/imports/deletes, policies, manifests, session-state and
persisted event appends. Independent SDK writers are rejected while MCP owns the
run and may proceed after stop or process death. Explicit `SessionOwnership.run`
contexts let matching owned producers reuse their authority; cross-run/session or
released contexts fail. Session-state mutation locks both session and run identities.
Queued SDK admission retries for at most one second before reporting busy; this
is an admission bound, not a deadline for caller-supplied stream producers. Existing
quota transactions retain their separate bounded database admission. A producer
awaiting a nested managed write fails explicitly instead of waiting on itself.

**Unscoped API boundary:** generic `writeAtomicFile`, `writeJsonManifestAtomic` and
standalone `NdjsonEventSink` accept arbitrary filesystem paths and have no run/root
contract. Like direct filesystem writes, they do not automatically infer managed
ownership. Use `ArtifactStore` for managed run/session destinations. Runtime event
sinks use its persisted hook, and auth-session imports/writes use its managed paths.
Non-run auth profiles and baseline registry files remain separately scoped; this
is not whole-filesystem isolation against arbitrary external writes or replacement
of the authority directory.
