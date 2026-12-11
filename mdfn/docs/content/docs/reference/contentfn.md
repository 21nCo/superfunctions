---
title: "@mdfn/contentfn"
description: "Store Markdown as a versioned content value with its parsing profile, and migrate older content into it."
---

```sh
npm install @mdfn/contentfn
```

When Markdown sits inside a CMS field or a JSON column, the string alone doesn't say how to read it. This package wraps it in a small envelope that records the dialect, raw-HTML setting, extensions and schema version, plus the review sidecar.

```ts
import { markdownContent, isMarkdownContent, migrateToMarkdownContent } from "@mdfn/contentfn";

const value = markdownContent("# Release notes\n", {
  profile: { id: "notes", dialect: "gfm", allowRawHtml: false, extensions: ["directive/callout"], schemaVersion: 1 },
});
// { type: "text/markdown", version: 1, markdown, profile, schemaHash?, sidecar? }

isMarkdownContent(value); // true

const { content, diagnostics, lossy } = migrateToMarkdownContent(legacyFieldValue);
```

## Functions

| Function | Notes |
| --- | --- |
| `markdownContent(markdown, { profile?, schemaHash?, sidecar? })` | Builds a frozen envelope. Missing profile fields come from `defaultMarkdownContentProfile` (`id: "mdfn:gfm"`, GFM, raw HTML off, no extra extensions, schema version 1). The sidecar is validated against the Markdown length. |
| `snapshotToContent(snapshot, profile?)` | Wraps an editor snapshot, keeping its schema hash and sidecar. |
| `isMarkdownContent(value)` | Checks the shape and the sidecar of an untrusted value. |
| `migrateToMarkdownContent(value, profile?)` | Converts a plain string, an older Markdown envelope or simple rich-text blocks. Returns `{ content, diagnostics, lossy }`. |
| `mergeMigrationDiagnostics(content, diagnostics)` | Returns `content` unchanged, or throws `MDFN_CONTENT_PROFILE_VALIDATION_FAILED` if any diagnostic is an error. Use it after parsing migrated Markdown with its profile. |

## Migration

Strings and older Markdown envelopes convert without losing source; invalid metadata on an old envelope is dropped with an `MDFN_CONTENT_LEGACY_METADATA_DROPPED` warning. An array of rich-text blocks is converted block by block. Blocks with no Markdown equivalent are kept as percent-encoded `<!-- mdfn-migration-opaque:… -->` comments, `lossy` is `true` and the result has an `MDFN_CONTENT_RICHTEXT_LOSSY` warning. Any other value returns empty content with an `MDFN_CONTENT_UNSUPPORTED` error. Check `lossy` before you overwrite the original.
