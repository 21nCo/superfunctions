---
title: "@filefn/viewer"
description: Framework-agnostic render-intent resolver utilities for filefn clients.
---

# @filefn/viewer

```bash
npm install @filefn/viewer
```

The npm package supports the direct examples on this page. The [scoped cache setup](#scoped-cache-setup), including `createViewerResolver(client, options)` and `resolveViewerSource({ resolver, ... })`, is unreleased. To use it, build both SDKs from the same [Superfunctions `dev` checkout](https://github.com/21nCo/superfunctions/tree/dev). Run these commands from the checkout root with Node.js 22 and the repository's pnpm version.

```bash
pnpm --filter '@filefn/client...' --filter '@filefn/viewer...' install --frozen-lockfile
pnpm --filter @filefn/client --filter @filefn/viewer run build
filefn_packages=$(mktemp -d)
pnpm -C filefn/client pack --out "$filefn_packages/filefn-client.tgz"
pnpm -C filefn/viewer pack --out "$filefn_packages/filefn-viewer.tgz"
```

In the same shell, change to your app's directory and install the two tarballs before using the [scoped example below](#scoped-cache-setup).

```bash
npm install "$filefn_packages/filefn-client.tgz" "$filefn_packages/filefn-viewer.tgz"
```

`@filefn/viewer` ships two helpers that sit on top of any `FileFnClientLike` instance:

- `createViewerResolver(client, options?)` — wraps `client.resolveRenderable` and accepts an optional host-created descriptor cache.
- `resolveViewerSource({ client, fileId, intent, versionId?, preferLocal? })` — turns a `RenderDescriptor` into a `ViewerSource` with `revoke?()` for blob cleanup. Pass `resolver` in place of `client` to use a resolver created by `createViewerResolver`.

## `createViewerResolver`

```ts
import { createViewerResolver } from "@filefn/viewer";
import { createFileFnClient } from "@filefn/client";

const client = createFileFnClient({ baseUrl: "/filefn" });
const resolver = createViewerResolver(client);

const descriptor = await resolver.resolve({
  fileId,
  intent: "preview",
  preferLocal: true,
});
```

Without a cache, `resolver.resolve` forwards requests to `client.resolveRenderable`. A custom HTTP client can implement `FileFnClientLike` and use the same helpers.

```ts
interface FileFnClientLike {
  resolveRenderable(input: {
    fileId: string;
    intent: RenderIntent;
    versionId?: string;
    preferLocal?: boolean;
  }): Promise<RenderDescriptor>;
}
```

### Scoped cache setup

To opt in, create a dedicated `createDownloadDescriptorCache` for the resolver. With an active signed-in scope, remote `preview` and `download` requests go through this cache. Requests for the current version (no `versionId`) use the scoped loader every time. A pinned descriptor can be reused while it is ready, has a remote source and remains within its allowed lifetime. With no active scope, or for `thumbnail`, `full` or `preferLocal: true` requests, the resolver calls the client directly. See [Session scope and invalidation](#session-scope-and-invalidation) for sign-out, tenant-switch and loader binding rules.

```ts
import {
  createDownloadDescriptorCache,
  type DownloadDescriptorAuthHeadersProvider,
  type DownloadDescriptorResolver,
  type PolledDownloadDescriptorCacheScope,
} from "@filefn/client";
import {
  createViewerResolver,
  resolveViewerSource,
  type FileFnClientLike,
  type RenderDescriptor,
} from "@filefn/viewer";

// Supply these from your app's client, session and
// authenticated render transport.
declare const client: FileFnClientLike;
declare const getScope: () =>
  PolledDownloadDescriptorCacheScope | null;
declare const subscribeScope: (
  onScopeChange: () => void,
) => () => void;
declare const getAuthHeaders:
  DownloadDescriptorAuthHeadersProvider;
declare const loadAuthenticatedRender:
  DownloadDescriptorResolver<RenderDescriptor>;
declare const fileId: string;
declare const versionId: string;

const resolver = createViewerResolver(client, {
  createDescriptorCache: ({
    validate,
    shouldCache,
    wrapLoader,
  }) =>
    createDownloadDescriptorCache({
      getScope,
      subscribeScope,
      getAuthHeaders,
      validate,
      shouldCache,
      resolve: wrapLoader(loadAuthenticatedRender),
    }),
});

const source = await resolveViewerSource({
  resolver,
  fileId,
  versionId,
  intent: "preview",
});

// When the host tears down this viewer:
source.revoke?.();
resolver.dispose();
```

Pass the supplied `validate` and `shouldCache` policy to the cache and use `wrapLoader` to check the descriptor against the requested file, pinned version and intent before storage. Return `descriptor` and any accompanying fields as plain data. If `descriptor` is a getter, the wrapper rejects the response without calling the getter, even if its first read would match the request. The rejected response creates no cache entry, so a retry can call the loader again. For reuse, supply an authoritative `expiresAt` or `ttlMs` in the loader result, or configure a host lifetime bound tied to the signer. Call `dispose()` when tearing down the viewer or replacing its resolver to clear the dedicated cache and invalidate pending results.

### Session scope and invalidation

The host supplies the session scope and credentials. Select the FileFn authority, principal and optional tenant from trusted host state. Return `null` from `getScope` when signed out, and use a fresh session generation for each authenticated session. In `subscribeScope`, notify the cache synchronously after each change to that state and return a function that removes the listener. Each notification lets the cache clear old entries and invalidate in-flight results, including when the host switches away from a tenant and back between lookups.

The authenticated loader uses the request's scope-bound credentials and `credentials` mode. It must honor the supplied abort signal and enforce its own deadline. The cache's `timeoutMs` is for the built-in transport only. If the cache has no `verifyBinding` callback, the loader must verify which session authorized the response and return that scope as `authenticatedScope`. If the host configures `verifyBinding` to verify the response's session binding, the loader may omit `authenticatedScope`. Copying the requested scope into an unverified response does not establish a binding.

## `resolveViewerSource`

```ts
import { resolveViewerSource, type ViewerSource } from "@filefn/viewer";

const source: ViewerSource = await resolveViewerSource({
  client,
  fileId,
  intent: "preview",
  preferLocal: true,
});

if (source.placeholderKind) {
  showPlaceholder(source.placeholderKind);
} else if (source.url) {
  showBytes(source.url, source.headers);
}

// Later:
source.revoke?.(); // clean up blob: URLs created by OPFS preview
```

`ViewerSource` flattens the `source.mode` discriminated union into a single shape:

```ts
interface ViewerSource {
  fileId: string;
  versionId: string;
  intent: RenderIntent;
  state: RenderState;
  mimeType: string;
  name: string;
  size: number;
  url?: string;
  headers?: Record<string, string>;
  placeholderKind?: RenderPlaceholderKind;
  warnings?: string[];
  revoke?: () => void;
}
```

`revoke()` calls `URL.revokeObjectURL(url)` for `blob:` URLs (typically pending-local OPFS previews). Always call it when you're done with the URL to avoid leaking memory.

## Why a separate package?

Two reasons:

1. **Framework-agnostic** — the same helpers work in React, Svelte, Vue, vanilla JS. None of them depend on a UI library.
2. **Smaller dependency surface** — packages that only need to render renderables don't pull in OPFS, HEIC preprocessing, or the upload pipeline.

For most apps, `@filefn/client` already includes everything you need. `@filefn/viewer` is for the rare case where you've split rendering from uploading.

## See also

- [Render intents](https://filefn.com/docs/core-concepts/render-intents).
- [@filefn/client](https://filefn.com/docs/sdk/client) — `client.resolveRenderable` directly.
