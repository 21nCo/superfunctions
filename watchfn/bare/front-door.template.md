# WatchFn

WatchFn is an event runtime for development telemetry. Your application ingests events explicitly, stores them in memory or SQLite, and queries by time range, type, and attributes.

## Install

```sh
npm install watchfn
```

## Quick start

<!-- include ../typescript/README.md#usage -->

## Storage and HTTP

Use the in-memory store for transient events or connect a SQLite adapter for durable storage. Start the runtime before writing and stop it when your process shuts down. The HTTP router requires an authorization callback and caps incoming request bodies.

See the [runtime documentation](../typescript/README.md) for configuration, SQLite and HTTP examples, and the event and query limits. The npm package exports the root runtime. Add the scoped package at the same version to use its SQLite, HTTP, collector, or legacy subpaths.

## Packages

| Package | What it provides |
| --- | --- |
| `watchfn` | The WatchFn event runtime as `import "watchfn"` |
| `@watchfn/core` | The same core runtime, plus the SQLite, HTTP, collector, and legacy subpaths |
| `@watchfn/browser` | The separate browser telemetry client |
