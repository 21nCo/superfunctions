---
title: Python SDK
description: What the Python package on PyPI offers today, and how to install it.
---

`sendfn` 0.0.1 on PyPI is an early release and lags the TypeScript SDK. It supports email
through AWS SES, push through APNS and FCM, and SMS through a console provider for development.
It has no WhatsApp channel.

Install only the extras you need:

```sh
pip install 'sendfn[email]'
pip install 'sendfn[push]'
pip install 'sendfn[fastapi]'
```

`sendfn[all]` installs the email and push dependencies.

Create a client with `create_sendfn(SendfnConfig(...))`. 0.0.1 ships only `MemoryAdapter` for
storage, which keeps records in memory; for durable storage, pass your own adapter.

## Not in 0.0.1 yet

- No `database` extra and no SQLAlchemy schema helpers.
- The SES webhook handler doesn't verify SNS signatures or restrict SNS topics, and the 0.0.1
  router mounts it at `/webhooks/aws-ses`. Don't expose that router on a public address: anyone
  could post fake bounces and complaints and add addresses to your suppression list.

The [Python reference](/docs/reference/python) has examples for email, templates, the suppression
list and events.
