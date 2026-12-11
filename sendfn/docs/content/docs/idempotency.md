---
title: Idempotent email sends
description: Use a stable key so a retried email request doesn't send twice.
---

Pass an `idempotencyKey` when a request may be retried, for example from a job queue or after a
timeout:

```ts
const sent = await client.email({
  userId: "user-123",
  idempotencyKey: `receipt-${orderId}`,
  to: "user@example.com",
  subject: "Your receipt",
  html: "<p>Thanks for your order.</p>",
});
```

Use one key per logical message and a new key for a new message. The key is scoped to the
`userId`.

## What happens on a repeat call

SendFn derives the transaction ID from the `userId` and the key, so a repeat call finds the
first transaction:

- If the first send finished (sent, delivered or failed), you get that transaction back and
  nothing is sent again.
- If the first send is still `pending` and was last updated less than 5 minutes ago, you get
  the pending transaction back. Claiming a retry (below) updates it, so the 5 minutes start
  again from each retry.
- If it has been `pending` with no update for 5 minutes or more, the outcome is unknown: the provider may or
  may not have sent it. With a provider that supports idempotency keys (Resend), SendFn retries
  with the same key and the provider drops the duplicate. Resend keeps a key for 24 hours, so
  this only protects a retry inside that window: before retrying a send that has been pending
  for longer, check Resend for the message yourself. With a provider that doesn't (AWS SES, a
  connected mailbox), SendFn marks the transaction `failed` with
  `metadata.failureCode: "SENDFN_AMBIGUOUS_PENDING"` instead of risking a second send. Check
  the provider's records before sending it again under a new key.

A repeat call returns the first transaction even if its message differs, so don't reuse a key
for a different message. When SendFn retries a stale pending send, it checks the message matches
the first one and throws a `ValidationError` with code `SENDFN_IDEMPOTENCY_CONFLICT` if it
doesn't.

## Edge client

The client from `sendfn/edge` has no database, so it can't detect repeats itself. It
passes the key to the provider and throws if the provider doesn't support idempotency keys.
