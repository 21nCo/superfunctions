---
title: Data, storage and files
description: Choose a contract for database records, stored objects, or file upload workflows, then wire it to a provider.
---

Use the database adapter for queryable records, a storage adapter for object bytes, and the file provider contract for upload sessions and file versions. For example, a file library can keep an attachment's owner and object key in a database, save the bytes in a bucket, and expose a file ID to the rest of the app.

## Choose a contract

| Package | Use it for |
| --- | --- |
| [Database adapters](/docs/packages/data-files/db) | Creating, querying, updating, and deleting structured records through a shared interface. |
| [File workflows](/docs/packages/data-files/files) | Describing uploads, file metadata, upload sessions, and file versions in TypeScript. |
| [Object storage](/docs/packages/data-files/storage) | Reading, writing, and deleting objects with a shared contract for streams and provider capabilities. |

## Choose a storage provider

| Adapter | Where it fits |
| --- | --- |
| [Azure Blob Storage](/docs/packages/data-files/storage-azure) | An Azure Blob container, with adapter-generated SAS URLs when configured with a shared key. |
| [Google Cloud Storage](/docs/packages/data-files/storage-gcs) | A GCS bucket for server streams and signed URLs. |
| [Local filesystem](/docs/packages/data-files/storage-local) | A directory on a single host, especially for development and isolated tests. |
| [MinIO](/docs/packages/data-files/storage-minio) | A self-hosted S3-compatible endpoint. |
| [Cloudflare R2](/docs/packages/data-files/storage-r2) | An R2 binding in Workers or the R2 S3-compatible API. |
| [Amazon S3](/docs/packages/data-files/storage-s3) | An S3 bucket with AWS SDK credentials and optional endpoint configuration. |

Serve downloads through your app when authorization must happen on every request. For a direct browser transfer, choose an adapter that can sign the operation, authorize the caller and key, and then issue a short-lived URL. The [storage reference](/docs/packages/data-files/storage) explains how to check which operations an adapter supports.

See the [package map](/docs/packages) for release information across the whole library.
