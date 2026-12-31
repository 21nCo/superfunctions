---
title: Adapters
description: filefn talks to the outside world through three adapter interfaces — storage, db, and processors. Each one is a small, well-defined contract you can swap.
---

# Adapters

filefn is built on three adapter interfaces:

| Interface | Owns | Bundled implementations |
| --- | --- | --- |
| `StorageAdapter` | Where bytes live and how they're addressed. | local FS, S3, GCS, Azure Blob, R2, MinIO |
| `Adapter` (db) | Where rows live (sessions, files, versions, artifacts, grants, share links). | memory, Drizzle, Postgres, SQLite, MySQL |
| `Processor` | Post-upload work (thumbnails, OCR, video transcode). | thumbnails, PDF previews, OCR, video, audio, image transforms, compression |

The kernel never reaches outside these contracts. If you can implement them, filefn can run on your stack.

## Pages in this section

- [Storage adapters overview](https://filefn.com/docs/adapters/storage)
- [Local FS](https://filefn.com/docs/adapters/storage-local) — dev / single-instance.
- [S3](https://filefn.com/docs/adapters/storage-s3) — production bucket on AWS.
- [GCS](https://filefn.com/docs/adapters/storage-gcs) — production bucket on Google Cloud.
- [Azure Blob](https://filefn.com/docs/adapters/storage-azure) — production bucket on Azure.
- [Cloudflare R2](https://filefn.com/docs/adapters/storage-r2) — S3-compatible R2.
- [MinIO](https://filefn.com/docs/adapters/storage-minio) — self-hosted S3-compatible.
- [DB adapters overview](https://filefn.com/docs/adapters/db)
- [Memory](https://filefn.com/docs/adapters/db-memory) — tests, CI, ephemeral demos.
- [Drizzle](https://filefn.com/docs/adapters/db-drizzle) — Drizzle ORM with PG/SQLite/MySQL.
- [Postgres](https://filefn.com/docs/adapters/db-postgres) — PostgreSQL through Drizzle and `pg`.
- [SQLite](https://filefn.com/docs/adapters/db-sqlite) — local file or in-memory.
- [Processors](https://filefn.com/docs/adapters/processors) — bundled processor catalog.

## See also

- [Reference › Schema](https://filefn.com/docs/reference/schema) — tables every db adapter must support.
- [Core Concepts › Storage targets](https://filefn.com/docs/core-concepts/storage-targets) — multi-adapter routing.
