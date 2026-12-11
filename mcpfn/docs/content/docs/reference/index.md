---
title: Reference
description: "Full API reference for each McpFn package."
---

Use these pages for detailed API examples and edge cases after the guides. Each package page documents the version on npm listed on the [docs home](/docs).

- [Core runtime](/docs/reference/core): declarations, registries, profiles, resources, tasks, apps, and error behavior.
- [Client](/docs/reference/client): targets, lifecycle, inventories, events, and OAuth completion.
- [Authorization](/docs/reference/auth): resource server, client provider, hosted authorization, and redirects.
- [Testing API](/docs/reference/testing): test clients, profile contracts, remote suites, and auth fixtures.
- [Inspector](/docs/reference/inspector): headless operations and sanitized scenario export.
- [DataFn adapter](/docs/reference/datafn): allowlisted resource and field exposure.
- [CLI](/docs/reference/cli): command usage and result behavior.
- [Architecture](/docs/reference/architecture): how the packages divide the work.
- [Testing in CI](/docs/reference/testing-and-ci): manifests, scenarios and conformance in your pipeline.

A package's published `package.json` `exports` map decides which entry points you can import, and its type declarations describe the typed API of each one.
