---
title: Operations and limits
description: Source availability, release checks, and external proof boundaries.
---

The [LangFn README](https://github.com/21nCo/super-functions/blob/dev/langfn/README.md) describes a dual-language SDK and an `@langfn/admin` package, but `langfn/typescript` is the only implementation package in this tree; `langfn/docs` is this site and `COMPATIBILITY.md` and `RELEASE_GATE.md` are metadata. The TypeScript package is published on npm as `langfn` 0.2.4; the Python Google adapter has not received these changes. There is no shared `getSchema` CLI discovery contract for adapter tables.

Run `npm run gate:langfn-release` from the repository root for TypeScript build, type checking, the full TypeScript test suite, and built import checks. The gate does not run a duplication check. Live Gemini qualification remains separate. Green static docs checks do not establish a provider's live behavior, database migration, hosted HTTP security, or release readiness.

Keep model credentials and tool/network privileges in a trusted host. Use scoped stores for HTTP traces and feedback, atomic checkpoint consumption for graph resume, and an egress proxy when dynamic tool hostnames are required. The [release gate reference](/docs/reference/release-gate) records precise constraints.
