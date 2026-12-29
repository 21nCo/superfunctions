# Changelog

## 0.1.1

- The optional `@superfunctions/db` peer also accepts `^0.6.0`. The supported ranges are `^0.3.4`, `^0.4.3`, `^0.5.0` and `^0.6.0`.
- `@sendfn/admin` 0.1.5 needs `sendfn` 0.1.0 and the same package instance as your client. It reports SendFn errors from another instance as `internal`.

## 0.1.0

### Upgrade from 0.0.8

- Amazon SES, APNs and FCM now use optional peer SDKs. Install only the SDKs your app uses, including when you configure a provider through a legacy option: `npm install @aws-sdk/client-ses@^3.400.0` for Amazon SES, `npm install apns2@^11.0.0` for APNs, or `npm install firebase-admin@^12.0.0` for FCM. FCM uses Firebase Admin's modular API and also supports `firebase-admin@^14` on Node.js 22 or later. The package checks cover SES SDK 3.1121.0, APNs 11.8.0, and Firebase Admin 12.7.0 and 14.6.0. A `sendfn/edge` install needs none of these SDKs.
- Install `@superfunctions/db` explicitly for the database-backed client. The supported ranges are `^0.3.4`, `^0.4.3` and `^0.5.0`. For example, run `npm install @superfunctions/db@0.4.4`. The edge client needs no database package.
- The database-backed client uses `zod/v3` from your installed Zod. Install Zod 3.25 or later in the 3.x line, or Zod 4. Use `zod/v3` when composing SendFn schemas or checking for a `ZodError` with `instanceof`.

### Features and fixes

- The database-backed `sendfn` client and `sendfn/edge` accept an ordered `emailProviders` list in place of `emailProvider`. SendFn tries the next provider when a failure allows fallback. Permanent refusals, such as unsupported attachments or Cloudflare recipient plan restrictions, stop the send. Uncertain sends stop by default. Set `failoverOnUncertain: true` to try the next provider anyway, which can deliver the message twice. The edge client accepts a caller-supplied idempotency key only when it has one provider and that provider supports keys.
- The database-backed client records the sending provider, exposes attempt summaries on the transaction, and records each failed-over attempt as a `failover` delivery event. A keyed retry returns the recorded attempts. Resuming an interrupted send requires every configured provider to support idempotency keys, and the retry can stop with `SENDFN_AMBIGUOUS_PENDING` if it cannot safely resume. `@sendfn/admin` 0.1.5 accepts and filters `failover` events.
- The new `sendfn/authfn` entry exports `createAuthFnOtpDelivery`, a typed bridge for the database-backed and edge clients. Customize the message with the AuthFn purpose and code. Pending transactions count as sent only with `acceptPending: true`. The guides show Cloudflare Email with Resend fallback, connected mailboxes, and AuthFn OTP and magic-link delivery.
- HTTP routes enforce `apiConfig.maxBodyBytes`, which defaults to 16 MiB (16,777,216 bytes). Oversized bodies receive HTTP 413 with `SENDFN_PAYLOAD_TOO_LARGE` in the SendFn response envelope.
- Concurrent FCM closes share one Firebase app deletion. A later close retries a failed deletion, and initialization failures clean up an app created during setup. Provider errors distinguish an SDK that needs installing from an installed SDK that is missing a required entry point or export.
