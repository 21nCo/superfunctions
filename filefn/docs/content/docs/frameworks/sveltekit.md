---
title: SvelteKit
description: Production-grade SvelteKit integration — server-side filefn, client-side @filefn/client, hooks-based session forwarding, and RPC-style file APIs.
---

# SvelteKit

```ts
// src/lib/server/filefn.ts
import { createFileFn, createNucleusPolicies } from "@filefn/server";
import { authFn } from "$lib/server/auth";
import { db, storage } from "$lib/server/infrastructure";

export const fileFn = createFileFn({
  basePath: "/filefn",
  database: db, storage,
  policies: createNucleusPolicies(),
  auth: {
    resolveSession: async (request) => {
      const session = await authFn.getSession(request);
      return session ? { principalId: session.userId, tenantId: session.tenantId } : null;
    },
    required: true,
  },
});
```

The browser examples authenticate FileFn requests with a bearer token. Configure `authFn.getSession(request)` to accept these tokens and resolve them to the same user and tenant the client's partition names. A replay without an authenticated user gets `401`. A replay authenticated as a different user or tenant gets `409 FILEFN_REPLAY_SCOPE_MISMATCH`.

```ts
// src/routes/filefn/[...path]/+server.ts
import type { RequestHandler } from "./$types";
import { fileFn } from "$lib/server/filefn";

const handler: RequestHandler = async ({ request }) => {
  return (await fileFn.router.handle(request)) ?? new Response("Not Found", { status: 404 });
};

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const DELETE = handler;
```

## Client wiring

