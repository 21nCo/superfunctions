---
title: "@mdfn/core"
description: "Editor state, transactions, undo history, snapshots and review sidecars, with no DOM or framework code."
---

```sh
npm install @mdfn/core @mdfn/markdown
```

Core holds the document state and everything that changes it. It has no DOM, framework, storage or network code, so it runs the same in a browser, a server or a test. Most apps use it through [`@mdfn/facade`](/docs/reference/facade), which supplies the Markdown projector.

## `createEditor(input)`

Returns an `EditorController`.

| Option | Default | Notes |
| --- | --- | --- |
| `markdown` | required | Starting source. |
| `projector` | required | Parses and serializes Markdown. Use `createMarkdownProjector()` from `@mdfn/markdown`. |
| `extensions` | `[]` | Resolved once; conflicts and missing dependencies throw `ExtensionGraphError`. |
| `historyLimit` | `100` | Undo steps kept (minimum 1). |
| `selection` | `null` | Initial selection. |
| `sidecar` | none | Initial comments, suggestions and review state. |

```ts
import { createEditor, Transaction } from "@mdfn/core";
import { createMarkdownProjector } from "@mdfn/markdown";

const editor = createEditor({ markdown: "Hello\n", projector: createMarkdownProjector() });
const stop = editor.subscribe((change) => console.log(change.changedRanges));
editor.dispatch(new Transaction().replaceSource(0, 5, "Hi"));
stop();
editor.destroy();
```

The controller:

| Method | What it does |
| --- | --- |
| `getState()` | Current `EditorState`: `markdown`, `document`, `selection`, `sidecar`, `diagnostics`, `version`, `dirty`, `sourceHash`, `schemaHash`. |
| `dispatch(transaction)` | Applies a transaction and returns the `StateChange`. |
| `subscribe(listener)` | Calls `listener(change)` after each change; returns an unsubscribe function. |
| `can(command)`, `run(command)` | Check or run a command registered by an extension. |
| `undo()`, `redo()`, `canUndo()`, `canRedo()` | History. |
| `markSaved()` | Clears `dirty`. Call it only after the source and sidecar were saved. |
| `validateMarkdown(markdown)` | Parses `markdown` with the projector and throws if it fails, for example on a size limit. |
| `destroy()` | Releases listeners. A destroyed controller can't be reused. |

## Transactions

`Transaction` is immutable; each method returns a new one.

| Method | Effect |
| --- | --- |
| `replaceSource(from, to, text)` | Replace a source range. Offsets are JavaScript string offsets. |
| `replaceDocument(document)` | Replace the parsed document; the source is re-serialized. |
| `setSelection(selection)` | Set a text or node selection, or `null`. |
| `setSidecar(sidecar)` | Replace the review sidecar. |
| `withSource(name)` | Tag the change's origin (default `"command"`), for example `"collab"`. |
| `withMetadata(record)` | Attach JSON metadata, passed through to listeners. |

`replaceAll(current, next, source?)` builds a transaction that replaces the whole document (`0` to `current.length`) with `next`, tagged with `source` (default `"source"`). To find the smallest change between two strings instead, `smallestSourceChange(previous, next)` returns `{ from, to, insert }`, or `undefined` when they are equal; pass it to `replaceSource`.

## Snapshots and sidecars

- `createSnapshot(state, includeDocument = true)` and `restoreSnapshot(snapshot, projector, expectedSchemaHash)` save and restore state. Restoring rejects an unknown snapshot format or a Markdown hash mismatch. If the schema hash differs (a different extension set), the cached document is dropped and the Markdown is parsed again with the current extensions.
- `validateMdfnSidecar(value, options?)` checks an untrusted sidecar (field names, entry count, text length) and returns it; it throws an `Error` whose message is a code starting with `MDFN_SIDECAR_` that names what failed, such as `MDFN_SIDECAR_INVALID`, `MDFN_SIDECAR_ANCHOR_INVALID`, `MDFN_SIDECAR_COMMENT_INVALID`, `MDFN_SIDECAR_ENTRY_LIMIT_EXCEEDED` or `MDFN_SIDECAR_DUPLICATE_ID:<id>`, so match on the prefix. It returns `undefined` for `undefined`.
- `mapAnchor`, `mapSidecar` and `mapSelection` move ranges through a change's `changedRanges`.

## Review helpers

`replyToComment`, `setCommentResolved` and `transitionReview` return a new sidecar with an audit entry; put it on the controller with `setSidecar`. `createCommentThread` returns `{ sidecar, thread }` and `createSuggestion` returns `{ sidecar, suggestion }`: pass the `sidecar` field to `setSidecar`. `decideSuggestion({ controller, suggestionId, decision, actor })` dispatches the decision itself, and for an accepted suggestion also replaces the source. `canTransitionReview(from, to)` checks a review move. States are `draft`, `in-review`, `changes-requested` and `approved`. See [review and sidecar](/docs/review-and-sidecar).

## Other exports

- `inspectMdfnUrl(url, policy)` checks a URL against allowed schemes and relative-URL rules.
- `parseMdfnAssetUrl` and `formatMdfnAssetUrl` read and write `mdfn-asset:<provider>/<id>?document=…&version=…` identifiers.
- `hashString`, `hashValue` give stable content hashes.
- `MDFN_SNAPSHOT_VERSION` (1) and `MDFN_CORE_VERSION`.
