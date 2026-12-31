---
title: "@filefn/client"
description: The browser / Node / Bun / Deno client SDK — uploadFile, resumeUpload, resolveRenderable, OPFS offline, HEIC preprocessing.
---

# @filefn/client

```bash
npm install @filefn/client
```

## `createFileFnClient`

Use the tenant ID FileFn resolves for the user. Read the current account and replay token from your app's live local session.

```ts
// offline-client.ts
import { createFileFnClient } from "@filefn/client";

// Copied, so a session object updated in place cannot change this client's account.
const { userId, tenantId } = session;

function headersFor(id: string, tenant?: string): Record<string, string> | null {
  const live = readLocalSession();
  return live?.userId === id && live.tenantId === tenant
    ? { Authorization: `Bearer ${live.accessToken}` }
    : null;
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
  retryOptions: { maxRetries: 5, baseDelayMs: 500, maxDelayMs: 30_000 },
  offline: {
    enabled: true,
    partition: { serviceId: "app", principal: { kind: "user", principalId: userId, tenantId } },
    currentPrincipal: () => {
      const live = readLocalSession();
      return live ? { kind: "user", principalId: live.userId, tenantId: live.tenantId } : null;
    },
    // Queued replays send only a token issued for the partition's principal.
    getAuthHeaders: (principal) =>
      principal.kind === "user" ? headersFor(principal.principalId, principal.tenantId) : null,
  },
  preprocessing: {
    heic: { enabled: true },
  },
});
```

## `FileFnClient` interface

```ts
interface FileFnClient {
  uploadFile(input: UploadInput): UploadHandleWithFileId;
  resumeUpload(uploadSessionId: string, file: Blob, options?: { uploadSessionToken?: string; fileId?: string }): UploadHandle;

  getFile(fileId: string): Promise<Record<string, unknown>>;
  listArtifacts(fileId: string): Promise<ArtifactDescriptor[]>;
  downloadUrl(fileId: string, options?: { versionId?: string }): Promise<string>;
  downloadArtifact(fileId: string, artifactId: string): Promise<string>;
  resolveRenderable(input: { fileId: string; intent: RenderIntent; versionId?: string; preferLocal?: boolean }): Promise<RenderDescriptor>;
  deleteFile(fileId: string): Promise<void>;
  getPendingLocalDescriptor(fileId: string): Promise<PendingLocalDescriptor | null>;
}
```

## `UploadHandle`

```ts
interface UploadHandle {
  uploadSessionId: string;
  uploadSessionToken?: string;
  fileId?: string;
  onProgress(callback: (progress: UploadProgress) => void): void;
  abort(): void;
  done(): Promise<UploadResult>;
}

interface UploadProgress {
  bytesUploaded: number;
  bytesTotal: number;
  partsCompleted: number;
  totalParts: number;
}
```

`uploadFile` returns `UploadHandleWithFileId` (the file id is generated client-side, before the upload starts, so you can use it immediately for optimistic UI).

`resumeUpload` returns a plain `UploadHandle` (no fileId until the resumed session completes).

## Uploading

```ts
const handle = client.uploadFile({
  policy: "public-image",
  file,
  fileName: "avatar.png",
  metadata: { source: "camera-roll" },
  idempotencyKey: "stable-key-from-your-app", // optional
});

handle.onProgress(({ bytesUploaded, bytesTotal, partsCompleted, totalParts }) => {
  setProgress((bytesUploaded / bytesTotal) * 100);
});

try {
  const { fileId, versionId } = await handle.done();
} catch (error) {
  if (error.name === "AbortError") {
    // user cancelled
  }
}
```

## Resuming

```ts
const handle = client.resumeUpload(uploadSessionId, file, {
  uploadSessionToken: storedToken,
  fileId: storedFileId,
});

await handle.done();
```

Useful when:

- the user closed the tab during a large upload (you persisted the session id + token in `localStorage`).
- the offline pipeline isn't enabled but you're rolling your own.

## Render intents

```ts
const renderable = await client.resolveRenderable({
  fileId,
  intent: "preview",
  preferLocal: true,
});
```

`renderable` is a `RenderDescriptor`. Switch on `state`:

- `ready` → render `source.url`.
- `processing` → show a placeholder, refresh later.
- `pending-local` → render the local OPFS URL.
- `unsupported` → show a placeholder; never poll.

See [Render intents](https://filefn.com/docs/core-concepts/render-intents).

## OPFS offline

`offline: { enabled: true, partition, currentPrincipal, getAuthHeaders }` activates the OPFS pipeline (all three are required for offline staging with the built-in transport, else `FILEFN_OFFLINE_PARTITION_REQUIRED`, `FILEFN_OFFLINE_PRINCIPAL_CHECK_REQUIRED` or `FILEFN_OFFLINE_CREDENTIALS_REQUIRED`; a guest partition needs `offline.uploader` instead of `getAuthHeaders`). `currentPrincipal` must answer from local state without a network request. Replays never send cookies, so `getAuthHeaders(principal)` returns a token issued for that principal. Each replay is pinned from its first `upload/init` to the server account `offline.replayAccount(principal)` names (by default the partition principal's `principalId` and `tenantId`); credentials of no account or another one create nothing. See [Features › Offline](https://filefn.com/docs/features/offline) for the details.

## HEIC preprocessing

`preprocessing.heic.enabled: true` (default) transcodes HEIC inputs to JPEG. See [Features › HEIC](https://filefn.com/docs/features/heic).

## Retry policy

```ts
const client = createFileFnClient({
  baseUrl: "/filefn",
  retryOptions: {
    maxRetries: 5,
    baseDelayMs: 500,
    maxDelayMs: 30_000,
  },
});
```

The client retries:

- network errors
- 5xx responses
- `FILEFN_RATE_LIMITED` (with backoff to `details.resetAt`)

It does *not* retry:

- 4xx errors that aren't rate-limited (idempotency conflicts, policy violations, auth failures)
- aborted uploads

The retry helpers are exported for direct use:

```ts
import { withRetry, isRetryableError, computeDelay, resolveRetryOptions } from "@filefn/client";
```

## Preprocessors

```ts
import { createHeicPreprocessor, type UploadPreprocessor } from "@filefn/client";

const customPreprocessor: UploadPreprocessor = {
  name: "rotate",
  async process(input, ctx) {
    if (input.mimeType.startsWith("image/")) {
      const rotated = await rotate(input.file, 90);
      return {
        file: rotated,
        mimeType: input.mimeType,
        fileName: input.fileName,
      };
    }
    return null; // don't transform
  },
};

const client = createFileFnClient({
  baseUrl: "/filefn",
  preprocessing: { preprocessors: [customPreprocessor] },
});
```

## Errors

```ts
import { FileFnHttpError } from "@filefn/client";

try {
  // ...
} catch (error) {
  if (error instanceof FileFnHttpError) {
    console.log(error.code, error.status, error.details);
  }
}
```

`FileFnHttpError` exposes:

- `code: string` — the canonical error code.
- `status: number` — the HTTP status.
- `message: string`.
- `details?: Record<string, unknown>`.
- `requestId?: string`.

## See also

- [Quickstart › SvelteKit](https://filefn.com/docs/quickstart/sveltekit) — typical client wiring.
- [Recipes › OPFS offline](https://filefn.com/docs/recipes/opfs-offline).
