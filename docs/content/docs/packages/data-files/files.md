---
package: "@superfunctions/files"
description: Share TypeScript contracts for file metadata, uploads, and file providers.
---

Use this package when your application works with file names, upload sessions, and versions. It provides types for the file-facing workflow. Your service implements the provider and decides how to authenticate callers, persist metadata, and store bytes.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/files
```

## Describe an upload

```ts
import type { FileUpload } from "@superfunctions/files";

const upload: FileUpload = {
  file: new TextEncoder().encode("Hello\n"),
  name: "hello.txt",
  mimeType: "text/plain",
};

console.log(upload.name);
```

A `FileUpload` can carry a `File`, `Blob`, or `Uint8Array`. Supply a file name and, when known, the MIME type. These are inputs to your application's upload flow.

## Main exports

| Type | Purpose |
| --- | --- |
| `FileUpload` | Carries the data, name, and optional MIME type and metadata for a file to upload. |
| `FileMetadata` | Describes a file's ID, name, byte size, MIME type, timestamps, and optional metadata. |
| `FileProvider` | Defines upload sessions, part signing and completion, and file lookup, listing, and deletion. Completing an upload session returns a file ID and version ID. |
| `FileProviderContext` | Carries optional principal, tenant, and request IDs that your provider can use for authorization and request tracing. |

See the [type definitions](https://github.com/21nCo/superfunctions/blob/dev/packages/files/src/types.ts), the [storage contract](/docs/packages/data-files/storage) for bytes, and the [database adapter](/docs/packages/data-files/db) for metadata records.
