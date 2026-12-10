---
title: "@mdfn/facade"
description: "One import for headless editing: createMdfn plus everything from core, markdown, render and extensions."
---

```sh
npm install @mdfn/facade
```

The facade re-exports `@mdfn/core`, `@mdfn/markdown`, `@mdfn/render` and `@mdfn/extensions`, and adds one function, `createMdfn`. It doesn't mount a browser editor or save anything; framework adapters, the server and collaboration are separate packages.

## `createMdfn(input)`

Creates an editor controller wired to the Markdown parser and serializer.

```ts
import { createMdfn, renderHtml, Transaction } from "@mdfn/facade";

const editor = createMdfn({ markdown: "# Notes\n\nFirst draft.\n" });
editor.dispatch(new Transaction().replaceSource(7, 7, " for Monday")); // "# Notes for Monday"
const { html } = renderHtml(editor.getState().document);
```

`input` takes every [`createEditor`](/docs/reference/core#createeditor-input) option except `projector` and `extensions`, plus:

| Option | Default | Notes |
| --- | --- | --- |
| `markdown` | required | The starting source. |
| `markdownOptions` | `{}` | Passed to `createMarkdownProjector`. See [`MarkdownOptions`](/docs/reference/markdown#options). |
| `historyLimit` | `100` | Undo steps kept. |
| `selection`, `sidecar` | none | Initial selection and review sidecar. |

Extensions come from `markdownOptions.extensions` when set. Otherwise `dialect: "commonmark"` uses only `commonmarkExtension`, and anything else uses `defaultExtensions` (CommonMark and GFM).

`MDFN_VERSION` is the package version string.
