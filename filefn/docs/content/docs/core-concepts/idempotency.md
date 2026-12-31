---
title: Idempotency
description: How filefn deduplicates upload-init calls and prevents accidental duplicate sessions.
---

# Idempotency

`POST /upload/init` is the only filefn endpoint where retries can produce wrong results — if a network blip causes the same init to run twice, you'd end up with two sessions, two `fileId`s, and two storage objects for the same logical upload.

filefn solves this with `x-idempotency-key`.

## How it works

Pass the header on `init`:

```http
POST /filefn/upload/init
x-idempotency-key: f9f1e51a-9a76-4c0a-9f96-3a5e1cdd2a8b
```

The server:

1. Computes a stable hash of the canonical request payload (`policy + fileName + size + mimeType + fileId + metadata`, plus the caller's owner and tenant).
2. Hashes the key with the caller's owner and tenant and looks the result up in `uploadSessions.scopedIdempotencyKey`, then among the caller's own sessions stored by [earlier servers](#sessions-stored-by-earlier-servers).
3. If a row exists with the **same** payload hash → return the existing session.
4. If a row exists with a **different** payload hash → fail with `FILEFN_IDEMPOTENCY_CONFLICT`.
5. Otherwise → create a new session and store the hashed key + payload hash.

A replayed session also reports its `status`. A `completed` one carries the stored `fileId` and `versionId` (a session completed by a server before 0.8 may carry neither; such a replay confirms nothing), and `versionConfirmed: true` while that version is still stored under its file, so the client confirms the file instead of uploading again, without needing read permission on it (when a file delete already marked the session, the replay gets `409 FILEFN_UPLOAD_ALREADY_COMPLETED` instead, and a direct `fileFn.createUploadSession` call reports `versionConfirmed: false`); `expired` (past its TTL) and `aborted` are final: a direct `uploadFile` rejects with `FILEFN_UPLOAD_SESSION_ENDED` (`details.status`), so start again with a new key, while the offline queue moves to a new key on its own.

An `in_progress` replay whose completion was already decided adds `completionStarted: true` (so does the session status): send no part, finish it with the completion call.

An offline replay (`@filefn/client`'s queue) also sends `x-filefn-replay-scope` on every `upload/init`, its first included: the scope of the owner and tenant it must act for (`rs_` and the hex SHA-256 of `["filefn-replay-scope", principalId, tenantId ?? null]` as JSON), which the response echoes as `replayScope`. A marked init whose caller is not authenticated or is the shared `anonymous` principal is refused with 401, also where auth is optional, and one whose caller has another owner or tenant with 409 `FILEFN_REPLAY_SCOPE_MISMATCH`; neither creates anything. Unmarked requests are unchanged.

Servers before 0.8 read the key only from the header. Servers 0.8 and 0.10.0 also accept an `idempotencyKey` in the JSON body (what `@filefn/client` 0.4 and earlier sent). When the server takes the key from the body, it warns that it will ignore body keys after the next minor release. Send the `x-idempotency-key` header. A header that is not empty is used first, and a request that also gives a body key must give the same value. An empty header counts as missing, except on a request with `x-filefn-replay-scope`, which is refused with 400. A body-only key (no header and no `x-filefn-replay-scope`, the pre-0.5 form) returns its session while parts can still be uploaded (`pending`, or `in_progress` with no completion started): such a client ignores the replay fields and signs parts `1..totalParts`, then completes. A session that completed or whose completion started is returned with `totalParts: 0`, so the client signs no part and its completion call returns (or finishes) the one publication (a completed session that recorded no version of its own gets `409 FILEFN_UPLOAD_ALREADY_COMPLETED`). For an aborted or expired session, which published nothing, or a different payload under the key, it gets a fresh session without the key, as servers before 0.8 did. The header form replays every outcome.

Unauthenticated (anonymous) callers get no idempotency: they all share one scope, and only the caller that created a session holds its `uploadSessionToken`, so a retry always creates a fresh session with its own token. The abandoned session expires on its own.

## Sessions stored by earlier servers

Before 0.10.0, `idempotencyKey` held the key: raw in 0.6 and earlier, hashed in 0.7 and 0.8. 0.10.0 stores new keys in `scopedIdempotencyKey` and only reads the old column, always requiring the session's owner and tenant to match the caller's. A raw key is matched whatever its shape, so one that looks like `idem_<sha256>` also replays its original session, unless a 0.7 or 0.8 server already started another session for a retry with it: that later session is then the one replayed. Another caller's old key never blocks or answers yours.

The expiry sweep clears the old key of a completed session once the session expires, up to 900 sessions per sweep; the session itself stays, and a later retry with that key starts a new upload. The new column needs a migration before 0.10.0 serves traffic: see [Schema](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/reference/schema.md#upgrade-to-schema-version-3).

## What's in the payload hash

```ts
{
  policy: string,
  fileName: string,
  size: number,
  mimeType: string,
  fileId: string | undefined,
  metadata: Record<string, JSONValue> | undefined,
}
```

`metadata` is hashed as `JSON.stringify` writes it, property order included, and an omitted `metadata` hashes differently from `{}`. Send the same metadata, in the same order, on every retry.

## Why this matters

- **Accidental double-clicks** — a user double-clicks the upload button. Both requests hit `/upload/init`. Without idempotency, you get two sessions. With it, both clients converge on the same session.
- **Mobile network blips** — the client sent the request, the server processed it, the response was lost. The client retries with the same key. The server returns the cached session.
- **OPFS-staged offline retries** — the offline pipeline retries with a stable key for the staged upload.

## When *not* to set the key

If you legitimately want two distinct uploads of the same content (e.g. backing up the same file twice), don't reuse the key. The default behaviour is to mint a fresh session per init request when no key is sent.

## Bundled clients

`@filefn/client`, the Python client, and the Swift client all generate stable idempotency keys per `uploadFile(...)` call automatically. You can override:

```ts
// Persist both before the first attempt, and pass the same pair on every retry.
const fileId = saved.fileId ?? generateFileId();
const idempotencyKey = saved.idempotencyKey ?? `upload-${fileId}`;
client.uploadFile({ policy: "public-image", file, fileId, idempotencyKey });
```

Useful when your app has its own retry logic and wants to stitch retries to a particular logical upload. The server matches a replay on the key *and* the request, file ID included: a retry without `fileId` gets a newly generated one and is refused with `FILEFN_IDEMPOTENCY_CONFLICT`. A key is 1-255 visible ASCII characters (it travels in the `x-idempotency-key` header); anything else throws `FILEFN_INVALID_IDEMPOTENCY_KEY` before a request is sent.

Offline, your key becomes the prefix of each staged generation's own key (`<key>:<operation id>`), so a later generation, or a re-staging after a cancel, never replays an earlier generation's session. That prefix is limited to 1-200 visible ASCII characters: an offline `uploadFile` with a longer key throws `FILEFN_INVALID_IDEMPOTENCY_KEY`.

## Idempotency vs. dedup

These are different.

- **Idempotency** prevents accidental duplicate *sessions*. It runs at the protocol layer.
- **Dedup** is about duplicate *storage objects*. It is switched off in this version: every upload keeps its own stored copy. See [Dedup](https://filefn.com/docs/core-concepts/dedup).