Upgrade the server first: built-in replay needs a server that confirms the replay scope (on npm, `@filefn/server` 0.8.1 or later) and its [schema version 2 upgrade](https://filefn.com/docs/reference/schema). With an older server, each replay fails with `FILEFN_REPLAY_SCOPE_UNCONFIRMED` before it sends any file data. See the [client 0.5 migration](https://filefn.com/docs/reference/changelog).

Expose your app's current session as a Svelte readable store named `localSession`. Initialize it from the local signed-in session on page load and publish updates for sign-in, sign-out, tenant switches, and changes from other tabs. Its value is `{ userId, tenantId?, accessToken } | null`. The token comes from your server and the tenant matches `resolveSession`. The offline queue reads this store without making a network request.

```ts
// src/lib/client/filefn.ts
import { createFileFnClient, type FileFnClient } from "@filefn/client";
import { browser } from "$app/environment";
import { get } from "svelte/store";
import { localSession } from "$lib/client/session";

const mount = "/filefn";
let current: { key: string; client: FileFnClient } | null = null;

function headersFor(userId: string, tenantId?: string): Record<string, string> | null {
  const live = get(localSession);
  return live?.userId === userId && live.tenantId === tenantId
    ? { Authorization: `Bearer ${live.accessToken}` }
    : null;
}

function requireHeadersFor(userId: string, tenantId?: string): Record<string, string> {
  const headers = headersFor(userId, tenantId);
  if (!headers) throw new Error("The signed-in account changed");
  return headers;
}

export function disposeFilefnClient(): void {
  current?.client.dispose(); // stops the sync and keeps queued work for that account
  current = null;
}

export function getFilefnClient(
  session = browser ? get(localSession) : null,
): FileFnClient | null {
  if (!browser) return null;
  const key = session ? JSON.stringify([session.userId, session.tenantId ?? null]) : null;
  if (current && current.key !== key) disposeFilefnClient();
  if (!session || key === null) return null;
  if (!current) {
    const { userId, tenantId } = session;
    const client = createFileFnClient({
      // Absolute, so a <base href> cannot send the bearer token to another origin.
      baseUrl: new URL(mount, location.origin).href,
      credentials: "omit",
      getAuthHeaders: () => requireHeadersFor(userId, tenantId),
      offline: {
        enabled: true,
        implicitReplay: false,
        partition: { serviceId: "app", principal: { kind: "user", principalId: userId, tenantId } },
        currentPrincipal: () => {
          const live = get(localSession);
          return live ? { kind: "user", principalId: live.userId, tenantId: live.tenantId } : null;
        },
        getAuthHeaders: (principal) =>
          principal.kind === "user" ? headersFor(principal.principalId, principal.tenantId) : null,
      },
    });
    // Without OPFS or Web Locks there is no queue to replay; online uploads still work.
    if (client.getOfflineQueue().capabilities().durable) client.createOfflineSync().start();
    current = { key, client };
  }
  return current.client;
}

export async function loadPreviewSource(
  url: string,
  session: { userId: string; tenantId?: string },
  signal: AbortSignal,
  signedHeaders: Record<string, string> = {},
): Promise<string | Blob> {
  if (!url.startsWith("/proxy/files/")) {
    // A local blob URL or signed storage URL. An <img> cannot send headers the signature needs.
    if (Object.keys(signedHeaders).length === 0) return url;
    return fetchPreview(url, signedHeaders, signal); // never the FileFn bearer token
  }
  const target = new URL(`${mount}${url}`, location.origin);
  if (!target.pathname.startsWith(`${mount}/proxy/files/`)) throw new Error("Invalid FileFn preview URL");
  return fetchPreview(target.href, requireHeadersFor(session.userId, session.tenantId), signal);
}

async function fetchPreview(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { credentials: "omit", headers, redirect: "error", signal });
  if (!response.ok) throw new Error(`Preview download failed (${response.status})`);
  return response.blob();
}
```

Call the getter from the root layout so a reload starts replay even on pages without FileFn components. Passing the reactive session value also disposes the old client on sign-out and replaces it on a user or tenant change.

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { disposeFilefnClient, getFilefnClient } from "$lib/client/filefn";
  import { localSession } from "$lib/client/session";

  let { children } = $props<{ children: Snippet }>();
  onMount(() => {
    const unsubscribe = localSession.subscribe(getFilefnClient);
    return () => {
      unsubscribe();
      disposeFilefnClient();
    };
  });
</script>

{@render children()}
```

## Upload component

Signing out or switching accounts disposes the client, so a staged upload's `done()` rejects while its queued work stays with that account. The component handles the rejection and clears its state when the account changes.

```svelte
<!-- src/lib/components/FileUpload.svelte -->
<script lang="ts">
  import { getFilefnClient } from "$lib/client/filefn";
  import { localSession } from "$lib/client/session";

  let progress = $state(0);
  let result = $state<{ fileId: string; versionId: string } | null>(null);
  let message = $state("");
  let activeUpload = 0;
  // A token refresh keeps the same account, so it does not clear the upload.
  const account = $derived($localSession ? JSON.stringify([$localSession.userId, $localSession.tenantId ?? null]) : null);

  function resetUpload(): number {
    progress = 0;
    result = null;
    message = "";
    return ++activeUpload; // earlier uploads no longer update this component
  }

  $effect(() => {
    void account;
    resetUpload();
    return () => { activeUpload++; };
  });

  async function handleSelect(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    const filefnClient = getFilefnClient();
    if (!file || !filefnClient) return;

    const upload = resetUpload();
    try {
      const handle = filefnClient.uploadFile({ policy: "nucleus-durable-default", file });
      handle.onProgress(({ bytesUploaded, bytesTotal }) => {
        if (upload === activeUpload) progress = (bytesUploaded / bytesTotal) * 100;
      });
      const uploaded = await handle.done();
      if (upload === activeUpload) result = uploaded;
    } catch {
      if (upload === activeUpload) {
        progress = 0;
        message = "Upload did not finish";
      }
    }
  }
</script>

{#key account}
  <!-- A new input per account, so the previous account's file is not left selected. -->
  <input type="file" accept="image/*" onchange={handleSelect} />
{/key}
{#if progress > 0 && progress < 100}<progress value={progress} max="100"></progress>{/if}
{#if result}Uploaded: {result.fileId}{/if}
{#if message}<p>{message}</p>{/if}
```

## Renderable previews

This component previews files from the image uploader above. It fetches FileFn proxy paths under the mount with the same account-bound bearer headers, then uses a temporary blob URL. A local blob URL or an absolute signed storage URL goes straight to the image. If the storage adapter returns headers with a signed URL, the component fetches the image with those headers instead, which needs a storage CORS rule that allows them.

```svelte
<script lang="ts">
  import { getFilefnClient, loadPreviewSource } from "$lib/client/filefn";
  import { localSession } from "$lib/client/session";

  let { fileId } = $props<{ fileId: string }>();
  let src = $state<string | null>(null);
  let message = $state("");

  $effect(() => {
    const session = $localSession;
    const id = fileId;
    src = null;
    message = "";
    const client = getFilefnClient(session);
    if (!session || !client) return;
    // Copied before any await, so an in-place session update cannot change the preview's account.
    const account = { userId: session.userId, tenantId: session.tenantId };

    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl: string | undefined;
    void (async () => {
      try {
        const { state, source } = await client.resolveRenderable({ fileId: id, intent: "preview", preferLocal: true });
        if (signal.aborted) return;
        if ((state === "ready" || state === "pending-local") && source.mode !== "placeholder") {
          const signedHeaders = "headers" in source ? source.headers : undefined;
          const preview = await loadPreviewSource(source.url, account, signal, signedHeaders);
          if (signal.aborted) return;
          src = typeof preview === "string" ? preview : (objectUrl = URL.createObjectURL(preview));
        } else {
          message = state === "unsupported" ? "Preview not available" : "Processing...";
        }
      } catch {
        if (!signal.aborted) message = "Preview not available";
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  });
</script>

{#if src}
  <img {src} alt="" />
{:else if message}
  <p>{message}</p>
{/if}
```

## hooks.server.ts

If you want SvelteKit's `event.locals.user` populated for filefn's auth resolution to read from:

```ts
// src/hooks.server.ts
import { authFn } from "$lib/server/auth";
import type { Handle } from "@sveltejs/kit";

export const handle: Handle = async ({ event, resolve }) => {
  const session = await authFn.getSession(event.request);
  if (session) {
    event.locals.user = { id: session.userId, tenantId: session.tenantId };
  }
  return resolve(event);
};
```

## See also

- [Quickstart › SvelteKit](https://filefn.com/docs/quickstart/sveltekit) — minimal version.
