---
title: Deduplication
description: Every upload keeps its own stored copy in FileFn server 0.10.0.
---

# Deduplication

In `@filefn/server` 0.10.0 every upload keeps its own stored copy, also when an equal file is already stored. Sharing one stored copy between equal uploads is switched off in this version.

## The option

```ts
const fileFn = createFileFn({
  database: db, storage,
  dedup: { enabled: true },
});
```

`dedup.enabled` stays valid, so you do not have to change your configuration. It has no effect on storage. The server logs one warning about it when it starts. With the option on, FileFn still reads each completed upload once and records its SHA-256 checksum in `fileVersions.checksumSha256Base64`. Downloads use that checksum for their `ETag`.

## Copies shared by an earlier version

Files that already share a stored copy stay as they are and stay readable. FileFn looks for other users of a stored object before it deletes the object, so the shared copy stays until the last file that uses it is deleted. No migration is needed.

To find shared copies, look for `fileVersions` rows with the same `storageKey`.

## Storage use

Plan storage for one object per upload. Equal files uploaded after the update to 0.10.0 are stored once for each upload.
