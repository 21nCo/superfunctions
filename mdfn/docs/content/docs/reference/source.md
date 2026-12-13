---
title: "@mdfn/source"
description: "A CodeMirror source editor bound to an editor controller, plus preview and mode helpers."
---

```sh
npm install @mdfn/source @mdfn/facade
```

`@mdfn/source` mounts a CodeMirror 6 Markdown editor on an element and keeps it in sync with a controller. It needs a browser.

```ts
import { createMdfn } from "@mdfn/facade";
import { createSourceEditor, createPreview } from "@mdfn/source";

const controller = createMdfn({ markdown: "# Draft\n" });
const target = document.querySelector<HTMLElement>("#editor");
if (!target) throw new Error("Missing #editor element");
const source = createSourceEditor({ target, controller });
const { html } = createPreview(controller);
// later
source.destroy();
controller.destroy();
```

## `createSourceEditor(options)`

| Option | Default | Notes |
| --- | --- | --- |
| `target` | required | Element to mount into. |
| `controller` | required | An `EditorController`. |
| `readOnly` | `false` | |
| `lineNumbers` | `true` | Pass `false` to hide them. |
| `ariaLabel` | `"Markdown source"` | Accessible name for the editor. |
| `onFocus`, `onBlur` | | Callbacks. |

Returns `{ view, focus(), setReadOnly(readOnly), destroy() }`. `view` is the CodeMirror `EditorView`. Diagnostics from the controller show as lint markers. `Mod-z` and `Mod-Shift-z` run the controller's undo and redo, and extension keymaps are bound too.

## Helpers

- `createPreview(controller, policy?)` renders the current document with [`renderHtml`](/docs/reference/render) and the controller's extensions. Returns `{ html, diagnostics }`.
- `createModeController(initial = "visual")` tracks the editor mode: `"visual"`, `"source"`, `"split"`, `"preview"` or `"read-only"`. It has `getMode()`, `setMode(mode)`, `subscribe(listener)` and `destroy()`.
