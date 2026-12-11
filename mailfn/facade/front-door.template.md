# mailfn

<!-- include ../README.md#intro -->

## Install

```bash
npm install mailfn
```

`import ... from "mailfn"` gives the typed MailFn client (`@mailfn/client`) and the public core types
(`@mailfn/core`).

## Quick start

<!-- include ../README.md#quickstart -->

## Command line

The MailFn command line is `@mailfn/cli`; its command is `mailfn`. The example below calls `mailfn` directly, so
install it globally first (`npm install -g @mailfn/cli`); in a project, run it as `npx mailfn ...` after
`npm install --save-dev @mailfn/cli`, or once with `npx -p @mailfn/cli mailfn inbox list`.

<!-- include ../cli/README.md#cli -->

## Self-hosting

<!-- include ../README.md#topology -->

## Packages

`mailfn` is the front door for the client; the scoped packages are the rest of MailFn.

| Package | What it is |
| --- | --- |
| `mailfn` | The typed client and public core types |
| `@mailfn/core` | Domain service, contracts, memory adapters, extraction, retention, auth, threading, drafts and operational controls |
| `@mailfn/client` | Typed remote client with cancellation, bounded retries, binary downloads and typed errors |
| `@mailfn/cloudflare` | Email Worker, HTTP Worker, D1, R2, Queue, MIME, webhook and custom-domain adapters |
| `@mailfn/testing` | Expiring fixtures, lifecycle hooks, OTP and link waits, and deterministic assertions |
| `@mailfn/cli` | Least-privilege command line |
| `@mailfn/mcp` | Narrow, redacted-by-default MCP tools for agents |
| `@mailfn/sendfn` | Outbound adapter that composes with SendFn |
| `@mailfn/admin` | Super Console administration capability for MailFn |

## Documentation

[SPEC.md](../SPEC.md), [THREAT_MODEL.md](../THREAT_MODEL.md) and [OPERATIONS.md](../OPERATIONS.md) cover the product
contract, the threat model and operations.
