---
title: Review and sidecar
description: Keep editorial data bound to canonical source.
---

Comments, replies, suggestions, review transitions, history references, audit data, and asset references live in a validated sidecar bound to the Markdown source. Immutable revision history is stored separately by `@mdfn/server`. Source edits map anchors through the transaction pipeline.

## Example

```ts
import { createMdfn, createCommentThread, transitionReview, Transaction } from "@mdfn/facade";

const controller = createMdfn({ markdown: "# Release notes\n\nFirst draft.\n" });
const actor = { id: "user-7" };
const { markdown, sidecar } = controller.getState();
const { sidecar: withComment } = createCommentThread({
  sidecar, actor, anchor: { from: 0, to: 12 }, body: "Is this title final?", markdownLength: markdown.length,
});
const inReview = transitionReview({ sidecar: withComment, to: "in-review", actor });
controller.dispatch(new Transaction().setSidecar(inReview).withSource("review"));
```

`createCommentThread` returns `{ sidecar, thread }` and `createSuggestion` returns `{ sidecar, suggestion }`; `replyToComment`, `setCommentResolved` and `transitionReview` return the new sidecar. Each adds an audit entry, except a review move to the current state. Comment and suggestion anchors are checked against the Markdown length, and move with later edits. `decideSuggestion({ controller, suggestionId, decision, actor })` returns nothing: it dispatches its own transaction that records the decision and, for an accepted suggestion, also applies it to the source as an undoable change.

Review state moves `draft` → `in-review` → `changes-requested` or `approved`. `in-review`, `changes-requested` and `approved` can all go back to `draft`, and the last two back to `in-review`. Moving to the current state returns the sidecar unchanged, with no audit entry. Other moves throw `MDFN_REVIEW_TRANSITION_INVALID`.

## Saving

Persist the source and complete sidecar together. A client must use the document version and the server's authorization policy when changing review state. The [core](/docs/reference/core), [server](/docs/reference/server), and [components](/docs/reference/components) packages define the underlying model.
