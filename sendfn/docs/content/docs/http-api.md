---
title: HTTP API
description: Expose the optional router with an admin key.
---

Set `enableApi: true` and supply `apiConfig.adminKey`, then mount `client.router` using a Superfunctions HTTP adapter. The router includes sends, device-token management, event queries, and an SES webhook route when SNS topics are configured. Administrative endpoints require `Authorization: Bearer <adminKey>`; the SES webhook is the exception because it verifies the SNS signature and topic ARN instead. Parse JSON bodies sent as `text/plain` as well as `application/json`, because SNS posts notifications as `text/plain`.

```ts
const client = sendfn({ database, enableApi: true, apiConfig: { adminKey: process.env.SENDFN_ADMIN_KEY } });
```

In an actual deployment, also configure the providers those routes need. Keep the admin key server-side, use TLS, and place the router behind the application's normal ingress controls. The [TypeScript reference](/docs/reference/typescript#2-use-the-api-router) lists the routes.

## Request size limit

After `sendfn` 0.0.8, or built from source, all routes share one limit for the size of a request body: 16 MiB (16,777,216 bytes) by default, enough for 10 MiB of attachments as base64 with the message text. To change it, set `apiConfig.maxBodyBytes` to a positive safe integer in bytes (at most `Number.MAX_SAFE_INTEGER`). The client rejects values outside that range at creation.

A larger request gets status 413 with the error code `SENDFN_PAYLOAD_TOO_LARGE`, `retryable: false` and the request ID. A body parser in front of the router, such as `express.json`, has its own limit: set both, and parse every content type, because SendFn cannot limit a body that no parser reads.
