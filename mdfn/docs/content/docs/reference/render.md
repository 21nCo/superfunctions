---
title: "@mdfn/render"
description: "Render a parsed document to safe HTML, and pull out text, headings, links and chunks."
---

```sh
npm install @mdfn/render @mdfn/markdown
```

```ts
import { parseMarkdown } from "@mdfn/markdown";
import { renderHtml, extractDocument } from "@mdfn/render";

const { document } = parseMarkdown("# Title\n\nSee [docs](https://mdfn.dev).\n");
const { html, diagnostics } = renderHtml(document, { links: { externalTarget: null } });
const { headings, chunks } = extractDocument(document, { maxChunkLength: 1000 });
```

## `renderHtml(document, policy?)`

Returns `{ html, diagnostics, nodeCount }`. Text is escaped, and links and images are checked against the policy. A link that fails renders as `<span data-mdfn-blocked-link="true">` with its text, an image as `<span data-mdfn-blocked-image="true">` with its alt text, and each is reported in `diagnostics`.

| Policy | Default | Notes |
| --- | --- | --- |
| `links.allowedSchemes` | `["http", "https", "mailto"]` | |
| `links.allowRelative` | `true` | |
| `links.allowProtocolRelative` | `false` | `//host/path` links. |
| `links.externalTarget` | `"_blank"` | `null` leaves `target` off. |
| `links.externalRel` | `"noreferrer noopener"` | |
| `images.allowedSchemes` | `["http", "https"]` | |
| `images.allowRelative` | `true` | |
| `images.loading`, `images.decoding` | `"lazy"`, `"async"` | |
| `rawHtml` | off | `{ enabled: true, sanitize }` renders raw HTML through your `sanitize` function. Enabling it without `sanitize` throws `MDFN_RAW_HTML_SANITIZER_REQUIRED`. |
| `maxNodes` | 100,000 | |
| `maxDepth` | 128 | |
| `maxOutputBytes` | 8 MiB | |
| `extensions` | none | Needed to render extension nodes such as callouts. |

Extensions return structured nodes, not HTML strings, so an extension can't inject markup. See [rendering and security](/docs/rendering-and-security).

## Extraction

| Function | Returns |
| --- | --- |
| `extractPlainText(document)` | All text as one string. |
| `extractHeadings(document)` | `{ level, text, nodeId? }[]` |
| `extractLinks(document)` | `{ url, text, nodeId? }[]` |
| `extractChunks(document, maxCharacters = 2000)` | `{ text, heading? }[]` |
| `extractDocument(document, { maxChunkLength? })` | `{ plainText, headings, links, chunks }`, where each chunk has `text`, `headingPath` and `links`. `maxChunkLength` defaults to 2000 (minimum 64). |
| `renderTree(document)` | A plain tree for custom renderers. It is not filtered: URLs, raw HTML and nesting depth are passed through unchecked, so validate URLs, sanitize content and limit traversal before you render a tree built from untrusted Markdown. |
| `escapeHtml(value)` | Escaped string. |
