---
title: Recipes
description: Production-tested filefn patterns — opinionated, end-to-end, copy-and-adjust.
---

# Recipes

Each recipe is a complete, production-tested pattern for a real problem. Copy it, adjust it, ship it.

| Recipe | Solves |
| --- | --- |
| [Image uploads](https://filefn.com/docs/recipes/image-uploads) | Avatars, gallery covers, attachments — with thumbnails, EXIF stripping, HEIC handling. |
| [Document uploads](https://filefn.com/docs/recipes/document-uploads) | PDF, DOCX, plain text — with previews and OCR. |
| [Video uploads](https://filefn.com/docs/recipes/video-uploads) | Long-running video uploads with poster frames and transcoding. |
| [OPFS offline](https://filefn.com/docs/recipes/opfs-offline) | Reliable uploads even when the network is bad. |
| [HEIC conversion](https://filefn.com/docs/recipes/heic-conversion) | iPhone photos in browsers and on iOS. |
| [CDN integration](https://filefn.com/docs/recipes/cdn-integration) | Front S3 / GCS / R2 with CloudFront / Cloud CDN / Cloudflare. |
| [Cloudflare Workers](https://filefn.com/docs/recipes/cloudflare-workers) | Mount filefn under a path prefix, keep processing alive with `ctx.waitUntil`, clean up sessions from cron. |
| [Workers with AuthFn, R2 and Queues](https://filefn.com/docs/recipes/workers-authfn-r2-queues) | A complete Worker: AuthFn sessions with CSRF, a regional R2 bucket and Postgres, processing on the device or through Queues and a container. |
| [Virus scanning](https://filefn.com/docs/recipes/virus-scanning) | ClamAV-as-a-processor pattern. |
| [Signed share links](https://filefn.com/docs/recipes/signed-share-links) | Tokenised public links with TTL and download caps. |
| [Custom processor](https://filefn.com/docs/recipes/custom-processor) | Author and ship your own processor. |
| [Tenant isolation](https://filefn.com/docs/recipes/tenant-isolation) | Per-tenant storage paths, quotas, and grants. |
