---
title: Offline
description: How @filefn/client stages uploads in OPFS, replays on reconnect, and serves pending-local previews.
---

# Offline

`@filefn/client` ships an optional offline pipeline that:

- Stages uploads in the browser's [OPFS (Origin Private File System)](https://web.dev/origin-private-file-system/).
- Replays them automatically when the browser reconnects.
- Serves pending-local previews to your UI so the just-picked file shows up immediately.
- Survives page reloads.

## Enabling

Use the tenant from the authenticated session when your FileFn server resolves one. The token lookup must match both the user and tenant. See [SvelteKit](https://filefn.com/docs/frameworks/sveltekit#client-wiring) for account-bound browser wiring.

```ts
import { createFileFnClient } from "@filefn/client";

type Account = { userId: string; tenantId?: string };

export function setupFileFn(
  session: Account,
  readLocalSession: () => Account | null,
  readStoredAccessToken: (userId: string, tenantId?: string) => string | null,
) {
  // Copied, so a session object updated in place cannot change this client's account.
  const { userId, tenantId } = session;
  // Only while that user and tenant are still the live account.
  function headersFor(id: string, tenant?: string): Record<string, string> | null {
    const live = readLocalSession();
    const token = live?.userId === id && live.tenantId === tenant ? readStoredAccessToken(id, tenant) : null;
    return token ? { Authorization: `Bearer ${token}` } : null;
  }

  const client = createFileFnClient({
    // Absolute, so a <base href> cannot send the bearer token to another origin.
    baseUrl: new URL("/filefn", location.origin).href,
    credentials: "omit",
    // Online requests act for the same account as the partition.
    getAuthHeaders: () => {
      const headers = headersFor(userId, tenantId);
      if (!headers) throw new Error("The signed-in account changed");
      return headers;
    },
    offline: {
      enabled: true,
      // Trusted: from your own session, never from the URL or user input.
      partition: { serviceId: "app", principal: { kind: "user", principalId: userId, tenantId } },
      // Who the credentials act for right now, from local state (it is called offline too).
      currentPrincipal: () => {
        const live = readLocalSession();
        return live ? { kind: "user", principalId: live.userId, tenantId: live.tenantId } : null;
      },
      // Queued replays send this token and no cookies.
      getAuthHeaders: (principal) =>
        principal.kind === "user" ? headersFor(principal.principalId, principal.tenantId) : null,
    },
  });

  if (!client.getOfflineQueue().capabilities().durable) {
    // No OPFS or Web Locks here: offline staging is refused, so upload directly instead.
  }
  return client;
}
```

## What happens on `uploadFile(...)`

```mermaid
flowchart TD
  A[uploadFile call] --> B{navigator.onLine?}
  B -- online --> C[Direct multipart upload]
  B -- offline --> D[Stage to OPFS queue]
  D --> F[Wait for connectivity]
  F -- online --> G[Replay under the generation's key]
  G --> H[Verify, publish, then remove the staged bytes]
```

With `offline.enabled`, `uploadFile` stages to the OPFS queue only while the browser reports itself offline (`navigator.onLine` is `false`); online, it uploads directly and nothing is staged, so an online upload interrupted by a reload does not resume. A staged upload stays in the queue until its generation is published.

Turn it off with `offline: { enabled: false }`, or check `client.getOfflineQueue().capabilities()` (available even where the queue cannot be durable) and fall back to the direct path when it is not `durable`.

## The pending-local descriptor

When a file is staged but not yet uploaded:

```ts
const renderable = await client.resolveRenderable({
  fileId,
  intent: "preview",
  preferLocal: true,
});

// renderable.state === "pending-local"
// renderable.source.mode === "original" // points to a blob: URL
```

This works for images, PDFs, audio, and video. The client picks a preview behaviour per source kind:

- Images → direct preview from OPFS bytes.
- PDFs → direct preview when the browser supports it; otherwise a `pdf-processing` placeholder.
- Audio / video → preview only for the `preview` intent; otherwise a placeholder.
- Anything else → `unsupported-preview` placeholder.

`preferLocal: true` is the magic flag — it tells the resolver to check OPFS first before going to the server.

## OfflineSync

`OfflineSync` drives a client's durable queue: it processes every entry of the client's partition when started and on each `online` event, retrying unconfirmed uploads after `retryDelayMs`. By default the client starts one on its own; with `offline.implicitReplay: false` you own it:

```ts
const sync = client.createOfflineSync();
sync.start();
// on logout or account switch
sync.dispose();
client.dispose();
```

Holds, verification and publication hooks, partitions, limits and crash recovery are specified in [Features › Offline](https://filefn.com/docs/features/offline). The 0.4 `OfflineSync({ store, client })` form over a raw `OPFSStore` is refused with `FILEFN_QUEUE_LEGACY_UNSCOPED` and leaves every record in place: those uploads are unscoped, so nothing replays them automatically. Migrate them with `OfflineQueue.migrateLegacyUpload` once you can prove whose they are.

## When offline mode is the wrong choice

OPFS is a write-once store with quota constraints. Don't enable offline mode for very large file workflows (multi-GB videos) on browsers that don't grant generous quota. Detect the quota with `navigator.storage.estimate()` and fall back to direct upload when it would overflow.

## HEIC preprocessing

When `preprocessing.heic.enabled` (default `true`), HEIC inputs are transcoded to JPEG before being staged to OPFS. The OPFS row stores the *output* JPEG, so when sync runs the original HEIC is never re-converted.

## Native parity

The Swift client's `FileFnBackgroundUploader` is the same idea: persisted snapshots, automatic recovery, asset-handle previews. The shape of the persisted state (URL-only, no tokens, no absolute paths) is identical, and the WKWebView bridge exposes the same `pending-local` semantics through `filefn-bridge://asset/{handle}/preview` URLs.
