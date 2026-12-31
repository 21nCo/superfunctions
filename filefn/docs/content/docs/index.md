---
title: FileFn
description: Self-hosted, framework-agnostic file uploads, storage, and processing for TypeScript, Python, and Swift. Resumable uploads, signed URLs, share links, OPFS offline, and a built-in processing pipeline — opt in to what you need.
---

# FileFn

**FileFn** is a self-hosted file kernel you mount on the stack you already have. Configure storage and a database adapter, mount the router on your HTTP framework, and call it from typed clients on web, mobile, and Python backends. It runs anywhere Node, Bun, or Python runs.

**Status:** the server and JavaScript client are in beta. The client talks to a
FileFn server you run. The Python package is in alpha, and Swift packages are
available from the repository's `dev` branch.

It is intentionally _unopinionated_ where it matters and _opinionated_ where it pays off:

- **Bring your own storage.** filefn talks to any `StorageAdapter` from `@superfunctions/storage` — local disk, S3, GCS, Azure Blob, Cloudflare R2, or a MinIO endpoint. Multipart, signed URLs, and proxy downloads are negotiated at the adapter layer.
- **Bring your own database.** Files, versions, sessions, parts, permissions, shares, and artifacts are stored through a pluggable adapter contract. In-memory, Drizzle, raw Postgres, or SQLite — all work today.
- **Switch on what you need.** Uploads, versions, policies, grants, and share links are built in (`shares: { enabled: false }` removes the share-link routes). Processing, quotas, and rate limits run only when configured.
- **Type-safe end to end.** `@filefn/server` (Node), `@filefn/client` (browsers/Node), `filefn` on PyPI, and `FileFnClient` (a SwiftPM product in the repository's root package) speak the same envelopes, error codes, and routes — derived from a single OpenAPI contract.
- **Resumable by design.** Multipart upload sessions, idempotency keys, anonymous upload session tokens, OPFS-staged offline uploads, HEIC preprocessing, and proxy-mode downloads are wired in by default.
- **Observable by default.** Every meaningful action emits a structured event (`upload.started`, `part.recorded`, `file:uploaded`, `processing.completed`, …) through a single emitter. Sensitive values — signed URLs, session tokens, auth headers — are redacted before they leave the kernel.

## Pick where to start

If you have **15 minutes**, follow the [Getting Started](https://filefn.com/docs/getting-started) tutorial to set up FileFn on Hono, configure policies, and upload your first file.

If you want a **per-stack quickstart**, jump to [Quickstart](https://filefn.com/docs/quickstart) for setup recipes scoped to your framework: Node + Hono, Bun, Express, SvelteKit, Next.js App Router, FastAPI, Flask, or Swift on iOS.

If you're **comparing tools**, the highlights below are a cheatsheet against UploadThing, Uppy server, S3-direct uploads, and rolling your own.

## What's included

| Capability | What it gives you | Where it lives |
| --- | --- | --- |
| Multipart uploads | Session-based multipart uploads with signed-URL or proxy modes, anonymous session tokens, part dedup, and idempotency | bundled in `@filefn/server` |
| Resumable / offline uploads | OPFS staging in the browser, automatic resume on reconnect, HEIC → JPEG transcoding | bundled in `@filefn/client` |
| Versioning | Every upload becomes a new `fileVersion`; downloads can target a specific version | bundled |
| Share links | Tokenised, time-limited, optionally auth-required, optionally download-capped public links | on by default; `shares: { enabled: false }` removes the routes; `shares.requireAuth` makes links created from then on require sign-in; links never expire unless given `expiresAt` or capped by `shares.maxTtlSeconds` |
| Permissions / grants | Per-user / per-tenant grants (`canRead`, `canWrite`, `canDelete`, `canShare`) with TTLs | always mounted; only the file's owner manages its grants |
| Storage policies | Named policies that gate `contentTypes`, `maxSizeBytes`, `visibility`, storage targets, and storage path layout | bundled |
| Quotas | Pluggable `QuotaProvider` that participates in upload-session sizing checks and emits `FILEFN_QUOTA_EXCEEDED` | opt-in via `quota` |
| Rate limiting | Per-route limits (uploadInit/sign/complete, download, shareDownload, artifactDownload) on top of `@superfunctions/middleware` | opt-in via `rateLimit` |
| Processing pipeline | Thumbnails, PDF previews, OCR, image transforms, audio waveforms, video posters/transcodes — composable processors with stable artifacts | opt-in via `processing.enabled` |
| Render intents | Single `getRenderable` API that picks the right artifact (thumbnail/preview/full/download) and falls back to placeholders | bundled |
| Checksums | SHA-256 checksum of each completed upload. Every upload keeps its own stored copy in this version | opt-in via `dedup.enabled` |
| Native handoff | WKWebView bridge with asset-handle uploads, native preview URLs, and a stable handshake protocol | `@filefn/swift-bridge` + `FileFnWebViewBridgeHost` |
| OpenAPI | One OpenAPI 3.1 client contract shared by the Node, Python and Swift SDKs | [API reference](https://filefn.com/docs/api) |

## SDK matrix

| SDK | Package | Server / Client | Status |
| --- | --- | --- | --- |
| Server kernel (Node) | `@filefn/server` | Server | Beta |
| Browser client | `@filefn/client` | Browser, Node, Bun, Deno | Beta |
| Python kernel | `filefn` (PyPI) | FastAPI, Flask, Starlette | Alpha |
| Swift client | `FileFnClient` (SwiftPM) | iOS, macOS — bearer + native handoff | No tagged release; install from `dev` |
| SwiftUI helpers | `FileFnSwiftUI` (SwiftPM) | iOS, macOS | No tagged release; install from `dev` |
| WKWebView bridge | `FileFnWebViewBridgeHost` + `@filefn/swift-bridge` | iOS, macOS, JS | Swift side from `dev` |
| Processing | `@filefn/processing` | Server | Beta |
| Viewer | `@filefn/viewer` | Browser, Node | Beta |

## How is this different from…

- **UploadThing / Uploadcare / Cloudinary** — those are hosted products. FileFn is an open-source kernel that runs in your own backend with your own storage.
- **Direct S3 client uploads** — direct uploads work until you need versioning, server-side processing, share links, OPFS-backed offline mode, or a real permission model. filefn keeps the signed-URL path-of-least-resistance and adds everything else when you turn it on.
- **Uppy / TUS / FilePond servers** — those are upload servers. filefn is an upload server _plus_ a downstream model: storage targets per policy, deterministic storage paths, processing artifacts, share-link tokens, render intents, and a Swift native bridge.
- **Roll your own** — FileFn already handles the parts that take longest to get right: resumable sessions, idempotency, offline recovery and processing.

## Where to go next

- [Getting Started](https://filefn.com/docs/getting-started) — install, configure, and upload your first file.
- [Quickstart](https://filefn.com/docs/quickstart) — per-framework setup walkthroughs.
- [Core Concepts](https://filefn.com/docs/core-concepts) — upload sessions, policies, render intents, the canonical envelope/error model, and the offline pipeline.
- [Features](https://filefn.com/docs/features) — every bundled feature documented end to end.
- [SDKs](https://filefn.com/docs/sdk) — `@filefn/server`, `@filefn/client`, the Python package, Swift, the WKWebView bridge, and the viewer.
- [Adapters](https://filefn.com/docs/adapters) — storage, database, and processing adapters.
- [Frameworks](https://filefn.com/docs/frameworks) — Hono, Express, Bun, SvelteKit, Next.js, FastAPI, Flask.
- [Recipes](https://filefn.com/docs/recipes) — copy-pasteable solutions for common flows.
- [API Reference](https://filefn.com/docs/api) — OpenAPI-backed endpoint documentation, derived from the canonical client contract.
- [Administration](https://filefn.com/docs/admin) — scoped FileFn operations for your own admin console.
- [AI resources](https://filefn.com/docs/ai-resources) — `llms.txt`, MCP, and Skills for coding assistants.
