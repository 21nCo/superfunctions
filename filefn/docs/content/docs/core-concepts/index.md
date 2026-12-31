---
title: Core Concepts
description: How filefn is wired — upload sessions, multipart, policies, render intents, the canonical envelope/error model, share links, grants, dedup, offline, events, and security.
---

# Core Concepts

filefn has a small set of concepts that compose into the whole runtime. Read these once and the rest of the docs will feel obvious.

## The shape of the kernel

Every server boots through `createFileFn(config)` (TypeScript) or `create_file_fn(config)` (Python). The return value is a `FileFn` object that exposes:

- `router` — a single `Request → Response | null` handler that routes everything under `/`. You mount it under any prefix you want (`/filefn` is the canonical choice).
- `events` — a strongly-typed event emitter (`upload.started`, `part.recorded`, `file:uploaded`, …).
- `definePolicy(name, policy)` — register or override a policy at runtime.
- `getSchema()` — the canonical schema (7 tables) for migrations.
- A `FileProvider` interface (`createUploadSession`, `getUploadSessionStatus`, …) for direct programmatic use without going through HTTP.

## The conceptual map

```mermaid
flowchart LR
  subgraph Client
    UI[Browser / Mobile]
    UI --> Client[@filefn/client]
  end

  subgraph Server
    Client -- HTTP --> Router[fileFn.router]
    Router --> Upload[Upload sessions]
    Router --> Files[Files / versions]
    Router --> Shares[Share links]
    Router --> Grants[Permissions]
    Router --> Processing[Processing]
    Router --> Policies[Policies]
    Router --> Quota[Quota]
  end

  subgraph Adapters
    Storage[StorageAdapter]
    DB[Adapter]
    Authorizer[Authorizer]
    QuotaProvider[QuotaProvider]
    Processors[Processors]
  end

  Upload --> Storage
  Upload --> DB
  Files --> Storage
  Files --> DB
  Shares --> Storage
  Shares --> DB
  Grants --> DB
  Grants --> Authorizer
  Processing --> Storage
  Processing --> DB
  Processing --> Processors
  Quota --> QuotaProvider
```

## What to read next

- [Architecture](https://filefn.com/docs/core-concepts/architecture) — what each subsystem does and why it's separated.
- [Upload sessions](https://filefn.com/docs/core-concepts/upload-sessions) — the lifecycle of a single upload from `init` to `complete`.
- [Multipart](https://filefn.com/docs/core-concepts/multipart) — how chunk size, parts, and modes (signed-URL vs. proxy) are negotiated.
- [Idempotency](https://filefn.com/docs/core-concepts/idempotency) — why `x-idempotency-key` is the right hammer for accidental double-clicks and resumed sessions.
- [Policies](https://filefn.com/docs/core-concepts/policies) — gating uploads by content type, size, visibility, and storage target.
- [Visibility](https://filefn.com/docs/core-concepts/visibility) — `public` / `private` / `shared` and how each affects download URLs.
- [Storage targets](https://filefn.com/docs/core-concepts/storage-targets) — durable / temporary tiers and per-policy artifact targets.
- [Render intents](https://filefn.com/docs/core-concepts/render-intents) — `thumbnail` / `preview` / `full` / `download` and the placeholder fallback.
- [Artifacts](https://filefn.com/docs/core-concepts/artifacts) — the processing pipeline output model.
- [Dedup](https://filefn.com/docs/core-concepts/dedup) — every upload keeps its own stored copy in this version.
- [Grants](https://filefn.com/docs/core-concepts/grants) — per-user / per-tenant permission grants.
- [Share links](https://filefn.com/docs/core-concepts/share-links) — tokenised, optionally auth-required, optionally download-capped.
- [Offline](https://filefn.com/docs/core-concepts/offline) — OPFS staging, automatic resume, and pending-local previews.
- [Events](https://filefn.com/docs/core-concepts/events) — the canonical event catalog and redaction rules.
- [Errors](https://filefn.com/docs/core-concepts/errors) — every error code, with HTTP status and recovery advice.
- [Observability](https://filefn.com/docs/core-concepts/observability) — logging, request IDs, secret redaction.
- [Rate limiting](https://filefn.com/docs/core-concepts/rate-limiting) — per-route windowing on top of `@superfunctions/middleware`.
- [Security](https://filefn.com/docs/core-concepts/security) — what filefn protects, what it doesn't, and the threat model.
