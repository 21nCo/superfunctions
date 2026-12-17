---
title: Persistence and events
description: Understand records, suppressions, and delivery lifecycle.
---

SendFn records email, SMS, WhatsApp, and push transactions plus communication events. Device tokens and the suppression list are separate records. The TypeScript database adapter expects the corresponding models in the host database.

The email path can block suppressed recipients, and SES lifecycle notifications can record bounces and complaints. Both options default to on. `options.suppressionEnabled: false` skips the suppression check before email sends, and `options.eventTracking: false` stops the send services from recording events. Neither option affects the SES webhook: when `awsSns` is configured, verified delivery, bounce, and complaint notifications are still recorded as events (including recipient addresses), and complaints and permanent bounces still add suppression entries. To avoid storing lifecycle data, leave `awsSns` unset. A database adapter must preserve the required constraints and transactional behavior; the console provider and memory adapters are development conveniences.

## Tables

The database adapter expects these models: `email_transactions`, `sms_transactions`,
`whatsapp_transactions`, `push_notifications`, `device_tokens`, `suppression_list` and
`communication_events`. `getSchema()` (exported from `sendfn`) returns their definitions for
your migration tooling.

## Reading events

```ts
const events = await client.getEmailEvents(transaction.id);
const bounces = await client.queryEvents({ referenceType: "email", eventType: "bounced", userId: "user-123" });
```

`getSmsEvents`, `getWhatsAppEvents` and `getPushEvents` work the same way. The suppression list has
`checkSuppressionList`, `addToSuppressionList`, `removeFromSuppressionList` and
`exportSuppressionList`.
