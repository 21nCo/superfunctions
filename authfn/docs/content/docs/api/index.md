---
title: API Reference
description: HTTP endpoints exposed by authfn, generated from your enabled plugins.
---

# API Reference

authfn generates an OpenAPI document from the plugins you enable. The interactive reference at [/docs/api/authfn](/docs/api/authfn) renders [`content/api/authfn.json`](https://github.com/21nCo/superfunctions/blob/dev/authfn/docs/content/api/authfn.json), which `scripts/generate-openapi.mjs` regenerates on every docs build.

That document covers 29 paths and 32 operations, with the password, email OTP, social OAuth, API key, two-factor, multi-region and native handoff plugins enabled. `@authfn/oauth-provider` is not included; its package README documents it. Your deployment's document depends on the plugins you actually mount.
