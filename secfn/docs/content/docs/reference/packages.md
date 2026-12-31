---
title: Packages
description: Current SecFn package map and import surfaces.
---

| Package | Role |
| --- | --- |
| `@secfn/core` | Pure encryption, AAD, scanner, schema, shared types, and errors. Also exports `./id`. |
| `@secfn/server` | Adapter-backed vault, router, access, rate limiting, audit, and scanner. Also exports `./audit`. |
| `@secfn/runtime` | Read-only secret and set client for trusted processes. |
| `@secfn/keys` (not published yet) | WebCrypto-only ES256 signing key ring: compact JWS sign and verify, JWKS export, and staged `active`, `verify-only` and `retired` key rotation. Runs on Node and Cloudflare Workers. |
| `@secfn/keychain` (not published yet) | Small key store for Node programs on the macOS Keychain, the Windows Credential Manager and the Linux Secret Service. Also exports `./testing`. |

The server uses `@superfunctions/db` for persistence and `@superfunctions/http` for routing. It does not publish a framework-specific adapter: pass requests to `router.handle(request)` from your framework.
