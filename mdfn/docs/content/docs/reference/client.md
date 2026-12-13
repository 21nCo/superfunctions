---
title: "@mdfn/client"
description: "A typed fetch client for the @mdfn/server document API."
---

```sh
npm install @mdfn/client
```

```ts
import { createMdfnClient, MdfnClientError } from "@mdfn/client";

const client = createMdfnClient({
  baseUrl: "/api/mdfn",
  headers: async () => ({ authorization: `Bearer ${await getToken()}` }),
});

const doc = await client.createDocument({ title: "Notes", markdown: "# Notes\n" });
try {
  await client.updateDocument(doc.id, { expectedVersion: doc.version, markdown: "# Notes\n\nMore.\n" });
} catch (error) {
  if (!(error instanceof MdfnClientError && error.status === 409)) throw error;
  // someone else saved first: reload and merge
}
```

## `createMdfnClient(options?)`

| Option | Default | Notes |
| --- | --- | --- |
| `baseUrl` | `"/api/mdfn"` | Where the server routes are mounted. |
| `fetch` | `globalThis.fetch` | Throws `MDFN_FETCH_UNAVAILABLE` if neither exists. |
| `headers` | none | Headers, or a function (sync or async) called on every request. Use it for auth. |

A non-2xx response throws `MdfnClientError` with `status`, `code` (the server's `error` field, or `MDFN_HTTP_<status>`) and the raw `response`.

## Methods

Document and editorial writes take `expectedVersion` (`updateDocument`, `restoreVersion`, `updateSidecar`, the comment and suggestion methods and `transitionReview`), so a stale save fails instead of overwriting. Collaboration writes (`appendCollaborationUpdate`, `compactCollaborationUpdates`) and `createDocument` don't. `deleteDocument(id)` takes no version: it deletes whatever the current version is, so check permissions and confirm with the user before calling it. Most writes also accept `idempotencyKey`, sent as the `Idempotency-Key` header.

| Area | Methods |
| --- | --- |
| Documents | `createDocument`, `getDocument`, `listDocuments({ limit?, offset? })`, `updateDocument`, `deleteDocument` |
| Versions | `listVersions(id, { cursor?, limit? })`, `getVersion(id, version)`, `restoreVersion(id, version, expectedVersion, idempotencyKey?)` |
| Sidecar | `getSidecar`, `updateSidecar(id, expectedVersion, sidecar)`, `getAudit` |
| Review | `createComment`, `replyComment`, `resolveComment`, `createSuggestion`, `decideSuggestion`, `transitionReview` |
| Collaboration | `appendCollaborationUpdate(id, update)`, `getCollaborationUpdates(id, { cursor?, limit? })`, `compactCollaborationUpdates(id, snapshot, includedUpdateIds)` |

`getCollaborationUpdates` returns `{ updates, includedUpdateIds, nextCursor? }`. When compacting, pass exactly those `includedUpdateIds` with the snapshot, so updates that arrived after your read are kept.

See [server and storage](/docs/server-and-storage#create-edit-and-save) for the full save flow.
