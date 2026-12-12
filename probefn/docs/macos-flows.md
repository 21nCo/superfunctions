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
  # arguments: ["--demo"]   # passed to the application on launch
  # attach: true            # attach to a running application instead of launching it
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
