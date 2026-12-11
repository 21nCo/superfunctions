---
title: API Reference
description: HTTP endpoints exposed by authfn, generated from your enabled plugins.
---

# API Reference

authfn generates an OpenAPI document from the plugins you enable. The [interactive reference](/docs/api/authfn) shows the document for a server with every plugin below enabled. To get the document for your own server, see [OpenAPI](/docs/core-concepts/openapi).

That document covers 29 paths and 32 operations, with the password, email OTP, social OAuth, API key, two-factor, multi-region and native handoff plugins enabled. `@authfn/oauth-provider` is not included; its package README documents it. Your deployment's document depends on the plugins you actually mount.
