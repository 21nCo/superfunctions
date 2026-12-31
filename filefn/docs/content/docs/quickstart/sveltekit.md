---
title: SvelteKit Quickstart
description: Mount filefn on SvelteKit with a +server.ts catch-all under /filefn.
---

# SvelteKit

SvelteKit can host filefn as a server route under any prefix. The server runs in the SvelteKit Node / Bun / Cloudflare adapter — pick whichever matches your storage adapter.

## Install

```bash
npm install @filefn/server @superfunctions/storage-local @superfunctions/db
```

## Server (server.ts)

Keep the kernel out of `+server.ts` so it survives HMR. Create `src/lib/server/filefn.ts`:

```ts
import { createFileFn } from "@filefn/server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { createLocalStorageAdapter } from "@superfunctions/storage-local";

export const fileFn = createFileFn({
  database: memoryAdapter({ debug: false }),
  storage: createLocalStorageAdapter({ rootDir: "./.filefn-storage" }),
  policies: [
    {
      name: "public-image",
      contentTypes: ["image/png", "image/jpeg", "image/gif", "image/webp"],
      maxSizeBytes: 10 * 1024 * 1024,
      visibility: "public",
    },
  ],
  auth: { required: false },
});
```

`auth: { required: false }` keeps this quickstart short: anyone can upload, and because every unauthenticated caller is the same `anonymous` principal, nobody owns those uploads afterwards. They are readable only when the policy is `public`, and nobody can delete or share them over HTTP. Configure `auth.resolveSession` before real users upload (see [Security](https://filefn.com/docs/core-concepts/security)).

## Catch-all route

Create `src/routes/filefn/[...path]/+server.ts`:

```ts
import type { RequestHandler } from "./$types";
import { fileFn } from "$lib/server/filefn";

const handle: RequestHandler = async ({ request, url }) => {
  const stripped = url.pathname.replace(/^\/filefn/, "") || "/";
  const forwarded = new Request(url.origin + stripped + url.search, request);

  const response = await fileFn.router.handle(forwarded);
  return response ?? new Response("Not Found", { status: 404 });
};

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
```

## Connect SvelteKit auth

Use `event.locals.session` to wire `auth.resolveSession`:

```ts
// src/lib/server/filefn.ts
export const fileFn = createFileFn({
  database: db,
  storage,
  policies,
  auth: {
    required: true,
    resolveSession: async (request) => {
      // Your shapes go here. Offline replays send the bearer access token your
      // server issued at sign-in and never cookies, so accept both.
      const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
      const session = bearer ? await verifyAccessToken(bearer) : await parseSessionCookie(request.headers.get("cookie"));
      if (!session) return null;
      return { principalId: session.userId, tenantId: session.tenantId };
    },
  },
});
```

## Client (browser)

```ts
// src/lib/filefn.ts
import { createFileFnClient } from "@filefn/client";

// One client per signed-in user; call dispose() on sign-out or an account switch.
// `readSession()` reads the session your app keeps current locally (for
// example a store updated on sign-in, sign-out and from other tabs): the
// offline queue calls it before every local read and staging, also offline,
// so it must not make a network request. Its `accessToken` is the token your
// server issued for that user at sign-in (sent as a bearer header), and its
// `tenantId` is the one your server's `resolveSession` returns for that token.
type LocalSession = { userId: string; tenantId?: string; accessToken: string };

export function createFilefnClient(signedIn: LocalSession, readSession: () => LocalSession | null) {
  // Copied now, so a session object your app later updates in place cannot change them.
  const { userId, tenantId } = signedIn;
  const client = createFileFnClient({
    // Absolute in a browser, so a <base href> cannot send the bearer token to another origin.
    baseUrl: typeof location === "undefined" ? "/filefn" : new URL("/filefn", location.origin).href,
    // Online requests authenticate only as this client's user, with no cookies
    // (another tab may switch the cookie); after a switch they fail instead of
    // acting for the new account.
    credentials: "omit",
    getAuthHeaders: (): Record<string, string> => {
      const session = readSession();
      if (session?.userId !== userId || session.tenantId !== tenantId) {
        throw new Error("Signed-in account changed: create a new FileFn client");
      }
      return { Authorization: `Bearer ${session.accessToken}` };
    },
    offline: {
      enabled: true,
      // Replays are pinned to this user and tenant, as the server resolves them.
      partition: { serviceId: "app", principal: { kind: "user", principalId: userId, tenantId } },
      // The live session (another tab may have switched it), not the captured one.
      currentPrincipal: () => {
        const session = readSession();
        return session ? { kind: "user", principalId: session.userId, tenantId: session.tenantId } : null;
      },
      // A token issued for exactly this principal: every queued replay sends
      // it and no cookies (another tab may switch the cookie).
      getAuthHeaders: (principal) => {
        const session = readSession();
        return principal.kind === "user" && session?.userId === principal.principalId && session.tenantId === principal.tenantId
          ? { Authorization: `Bearer ${session.accessToken}` }
          : null;
      },
    },
  });
  // Replays uploads queued earlier (before a reload, or offline) now, when the
  // connection returns and when another tab queues work. client.dispose() stops it.
  client.createOfflineSync().start();
  return client;
}
```

`offline.enabled` activates the OPFS-staged offline pipeline, scoped to that user — uploads started offline survive page reloads and replay on reconnect. Replays need the authenticated server from [Connect SvelteKit auth](#connect-sveltekit-auth): the `auth: { required: false }` server above refuses every replay (`401`), because an anonymous caller gets no idempotent replay. See [Core Concepts › Offline](https://filefn.com/docs/core-concepts/offline).

## Next steps

- [Frameworks › SvelteKit](https://filefn.com/docs/frameworks/sveltekit) — production wiring with hooks, typed cookies, and rate limiting.
- [Recipes › OPFS offline](https://filefn.com/docs/recipes/opfs-offline)
