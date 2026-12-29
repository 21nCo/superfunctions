---
title: Administration
description: Build an admin console for SendFn with @sendfn/admin.
---

`@sendfn/admin` 0.1.5 describes SendFn's resources and the admin actions on them as a
typed manifest, so an admin console can list and act on them:

| Resource | Actions |
| --- | --- |
| Templates | list, get, register |
| Messages | send email, SMS, WhatsApp and push; email and push can also go in bulk |
| Delivery events | list, including filtering by the `failover` event type |
| Suppressions | list, check, add, remove |
| Device tokens | list, register, deactivate, refresh, clean up |

Sensitive fields (recipients, message bodies, device tokens) are marked for redaction. Every send
needs explicit confirmation, and the two bulk sends need MFA confirmation.

`createSendFnDomainAdminAdapter({ sendfn: client, projectId })` binds the manifest to a SendFn client you own. The
package doesn't run a server or check permissions: your console supplies authentication,
authorization and audit logging. Don't expose an action just because the manifest lists it. The
[admin source](https://github.com/21nCo/superfunctions/tree/dev/sendfn/admin/src) has the exact
resource IDs and action schemas.

Use the same `sendfn` 0.1.0 package instance for `@sendfn/admin` 0.1.5 and your client. It reports SendFn
errors from a separate instance as `internal`, even when both are 0.1.0.
