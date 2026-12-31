---
title: OPFS offline
description: Reliable uploads when the network is bad — OPFS-staged content with automatic resume on reconnect.
---

# OPFS offline

Goal: a flaky-network-friendly upload that persists across tab reloads and resumes when the user reconnects.

## Enable

Upgrade the server first: built-in replay needs a server that confirms the replay scope (on npm, `@filefn/server` 0.8.1 or later) and its [schema version 2 upgrade](https://filefn.com/docs/reference/schema). See the [client 0.5 migration](https://filefn.com/docs/reference/changelog).

Start one client and its sync when your app initializes a signed-in session, including after a reload. `readSession` reads your current local session without a network request, including any account changes from other tabs.

```ts
// offline-session.ts
import { createFileFnClient } from "@filefn/client";

type Session = { userId: string; tenantId?: string; accessToken: string };

export function startOfflineUploads(session: Session, readSession: () => Session | null) {
  const { userId, tenantId } = session;
  function headersFor(id: string, tenant?: string): Record<string, string> | null {
    const live = readSession();
    return live?.userId === id && live.tenantId === tenant
      ? { Authorization: `Bearer ${live.accessToken}` }
      : null;
  }

  const client = createFileFnClient({
    // Absolute, so a <base href> cannot send the bearer token to another origin.
    baseUrl: new URL("/filefn", location.origin).href,
    credentials: "omit",
    getAuthHeaders: () => {
      const headers = headersFor(userId, tenantId);
      if (!headers) throw new Error("The signed-in account changed");
      return headers;
    },
    offline: {
      enabled: true,
      implicitReplay: false,
      partition: { serviceId: "app", principal: { kind: "user", principalId: userId, tenantId } },
      currentPrincipal: () => {
        const live = readSession();
        return live ? { kind: "user", principalId: live.userId, tenantId: live.tenantId } : null;
      },
      getAuthHeaders: (principal) => principal.kind === "user"
        ? headersFor(principal.principalId, principal.tenantId)
        : null,
    },
  });
  // Without OPFS or Web Locks there is no queue to replay; online uploads still work.
  if (client.getOfflineQueue().capabilities().durable) client.createOfflineSync().start();
  return client;
}
```

Keep the returned client for that user and tenant. Call `client.dispose()` on sign-out, before creating a client for a different account, and when your app tears down the session. Disposal stops the sync and keeps its queued uploads for the next time that account signs in. See the [SvelteKit root layout](https://filefn.com/docs/frameworks/sveltekit#client-wiring) for a framework example.

Where `capabilities().durable` is false, an upload started offline is refused with `FILEFN_QUEUE_REFUSED`. Otherwise, every `uploadFile(...)` call made offline:

1. Stages the bytes as a new generation in the user's partition of the durable queue.
2. Returns an `UploadHandle` whose `done()` waits for publication.
3. Is replayed when `navigator.onLine` becomes `true`, when another tab announces work, and on idle polls.

## Showing pending-local previews

```ts
const renderable = await client.resolveRenderable({
  fileId,
  intent: "preview",
  preferLocal: true,
});

if (renderable.state === "pending-local" && renderable.source.mode !== "placeholder") {
  imgElement.src = renderable.source.url; // blob: URL of the staged bytes
}
```

## Listing pending uploads

```ts
const queue = client.getOfflineQueue();
for (const entry of await queue.list()) {
  console.log(entry.fileName, entry.size, entry.phase, entry.state, entry.attempts);
}
```

`list()` returns only this partition's entries and throws
`FILEFN_QUEUE_PRINCIPAL_MISMATCH` while another account is signed in. Useful
for an "uploads in progress" UI that survives reloads. Do not read the
pre-0.5 unscoped `OPFSStore` for this: it cannot see the partitioned journals,
and its records belong to no verified principal (see
[Features › Offline](https://filefn.com/docs/features/offline) for `listLegacyUploads` and
`migrateLegacyUpload`).

## Cancelling

```ts
const handle = client.uploadFile({ policy: "user-image", file });
handle.abort();
```

For an upload staged offline, aborting before the first upload request is admitted removes the staged generation without sending a request. Once a request has been admitted, `done()` rejects with `FILEFN_QUEUE_UPLOAD_STARTED` and the generation stays in the queue. Use `client.getOfflineQueue().cancel(...)` to request cancellation of that generation. See [Features › Offline](https://filefn.com/docs/features/offline) for how cancellation interacts with publication.

For a direct online upload, `abort()` cancels in-flight upload requests. There is no staged generation to cancel or resume.

## Quota

Before staging, check `navigator.storage.estimate()`:

```ts
const { quota = 0, usage = 0 } = await navigator.storage.estimate();
if (quota - usage < file.size) {
  // Skip OPFS — upload directly without offline persistence.
  // Or surface the issue and prompt the user to clear OPFS.
}
```

## Headless mode

For full control over when queued work runs (e.g. in Electron), keep the same
`implicitReplay: false` configuration. To handle sync errors yourself, replace
the line in `startOfflineUploads` that starts the sync, so the client still has
only one:

```ts
// Replaces the createOfflineSync() line in startOfflineUploads; do not add a second sync.
if (client.getOfflineQueue().capabilities().durable) {
  client.createOfflineSync({ onSyncError: (error, entryId) => report(error, entryId) }).start();
}
```

That sync runs on online events, cross-tab wakeups and idle polls. With the
returned client, you can also advance one entry yourself:

```ts
await client.getOfflineQueue().process(id); // advance one entry now
client.dispose();                           // at session teardown, stops the sync too
```

## See also

- [Features › Offline](https://filefn.com/docs/features/offline) — full reference.
- [Core Concepts › Offline](https://filefn.com/docs/core-concepts/offline) — design rationale.
