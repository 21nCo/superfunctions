---
title: "@mdfn/searchfn"
description: "Turn a document into search records: one for the whole document and one per chunk."
---

```sh
npm install @mdfn/searchfn @mdfn/markdown
```

```ts
import { parseMarkdown } from "@mdfn/markdown";
import { createSearchRecords } from "@mdfn/searchfn";

const markdown = "# Handbook\n\n## Leave\n\nAsk your manager before booking leave.\n";
const { document } = parseMarkdown(markdown);
const records = createSearchRecords("doc-42", document, 1200);
// send records to your search index, for example SearchFn
```

## `createSearchRecords(documentId, document, maxChunkLength = 1600)`

Returns an array of `MdfnSearchRecord`. The first record has `kind: "document"` and the full plain text; the rest have `kind: "chunk"`, split at roughly `maxChunkLength` characters along headings. Values below 64 are treated as 64.

| Field | Notes |
| --- | --- |
| `id` | Stable: `document:<namespace>` or `chunk:<namespace>:<index>`, where the namespace encodes `documentId`. Reindexing the same document overwrites the same ids, but a document that shrinks returns fewer chunks: delete its earlier chunk ids that the new batch doesn't contain (or delete every record for the `documentId` first), or their old text stays searchable. |
| `documentId` | As passed in. |
| `kind`, `ordinal` | `"document"` (ordinal 0) or `"chunk"` (0, 1, 2, …). |
| `text` | Plain text. |
| `headings` | All headings for the document record; the heading path for a chunk. |
| `links` | Link URLs. |

The records are plain objects, so any search engine can index them. [SearchFn](https://searchfn.com) is one option.
