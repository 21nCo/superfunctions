---
title: "@mdfn/testing"
description: "Test helpers: round-trip and render corpora, extension checks, a safety check and a seeded fuzz corpus."
---

```sh
npm install --save-dev @mdfn/testing @mdfn/extensions
```

Use these in your own test runner to check that your documents, extensions and render policy behave. Each check returns a `ConformanceResult`: `{ ok, passed, failed, findings }`, where each finding has a `code`, the `fixture` id and a `message`.

```ts
import { runPreservationCorpus, representativeCorpus, deterministicFuzzCorpus, certifyExtension } from "@mdfn/testing";
import { commonmarkExtension, createDirectiveExtension } from "@mdfn/extensions";
import { expect, test } from "vitest";

test("our documents round-trip unchanged", () => {
  const fixtures = [...representativeCorpus, ...deterministicFuzzCorpus(1, 200), { id: "handbook", source: handbookMarkdown }];
  const result = runPreservationCorpus(fixtures);
  expect(result.findings).toEqual([]);
});

const warningExtension = createDirectiveExtension({ name: "warning", label: "Warning" });

// A directive extension certifies the fixture id `directive-<name>` and needs CommonMark loaded.
test("the warning directive keeps its source", () => {
  expect(certifyExtension(warningExtension, { id: "directive-warning", source: ":::warning\nCareful.\n:::\n", options: { extensions: [commonmarkExtension] } }).ok).toBe(true);
});
```

## Checks

| Function | Checks |
| --- | --- |
| `runPreservationCorpus(fixtures)` | Parsing and serializing each `{ id, source, options? }` without edits returns the same bytes. |
| `certifyExtension(extension, fixture)` | With the extension added, the fixture round-trips, the extension claims at least one node, its edited nodes serialize to non-empty source, and render, visual, diagnostics and migration hooks run without throwing. A `certification` manifest must list the fixture id. |
| `runSemanticCorpus(fixtures)` | Each fixture renders to its `expectedHtml` (HTML is normalized before comparing). |
| `runSecurityCorpus(document, policy?)` | Rendered output has no `<script>`, inline event handler or `javascript:` URL. |
| `traceState(framework, fixture, states)`, `compareSemanticTraces(reference, traces)` | Different adapters produced the same sequence of states. |

## Corpora

- `representativeCorpus`: headings and emphasis, a GFM table, Unicode with CRLF, lone CR line endings, unknown HTML, and an unclosed code fence.
- `authoritativeGfmCorpus`: GFM fixtures with expected HTML, for `runSemanticCorpus`.
- `deterministicFuzzCorpus(seed?, cases = 100)`: generated documents mixing inline syntax, lists, quotes, Unicode and line endings. The same seed always gives the same cases.
