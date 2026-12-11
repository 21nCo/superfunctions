---
title: Inspector
description: "Full API reference for @mcpfn/inspector: headless inspection and redacted scenario export."
---

`@mcpfn/inspector` is a headless MCP inspection engine. It connects through
`@mcpfn/client`, inventories the negotiated server surface, records redacted
lifecycle diagnostics, executes tools/resources/prompts, and exports sanitized
regression scenarios. CLI and future graphical shells can share it without
forking transport or authorization behavior.

Its version 1 timeline also records logging, progress, task status, resource
updates, list changes, and subscription events. Retention is bounded by event
count and serialized bytes; snapshots expose dropped-event and completeness
metadata instead of silently presenting a partial history as complete.
Inventory surfaces are likewise bounded (500 retained entries per surface by
default) and snapshots expose per-surface dropped counts plus
`inventoryComplete`. Configure the bound with `maxInventoryEntries`.

```ts
import { streamableHttpTarget } from "@mcpfn/client";
import { McpFnInspector } from "@mcpfn/inspector";

const inspector = await McpFnInspector.create({
  target: streamableHttpTarget("https://example.com/mcp"),
}).connect();
const snapshot = await inspector.snapshot();
console.log(inspector.serializeSnapshot(snapshot, { space: 2 }));

const operation = {
  kind: "tools.call" as const,
  name: "status",
  arguments: {},
};
const result = await inspector.run(operation);
const scenario = inspector.exportScenario("status remains healthy", operation, result);
// `scenario` is a single @mcpfn/testing McpFnScenario. runScenarios(),
// loadScenarios(), and `mcpfn test` take an array, so wrap it: [scenario].

await inspector.close();
```

Snapshots and exported scenarios are redacted. The inspector never persists
OAuth credentials. Observed tool results are narrowed to the shared runner's
stable `isError` and `structuredContent` expectations rather than serializing
the full SDK response as an incompatible expectation object.
