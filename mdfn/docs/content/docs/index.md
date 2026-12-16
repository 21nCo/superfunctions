---
title: MdFn
description: "Edit Markdown and keep the source: a Markdown editor for React, Svelte, Solid or plain DOM."
---

MdFn is a Markdown editor that keeps your Markdown as written. Opening and saving a file without edits gives back the same bytes, an edit usually rewrites only the block it touched, and syntax MdFn doesn't understand is carried through untouched. A structural change MdFn can't map back to the original blocks rewrites the whole document and reports `MDFN_DOCUMENT_NORMALIZED`. You store plain Markdown, and the parsed document is rebuilt from it. Comments, suggestions and review state are not in the Markdown: they live in a sidecar that you save with it (see [Saving](/docs/review-and-sidecar#saving)).

**Status:** pre-1.0. Every `@mdfn/*` package is on npm at a 0.1.x version. The API can change between minor versions until 1.0. MdFn is JavaScript only, and there is no Python or Swift package.

## Pick a path

- **Parse and render Markdown, no editor:** [getting started](/docs/getting-started) with `@mdfn/facade`, then [rendering and security](/docs/rendering-and-security).
- **Add an editor to an app:** [framework editors](/docs/framework-editors) for React, Svelte, Solid or plain DOM, or the styled shells in [`@mdfn/components-react`](/docs/reference/components-react).
- **Save documents on a server:** [server and storage](/docs/server-and-storage).
- **Edit together in real time:** [collaboration](/docs/collaboration).
- **Comments, suggestions and review:** [review and sidecar](/docs/review-and-sidecar).

Read [source preservation](/docs/source-preservation) and [rendering and security](/docs/rendering-and-security) before you put the editor in front of real content. Every package is listed in the [reference](/docs/reference).
