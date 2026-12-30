---
title: Administration
description: Build an admin console for SendFn with @sendfn/admin.
---

`@sendfn/admin` 0.1.6 describes SendFn's resources and the admin actions on them as a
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

`@sendfn/admin` 0.1.6 depends on `sendfn` 0.1.1. It also reports the errors of a client from another copy of
`sendfn` with the right admin error code. Version 0.1.5 reports those as `internal`.
