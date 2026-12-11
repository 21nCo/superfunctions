---
title: Administration
description: Manage MailFn projects, inboxes and domains from your own admin tools.
---

`@mailfn/admin` describes MailFn's resources (projects, inboxes, messages, domains, webhooks) and
the admin actions on them as a typed manifest, so an operator console can list and act on them.
Sensitive fields are marked for redaction and destructive actions are marked as needing
confirmation.

It is a description, not a running admin service: your host binds it to a MailFn instance and
supplies authentication, authorization and audit logging. Don't expose an action just because the
manifest lists it. See the [admin source](https://github.com/21nCo/superfunctions/blob/dev/mailfn/admin/src/index.ts)
for the exact resource IDs and action schemas.
