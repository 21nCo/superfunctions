# macOS app flows

A flow file whose `target` is `{ kind: macos-app, bundleId }` drives a native application through the
[macOS helper](../macos-helper/PROTOCOL.md) instead of a browser. `runMacosFlow` in `@probefn/core` runs it and
writes the same session state, run manifest, action event log (`events/actions.ndjson`) as a browser run. The report is written only for a flow with a
`report.export` step, or when a step fails.

```yaml
version: 1
target:
  kind: macos-app
  bundleId: dev.probefn.fixture
  # arguments: ["--demo"]   # passed to the application on launch; cannot be combined with attach: true
  # attach: true            # attach to a running application instead of launching it; cannot be combined with arguments
steps:
  - command: app.type
    identifier: name-field
    text: Ada
  - command: app.click
    identifier: greet-button
  - command: app.wait
    identifier: greeting-label
    condition: valueEquals
    expected: "Hello, Ada!"
    timeoutMs: 2000
  - command: app.screenshot
    name: greeted
  - command: report.export
```

Steps: `app.click`, `app.type`, `app.press`, `app.read`, `app.wait`, `app.screenshot`, `app.tree`, `app.quit`,
`report.export`. Elements are matched by `AXIdentifier` only. Typed text is never written to the event log.

The helper binary is resolved by the `helperPath` option; packaging is separate. A failing step ends the run as
`failed`, still writes the report, and throws a `ProbefnError` whose `details` carry `runId`, `failedStep` and
`reportPath`. Helper `element_not_found` maps to `E_ACTION_TARGET_NOT_FOUND`, `timeout` to `E_ACTION_SETTLE_TIMEOUT`,
`permission_denied` to `E_MACOS_PERMISSION_DENIED` and other helper errors to `E_MACOS_ACTION_FAILED`. A helper that
cannot start, exits, stops answering or breaks the protocol is `E_MACOS_HELPER_UNAVAILABLE`, `E_MACOS_HELPER_CRASHED`
or `E_MACOS_HELPER_TIMEOUT`.

## Acceptance run on a real Mac

`npm run test:macos-acceptance` (from `probefn/`) drives the fixture app through the packaged helper: one flow whose
`app.wait` expectation passes and one whose expectation fails. Build the workspace packages
(`npx turbo run build --filter=@probefn/workspace...`), the fixture and the helper first
(`sh macos-helper/fixture/build-app.sh`, `sh macos-helper/scripts/build.sh`), and grant the macOS Accessibility
permission (and Screen Recording, for `app.screenshot`) to the terminal or host that runs it. Options: `--helper`,
`--out` (a folder that does not exist yet), and `--flow <file.json>` to also run another flow file (JSON, same shape as the YAML flows) against
the app it names, for example the Subset Breaks flow once its accessibility identifiers exist.

It writes `acceptance.json` (helper architecture, helper protocol version, macOS version, and each run's outcome) and the
run artifacts (reports, `events/actions.ndjson`, screenshots, under `artifacts/`; the paths in `acceptance.json` are
relative to `--out`) to `--out`. It exits 0 when the passing flow passes and the failing one fails as expected (a
helper timeout at its `app.wait` step), 1 on any other outcome, and 2 when a permission is missing (the message names
Accessibility or Screen Recording). The fixture is closed before the first run and after the last, and the run fails
if one is still running.
