---
title: Operations
description: What to watch in production and where the incident runbooks are.
---

Before going live:

- Use a provider marked `supported` on [Provider status](/docs/provider-readiness) for anything
  users depend on. Treat `beta` and `experimental` providers as such.
- Pin exact versions of `plugfn`, `@plugfn/providers` and `@plugfn/client`, and upgrade them
  together.
- Store connection tokens in a durable database and keep the encryption key out of source control.
- Mount the webhook routes with the raw request body so signatures can be checked (see
  [Webhooks](/docs/webhooks)).

Runbooks for common incidents:

- [OAuth failures](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/runbooks/oauth-incident.md)
- [Provider rate limits](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/runbooks/provider-throttle-incident.md)
- [Webhook security](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/runbooks/webhook-security-incident.md)
