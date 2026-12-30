---
title: Runtime
description: Choose shared packages for request policies, background jobs, delivery, and instrumentation.
---

Use these packages at the edges of a service. Validate settings at startup, enforce limits before running a handler, and move slow work out of the request path. Use the same error definitions and response shapes across handlers, and record what happened so you can diagnose failures.

| If you need to… | Start with |
| --- | --- |
| Limit requests per account, tenant, or route | [Middleware](/docs/packages/runtime/middleware) |
| Lease background jobs and retry failed work | [Queue](/docs/packages/runtime/queue) |
| Validate environment values at startup | [Config](/docs/packages/runtime/config) |
| Share email, SMS, and push provider contracts | [Delivery](/docs/packages/runtime/delivery) |
| Standardize JSON success and error responses | [Envelope](/docs/packages/runtime/envelope) |
| Define failure codes, HTTP status, and retryability | [Errors](/docs/packages/runtime/errors) |
| Send named events to an application-owned sink | [Metrics](/docs/packages/runtime/metrics) |
| Collect timings, events, and spans for a request | [Observability](/docs/packages/runtime/observability) |
| Sign, verify, or send webhook payloads | [Webhooks](/docs/packages/runtime/webhooks) |

For an API, start with the [HTTP router](/docs/packages/http), apply middleware before the handler, and turn typed errors into response envelopes. For outbound integrations, enqueue work during the request and deliver webhooks from a worker. Use metrics for events such as completed deliveries and observability for details about a particular request.

See the [package catalog](/docs/packages) for registry status and [Choosing](/docs/choosing) for function-level choices.
