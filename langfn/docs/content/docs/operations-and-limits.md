---
title: Operations and limits
description: What to set up before running LangFn in production, and the limits to plan around.
---

## Credentials and tools

Keep model API keys and tool credentials on the server. Never let model output pick a
credential, a tool's privileges or a network destination. Validate structured output like any
other untrusted input before acting on it.

## Timeouts and cancellation

A provider's `timeout` is the time allowed for one attempt, in milliseconds, including a
streamed body. The default is 60 seconds; raise it for long generations, or set `0` to turn it
off. By default, `client.complete()` and `client.chat()` retry rate-limit and timeout errors (up
to three attempts, with a wait between them; other errors fail at once), so a call can take
several times the timeout. The `retry` option's `retryOnCodes` replaces that list of error codes. For a deadline across
retries, pass a `cancelToken` and cancel it when the deadline passes. A per-call `cancelToken`
replaces only the retry's configured `signal`; the number of attempts and the backoff still
apply.

## Network access from tools

The built-in `api_call` tool accepts public IPv4 addresses by default. It rejects private and
loopback ranges, and also whole blocks that contain reserved ranges: `100.64.0.0/10`,
`192.0.0.0/16`, `198.18.0.0/15`, `198.51.0.0/16`, `203.0.0.0/16` and everything from `224.0.0.0`
up. To call a public address inside one of those blocks, list it in `allowedHosts`. A hostname or
an IPv6 address must also be listed in `allowedHosts`, because a portable `fetch` can't check and pin the
address a hostname resolves to in both Node and Workers. Listing a host trusts every address it
resolves to, so never build the list from model or request input. `allowPrivateNetwork: true`
turns off this host check entirely: any hostname, IPv6 or private address is allowed, and
`allowedHosts` no longer restricts anything. Redirects, non-HTTP URLs and URLs with embedded credentials are
rejected. If tools need to reach arbitrary hostnames, send them through an egress proxy that
checks destinations.

## Graph checkpoints

Resuming a state graph needs a checkpoint store with an atomic `take(id)`. A store that can only
save and load fails before any node runs. The built-in store keeps the newest 1,000 checkpoints
in memory and loses them on restart; inject a durable store to resume across processes.
Checkpoint IDs are opaque strings that start with `chk_`; don't parse them.

A checkpoint is consumed before its node runs. If the node then fails, the checkpoint can't be
replayed: reconcile any external effect in your application. This gives at-most-once admission,
not exactly-once execution.

## Traces and feedback over HTTP

The HTTP routes list traces and accept feedback only for an authenticated actor, and they take
the tenant and user from trusted session metadata, never from the request body. A session
without a `tenantId` is scoped by user alone, so if user IDs can repeat across tenants, have
your auth layer reject sessions that carry no tenant before they reach these routes. A custom trace
store used behind these routes must set `supportsScope: true`, filter by tenant and user before
paginating, and implement `findOne(traceId, scope)` so feedback can check ownership. A store
without `supportsScope` (or, for feedback, `findOne`) is rejected. LangFn doesn't check that the
store filters before it paginates, so your store must do that. Traces saved without an owner, such as those from an evaluation run,
don't appear in HTTP results. Provider errors returned over HTTP leave out the upstream body and
metadata.

The `POST /stream` route stops the model call when the request is aborted, but only if your HTTP
adapter streams responses and passes client disconnects through. The Express adapter in
`@superfunctions/http-express` buffers responses, so it doesn't.

## Provider limits

- Only OpenAI has a first-party embeddings adapter.
- Ollama streams but has no first-party tool mapping.
- Google tool calling and signed continuation are implemented but not yet verified against the
  live Gemini API. Persist the assistant `message` the model returns, including `providerData`,
  before appending tool results.

See [Provider compatibility](/docs/reference/compatibility) for the full matrix.
