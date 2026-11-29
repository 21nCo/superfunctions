---
title: Operations and limits
description: Source availability, release checks, and external proof boundaries.
---

The [LangFn README](https://github.com/21nCo/super-functions/blob/dev/langfn/README.md) describes a dual-language SDK, but this tree has no Python package: `langfn/typescript` is the SDK, `langfn/admin` is the optional `@langfn/admin` Super Console capability, `langfn/docs` is this site, and `COMPATIBILITY.md`, `RELEASE_GATE.md` and `SPEC.md` are metadata (`SPEC.md` is `next`'s dual-language `0.1.0` contract). The TypeScript adoption is unpublished and its Python Google adapter has not received these changes. Verify the built or packed source and separately inspect any registry artifact before relying on a feature. There is no shared `getSchema` CLI discovery contract for adapter tables.

Run `npm run gate:langfn-release` from the repository root for TypeScript build, type checking, the full TypeScript test suite, and built import checks. The gate does not run a duplication check. Live Gemini qualification remains separate. Green static docs checks do not establish a provider's live behavior, database migration, hosted HTTP security, or release readiness.

Keep model credentials and tool/network privileges in a trusted host. Use scoped stores for HTTP traces and feedback, atomic checkpoint consumption for graph resume, and an egress proxy when dynamic tool hostnames are required. The [release gate reference](/docs/reference/release-gate) records precise constraints.
