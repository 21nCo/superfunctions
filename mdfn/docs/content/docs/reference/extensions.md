---
title: "@mdfn/extensions"
description: "The built-in CommonMark, GFM, callout and diagram extensions, and a helper for your own block directives."
---

```sh
npm install @mdfn/extensions @mdfn/facade
```

| Export | Contents |
| --- | --- |
| `commonmarkExtension` | Paragraphs, headings, lists, code, links, images, emphasis. |
| `gfmExtension` | Tables, task lists, strikethrough. Depends on `commonmark`. |
| `calloutExtension` | A `:::callout` block. |
| `diagramExtension` | A `:::diagram` block. |
| `defaultExtensions` | `[commonmarkExtension, gfmExtension]`. What `createMdfn` uses unless you choose. |
| `authoringExtensions` | The defaults plus callout and diagram. |
| `createDirectiveExtension(options)` | Builds a block directive extension. |

Each extension is also available on its own subpath: `@mdfn/extensions/commonmark`, `/gfm`, `/callout`, `/diagram` and `/directives`.

## Directives

A directive is a fenced block of three or more colons with a name. The closing fence needs at least as many colons.

```md
:::callout Heads up
Back up the database first.
:::
```

```ts
import { createMdfn, authoringExtensions, createDirectiveExtension } from "@mdfn/facade";

const warning = createDirectiveExtension({ name: "warning", label: "Warning" });
const editor = createMdfn({
  markdown: ":::warning\nCareful.\n:::\n",
  markdownOptions: { extensions: [...authoringExtensions, warning] },
});
```

`createDirectiveExtension` options: `name` (lowercase letters, digits and `-`, starting with a letter), `label`, `className`, and `version` (default `"1.0.0"`). The extension is named `directive/<name>` and adds a `directive-<name>` node.

## Writing an extension

An extension is an object with a `name`, a `version` and a `preservation` declaration. It can also declare `dependencies`, `conflicts`, schema nodes and marks, parse and serialize hooks, a structured `render` function, commands, keymaps, input and paste rules, migrations and a `security` block. `resolveExtensions` in `@mdfn/core` checks the set and throws on a missing dependency or a conflict.

Use the same extension list to parse, render, edit and collaborate on a document. Changing it changes the schema hash, so snapshots made with the old list restore by parsing their Markdown again instead of using the cached document. See [extensions and profiles](/docs/extensions).
