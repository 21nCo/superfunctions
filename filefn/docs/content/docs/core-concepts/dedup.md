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

`dedup.enabled` stays valid, so you do not have to change your configuration. It has no effect on storage. The server logs one warning about it when it starts. With the option on, FileFn still reads each completed upload once and records its SHA-256 checksum in `fileVersions.checksumSha256Base64`. The storage adapter has to support streaming downloads (`openDownloadStream`), or the completion fails. Proxy downloads use that checksum for their `ETag` when the version also has a recorded storage target (`fileVersions.storageTarget`).

## Copies shared by an earlier version

Files that already share a stored copy stay as they are and stay readable. FileFn looks for other users of a stored object before it deletes the object, so the shared copy stays until the last file that uses it is deleted. The shared copies themselves need no migration. The update to 0.10.0 does need the [upgrade to schema version 3](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/reference/schema.md#upgrade-to-schema-version-3) before the server starts.

To find shared copies, look for `fileVersions` rows with the same `storageKey` in the same store; this is only for looking, not for deciding what to delete. The store is the row's `storageTarget`; for an older row without one, it is the storage target of the file's policy. The same key in two stores is two separate objects. If your storage adapter has only one store, comparing the keys is enough.

## Storage use

Plan storage for one object per upload. Equal files uploaded after the update to 0.10.0 are stored once for each upload.
