---
title: Provider status
description: Which PlugFn providers are supported, in beta or experimental, in TypeScript and Python.
---

Status as of `plugfn` 0.3.2 and `@plugfn/providers` 0.0.4.

| Status | Meaning |
| --- | --- |
| `supported` | Covered by the full test suite; use it by default. |
| `beta` | Works and is maintained, but its tests don't cover everything a supported provider's do. |
| `experimental` | Present, but incomplete or still changing. |
| `inbound mail only` | Reads mail into your app; sending mail is SendFn's job. |

## TypeScript

Every provider is exported from `@plugfn/providers` (for example `githubProvider`). Most also have
their own subpath, such as `@plugfn/providers/github`, which keeps the others out of your bundle.

| Provider | Status | Notes |
| --- | --- | --- |
| GitHub | supported | |
| Linear | supported | |
| ClickUp | supported | |
| Gmail | supported | |
| Notion | supported | Not available in Python. |
| Slack | experimental | |
| Discord | experimental | |
| Stripe | experimental | |
| Outlook | experimental | Microsoft Graph mail and calendar connector: syncs and reads mail, creates and sends drafts, sends mail and manages calendar events. Not in the tested release set. |
| Yahoo | inbound mail only | OAuth IMAP connector. |
| iCloud | inbound mail only | IMAP with an app password. |
| IMAP (`imap-smtp`) | inbound mail only | Generic IMAP connector. |

The package also exports Google Drive, Docs, Sheets and Calendar, Jira and OneDrive providers.
They have no status yet; treat them as experimental.

## Python

The Python `plugfn` package is experimental. PyPI has 0.0.1, which is behind the TypeScript
package and ships GitHub and Slack providers. Linear, ClickUp and Gmail are in the repository
source but not in a PyPI release yet. See [Python runtime](/docs/python).
