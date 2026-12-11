---
title: "@mdfn/ai"
description: "Check an edit proposed by a model and apply it as a normal transaction or a suggestion."
---

```sh
npm install @mdfn/ai
```

`@mdfn/ai` doesn't call a model. You get a proposed edit from your own model call, and this package checks it before it touches the document.

```ts
import { applyAiEdit, suggestionFromAiEdit } from "@mdfn/ai";

const edit = { from: 0, to: 5, replacement: "Hello", explanation: "Friendlier greeting" };

// Apply directly; the change goes through undo history with source "ai:edit".
applyAiEdit(controller, edit, { maxReplacementLength: 2000 });

// Or turn it into a pending suggestion for review.
const suggestion = suggestionFromAiEdit(controller, "s1", "assistant", edit);
```

A `ProposedEdit` is `{ from, to, replacement, explanation? }` in source offsets. Every function first checks that the range is inside the document, `replacement` is a string, and the policy allows it, and throws otherwise.

| Policy | Default | Notes |
| --- | --- | --- |
| `allowedRange` | whole document | `{ from, to }`. Edits outside it throw `MDFN_AI_EDIT_OUTSIDE_ALLOWED_RANGE`. |
| `maxReplacementLength` | 100,000 | Characters. |

| Function | Returns |
| --- | --- |
| `transactionFromAiEdit(controller, edit, policy?)` | A `Transaction` with source `"ai:edit"` and the explanation in its metadata. |
| `applyAiEdit(controller, edit, policy?)` | Dispatches that transaction. |
| `suggestionFromAiEdit(controller, id, authorId, edit, policy?)` | A pending `Suggestion` to add to the sidecar with the review helpers in [`@mdfn/core`](/docs/reference/core#review-helpers). |
