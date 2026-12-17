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
  database: db, storage,
  policies: createNucleusPolicies(),
  auth: {
    resolveSession: async (request) => {
      const session = await authFn.getSession(request);
      return session ? { principalId: session.userId, tenantId: session.tenantId } : null;
    },
    required: false,
  },
});
```

With `required: false`, requests without a session are served as the shared `anonymous` principal: they can upload, but nobody owns an anonymous upload, so they cannot read back a private one, share it or delete it. Set `required: true` if every upload should belong to a signed-in user.

Offline replays (below) send only `Authorization: Bearer <accessToken>`, never cookies, so `resolveSession` must accept that token and resolve it to the same `principalId` and `tenantId` the client's partition names. A replay that resolves to no user (`anonymous`) is refused with `401`, and one that resolves to another user or tenant with `409 FILEFN_REPLAY_SCOPE_MISMATCH`.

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

```ts
// src/lib/client/filefn.ts
import { createFileFnClient, type FileFnClient } from "@filefn/client";
import { browser } from "$app/environment";
// Reads the signed-in session your app keeps current locally (updated on
// sign-in, sign-out and from other tabs), never over the network:
// { userId, tenantId?, accessToken } | null. `accessToken` is a token your
// server issued for that user at sign-in; `tenantId` is the one
// `resolveSession` returns for it.
import { readLocalSession } from "$lib/client/session";

let current: { key: string; client: FileFnClient } | null = null;

/** The client of the signed-in user (null when signed out); a new one after an account switch. */
export function getFilefnClient(): FileFnClient | null {
  const session = browser ? readLocalSession() : null;
  const key = session ? JSON.stringify([session.userId, session.tenantId ?? null]) : null;
  if (current && current.key !== key) {
    current.client.dispose(); // offline work stays queued for that user
    current = null;
  }
  if (!session || !key) return null;
  if (!current) {
    const client = createFileFnClient({
      baseUrl: "/filefn",
      offline: {
        enabled: true,
        partition: { serviceId: "app", principal: { kind: "user", principalId: session.userId, tenantId: session.tenantId } },
        currentPrincipal: () => {
          const live = readLocalSession();
          return live ? { kind: "user", principalId: live.userId, tenantId: live.tenantId } : null;
        },
        // Queued replays send no cookies: a token issued for exactly this
        // user and tenant (null when this device holds none for them).
        getAuthHeaders: (principal) => {
          const live = readLocalSession();
          return principal.kind === "user" && live?.userId === principal.principalId && live.tenantId === principal.tenantId
            ? { Authorization: `Bearer ${live.accessToken}` }
            : null;
        },
      },
    });
    client.createOfflineSync().start(); // replays queued uploads, also those from before a reload
    current = { key, client };
  }
  return current.client;
}
```

## Upload component

```svelte
<!-- src/lib/components/FileUpload.svelte -->
<script lang="ts">
  import { getFilefnClient } from "$lib/client/filefn";

  let progress = $state(0);
  let result = $state<{ fileId: string; versionId: string } | null>(null);

  async function handleSelect(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    const filefnClient = getFilefnClient();
    if (!file || !filefnClient) return;

    const handle = filefnClient.uploadFile({ policy: "public-image", file });
    handle.onProgress(({ bytesUploaded, bytesTotal }) => {
      progress = (bytesUploaded / bytesTotal) * 100;
    });
    result = await handle.done();
  }
</script>

<input type="file" accept="image/*" on:change={handleSelect} />
{#if progress > 0 && progress < 100}<progress value={progress} max="100" />{/if}
{#if result}Uploaded: {result.fileId}{/if}
```

## Renderable previews

```svelte
<script lang="ts">
  import { getFilefnClient } from "$lib/client/filefn";
  import type { RenderDescriptor } from "@filefn/client";

  let { fileId } = $props<{ fileId: string }>();
  let descriptor = $state<RenderDescriptor | null>(null);

  $effect(() => {
    let current = true;
    descriptor = null; // nothing from a previous file or account
    const filefnClient = getFilefnClient();
    filefnClient?.resolveRenderable({ fileId, intent: "preview", preferLocal: true }).then((next) => {
      if (current) descriptor = next;
    });
    return () => { current = false; };
  });
</script>

{#if (descriptor?.state === "ready" || descriptor?.state === "pending-local") && descriptor.source.mode !== "placeholder"}
  <img src={descriptor.source.url} alt="" />
{:else if descriptor?.state === "processing" || (descriptor?.state === "pending-local" && descriptor.source.mode === "placeholder")}
  <p>Processing...</p>
{:else if descriptor?.state === "unsupported"}
  <p>Preview not available</p>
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

- [Quickstart › SvelteKit](../quickstart/sveltekit) — minimal version.
