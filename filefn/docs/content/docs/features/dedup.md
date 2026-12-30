---
title: Dedup
description: What dedup.enabled does in FileFn server 0.10.0.
---

# Dedup

In `@filefn/server` 0.10.0 `dedup.enabled` does not share stored copies: every upload keeps its own. See [Core Concepts › Deduplication](../core-concepts/dedup) for what that means for files that already share one.

## With `dedup.enabled: true`

- The option is accepted, and the server logs one warning that it has no effect on storage in this version.
- Completing an upload reads the stored object once and records its SHA-256 checksum on the version. The storage adapter has to support streaming downloads (`openDownloadStream`), or the completion fails.

With the option off, which is the default, no checksum is computed.

## Cleanup

`deleteFile` and the expiry cleanup look for other users of a stored object before they delete it. That also covers objects an earlier version shared between files. If your own code deletes stored objects, first make sure that nothing else uses the object:

- No other `fileVersions` or `fileArtifacts` row has the same `storageKey` in the same store.
- No upload that is still being finished names it: check the `storageKey` in `completionPublication` of every `uploadSessions` row with the status `publishing`. Such an upload can use an object before any `fileVersions` row names it.
