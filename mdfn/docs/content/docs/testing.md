---
title: Testing your integration
description: "What to test in your own app, and the @mdfn/testing helpers that cover the Markdown side."
---

MdFn's own tests cover parsing, round trips, rendering safety and the framework adapters. Your tests should cover what your app adds: your documents, your extensions and render policy, and your storage and permissions.

## Your documents round-trip

Run your real Markdown through `runPreservationCorpus`. Opening and saving a document without edits must give back the same bytes.

```ts
import { runPreservationCorpus, deterministicFuzzCorpus } from "@mdfn/testing";

const result = runPreservationCorpus([
  ...fixtures.map(([id, source]) => ({ id, source, options: { extensions } })),
  ...deterministicFuzzCorpus(7, 200).map((fixture) => ({ ...fixture, options: { extensions } })),
]);
expect(result.findings).toEqual([]);
```

Pass the same `extensions` and dialect your app uses.

## Your extensions

Give each custom extension a fixture and run `certifyExtension(extension, fixture)`. It checks that the extension claims its syntax, round-trips it, and renders without throwing.

## Your render policy

Render a document full of hostile input (`javascript:` links, inline event handlers, raw HTML) with your production policy, and run `runSecurityCorpus(document, policy)` on it. If you enable raw HTML, test your sanitizer on the same input.

## Your server

These are yours to test, because MdFn can't know your rules:

- Your `authorize` callback denies a user who shouldn't read or write a document, for each route you mount.
- Two saves with the same `expectedVersion` give one success and one `409` (`MDFN_VERSION_CONFLICT`).
- A retried update, restore or editorial request with the same idempotency key doesn't apply twice. Creating a document takes no idempotency key.
- Your database adapter survives a restart: create, update, list versions, restore.
- Collaboration updates from a user without write access are rejected.

See [server and storage](/docs/server-and-storage) and the [`@mdfn/testing` reference](/docs/reference/testing).
