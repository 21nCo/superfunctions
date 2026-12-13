---
title: "@mdfn/markdown"
description: "Parse and serialize CommonMark and GFM while keeping the original source."
---

```sh
npm install @mdfn/markdown
```

The parser records a source span for every node and keeps syntax it doesn't model as opaque nodes with their raw text. Serializing an unchanged document returns the original source byte for byte; after an edit, only the changed top-level blocks are rewritten. If a structural change leaves blocks that can't be mapped back to their source spans, the whole document is serialized again and the result includes an `MDFN_DOCUMENT_NORMALIZED` diagnostic.

```ts
import { parseMarkdown, serializeMarkdown } from "@mdfn/markdown";

const source = "Some *odd*   spacing\n\n<aside>kept as is</aside>\n";
const { document } = parseMarkdown(source);
const { markdown } = serializeMarkdown({ document, originalSource: source });
console.log(markdown === source); // true
```

## Functions

| Function | Returns |
| --- | --- |
| `parseMarkdown(source, options?)` | `{ document, diagnostics, sourceHash, dialect, lineEnding, encoding, nodeCount, source }` |
| `serializeMarkdown({ document, originalSource, options? })` | `{ markdown, diagnostics, preservation }`; `preservation` says whether untouched regions stayed exact and only touched regions were rewritten. |
| `formatMarkdown(source, options?)` | Parses and serializes in one step. |
| `createMarkdownProjector(options?)` | The `projector` that [`createEditor`](/docs/reference/core) needs. |

## Options

| Option | Default | Notes |
| --- | --- | --- |
| `dialect` | `"gfm"` | `"commonmark"` or `"gfm"`. |
| `allowRawHtml` | `false` | Raw HTML is always preserved in the source. When `false`, the parser adds an `MDFN_RAW_HTML_DISABLED` warning. Rendering it is a separate choice in [`@mdfn/render`](/docs/reference/render). |
| `extensions` | none | A list of extensions or a resolved registry. Use the same set everywhere a document is parsed. |
| `maxBytes` | 2 MiB | Larger input throws `MDFN_SOURCE_TOO_LARGE`. |
| `maxNodes` | 100,000 | |
| `maxDepth` | 128 | Nesting depth. |
| `maxTokenLength` | 262,144 UTF-16 code units | Longest line, measured as JavaScript string `length` (UTF-16 code units). |
| `schemaVersion` | `1` | Stored on the document. |

Line endings (`lf`, `crlf` or `cr`) are detected and reported as `lineEnding`. Untouched regions keep theirs; rewritten blocks use `\n`.
