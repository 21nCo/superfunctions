---
title: Email OTP plugin
description: One-time codes for email verification, magic-link sign-in, sign-up, and password reset.
---

# Email OTP plugin

The email-OTP plugin generates short-lived one-time codes and hands them to a delivery provider you supply. The same plugin powers four purposes:

- `verify-email` — confirm a user's email address.
- `sign-in` — magic-link / OTP-only sign-in.
- `sign-up` — create an account on first OTP send.
- `reset-password` — used by the password plugin's reset flow.

```ts
import { authfn, authFnPlugins } from 'authfn';
import { authFnEmailOtpPlugin } from '@authfn/email-otp';

const authApp = authfn({
  plugins: authFnPlugins(authFnEmailOtpPlugin()),
});

authApp.createServer({
  database,
  pluginRuntime: {
    emailOtp: {
      delivery: {
        async send({ email, code, purpose, challengeId, metadata }) {
          await yourMailer.send({
            to: email,
            subject: `Your code: ${code}`,
            body: `Code: ${code} (purpose: ${purpose})`,
          });
          return { sent: true, metadata: { providerId: 'mailer-1' } };
        },
      },
      challengeTtlSeconds: 600,
      maxAttempts: 5,
    },
  },
});
```

`delivery` is required runtime config. The factory itself takes only optional schema overrides.

## Configuration

| Option | Stage | Default | Notes |
| --- | --- | --- | --- |
| `delivery` | `pluginRuntime.emailOtp` | required | The mail provider — see below. |
| `message` | `pluginRuntime.emailOtp` | authfn's own text | Function that changes the message before delivery — see [Message resolver](#message-resolver). |
| `codeGenerator` | `pluginRuntime.emailOtp` | 6-digit numeric | Function that returns the OTP. Override for vanity codes / longer alphabets. |
| `now` | `pluginRuntime.emailOtp` | `() => new Date()` | Clock injection (for tests). |
| `challengeTtlSeconds` | `pluginRuntime.emailOtp` | `600` | OTP lifetime. |
| `maxAttempts` | `pluginRuntime.emailOtp` | `5` | Verification attempts per challenge before invalidation. |
| `maxFailedAttemptsPerEmail` | `pluginRuntime.emailOtp` | `10` | Wrong codes accepted for one email across all of its challenges and purposes within the window. Further verifications for that email return `AUTHFN_RATE_LIMITED`, even with the right code, until older challenges leave the window. |
| `maxChallengesPerEmail` | `pluginRuntime.emailOtp` | `20` | Challenges that can be sent to one email, across purposes, within the window. Further sends return `AUTHFN_RATE_LIMITED`. |
| `emailAttemptWindowSeconds` | `pluginRuntime.emailOtp` | `3600` | Window for the two per-email limits, measured from each challenge's creation. A challenge that outlives the window keeps counting until it expires. Both OTP plugins count the same challenges, so when `pluginRuntime.password.otp` also sets these limits, the strictest value of each applies to every route; a limit set for one plugin and left unset for the other applies as set, and the default applies only when neither sets it. Values set outside `pluginRuntime` can only tighten these limits (a lower count or a longer window applies, a looser one is ignored): the deprecated `authFnPasswordPlugin({ otp })` options on every OTP route, and the options of a direct `sendOtpChallenge`/`verifyOtpChallenge` call on that call only. Each limit, and `challengeTtlSeconds`, must be a whole number from 1 to 31536000; a bad value stops the server from starting with `AUTHFN_CONFIG_INVALID`. |

### Delivery provider

The recommended provider is [SendFn](../adapters/mail/sendfn). To write your own, implement this contract. The `AuthFn*` types are exported from `authfn`, and `EmailDeliveryRequest` from `@superfunctions/delivery`.

```ts
interface AuthFnDeliveryProvider {
  send(input: AuthFnDeliveryRequest): Promise<AuthFnDeliveryResult> | AuthFnDeliveryResult;
  emit?(event: AuthFnOtpChallengeLifecycleEvent): Promise<void> | void;
}

interface AuthFnDeliveryRequest extends EmailDeliveryRequest {
  channel: 'email';
  kind: 'authfn.otp';
  challengeId: string;
  purpose: 'verify-email' | 'sign-in' | 'sign-up' | 'reset-password';
  email: string;
  code: string;

  // Inherited from EmailDeliveryRequest
  to: string | string[]; // the same address as `email`
  userId?: string; // the challenge ID, not the ID of a user record
  subject?: string; // authfn's default, or yours
  text?: string;
  html?: string;
  metadata?: Record<string, unknown>;
  // Also cc, bcc, attachments and tags: set only when your message resolver returns them
}

interface AuthFnDeliveryResult {
  sent: boolean;
  metadata?: Record<string, unknown>;
}
```

If `send` throws, the kernel surfaces `AUTHFN_DELIVERY_FAILED` (HTTP 503, retryable).

The optional `emit` is a per-provider observability hook — it fires when the kernel records `authfn.otp.sent` and `authfn.otp.verified`. Useful for vendor-specific instrumentation without adding a global observability sink.

### Message resolver

authfn fills in `subject`, `text` and `html` for each purpose. To change them, set `pluginRuntime.emailOtp.message`. It gets the full delivery request and runs before `delivery.send`, so each provider receives the resolved request. To send that copy, the provider must use the request's `subject`, `text` and `html`, as the SendFn bridge does.

```ts
import type { AuthFnDeliveryMessageResolver } from 'authfn';

const message: AuthFnDeliveryMessageResolver = ({ purpose, code }) => {
  if (purpose !== 'sign-in') return undefined; // keep authfn's default
  return {
    subject: 'Sign in to AcmeApp',
    text: `Your AcmeApp code is ${code}.`,
    html: `<p>Your AcmeApp code is <strong>${code}</strong>.</p>`,
  };
};

authApp.createServer({
  database,
  pluginRuntime: { emailOtp: { delivery, message } },
});
```

It can return `subject`, `text`, `html`, `cc`, `bcc`, `attachments`, `tags` and `metadata`. Fields you leave out keep authfn's value, so replace `text` and `html` together. `metadata` is merged with the request's own.

To customize password reset mail, set `pluginRuntime.password.otp.message` to a resolver that handles `reset-password`. The example only customizes `sign-in`.

## Routes

| Method | Path | Operation ID | Notes |
| --- | --- | --- | --- |
| `POST` | `/auth/otp/send` | `sendEmailOtp` | Send an OTP for the given purpose. Body: `{ email, purpose }`. |
| `POST` | `/auth/otp/verify` | `verifyEmailOtp` | Verify and consume an OTP. Body: `{ email, purpose, code, sessionMode? }`. |

For `purpose: 'sign-in' | 'sign-up'`, a successful verify also issues a session (or links into an existing user — see [Account linking](../core-concepts/account-linking)).

## Schema

| Table | Purpose |
| --- | --- |
| `authfn_otp_challenges` | One row per active challenge: `{ id, purpose, email, codeHash, attemptCount, expiresAt, consumedAt, deliveryMetadata, createdAt, updatedAt }`. The index `idx_authfn_otp_challenges_email_created_at` (`email, createdAt, id`) serves the per-email budget; generate a migration to add it to an existing database. |

Your app removes expired challenges by calling `auth.pruneExpiredAuthRecords()` while this plugin is enabled. Only challenges past the retention rules are deleted; see [Sessions → Cleaning up expired sessions](../core-concepts/sessions#cleaning-up-expired-sessions).

The plaintext code is never stored. Verification compares `codeHash` against the supplied code.

## Lifecycle

```mermaid
sequenceDiagram
  participant Client
  participant Kernel
  participant DB
  participant Mail

  Client->>Kernel: POST /otp/send { email, purpose: 'sign-in' }
  Kernel->>Hooks: beforeChallengeSend
  Kernel->>DB: create challenge (codeHash, expiresAt)
  Kernel->>Mail: delivery.send({ email, code, purpose })
  Mail-->>Kernel: { sent: true }
  Kernel->>Hooks: afterChallengeSend
  Kernel-->>Client: 200 OK { ok, data: { sent: true } }

  Client->>Kernel: POST /otp/verify { email, purpose, code }
  Kernel->>DB: load challenge, increment attemptCount
  alt match + not consumed + not expired
    Kernel->>DB: mark consumed
    Kernel->>Kernel: issueSession (sign-in / sign-up)
    Kernel-->>Client: 200 OK + cookies
  else mismatch
    Kernel-->>Client: 400 AUTHFN_OTP_INVALID
  end
```

## Errors

| Code | When |
| --- | --- |
| `AUTHFN_VALIDATION_ERROR` | Missing email/purpose. |
| `AUTHFN_DELIVERY_FAILED` | `delivery.send` threw or returned `sent: false`. |
| `AUTHFN_OTP_INVALID` | Code doesn't match. |
| `AUTHFN_OTP_EXPIRED` | Past `expiresAt`, or (rarely) the challenge is older than the newest challenges the per-email count reads, after a flood of new ones. Either way, request a new code. |
| `AUTHFN_OTP_REPLAYED` | Already consumed. |
| `AUTHFN_RATE_LIMITED` | The email has used its per-email budget of wrong codes or challenges. `details.limit` is `failed-attempts` or `challenges`. `details.resetAt` is when enough counted challenges will have left the window (or expired) for a new request to pass; that is not always the oldest one. A refusal caused only by concurrent requests reports a retry about a second later. |
| `AUTHFN_CONFLICT` | Sign-up but the email already exists (when `otpSignUpExistingUser` is `false`). |
| `AUTHFN_REGION_MISMATCH` | Multi-region: email is in another region. |

## Events

- `authfn.otp.sent` — challenge created and handed to delivery.
- `authfn.otp.verified` — challenge verified.
- `authfn.user.created` — first-time sign-up via OTP.
- `authfn.session.issued` — sign-in / sign-up succeeded.
- `authfn.account_linked` — OTP sign-up linked into an existing user (with `otpSignUpExistingUser: true`).
- `authfn.otp.signup.rollback_failed` — rollback after a failed mid-write sign-up.

## Account linking with OTP

Set `accountLinking.otpSignUpExistingUser: true` to make OTP sign-up for an existing email succeed as a sign-in. The OTP itself is proof of email control, so this is safe for almost all consumer apps. See [Concepts → Account linking](../core-concepts/account-linking).

A successful `sign-in` (or `sign-up` linked to an existing user), or a `verify-email` code entered by anyone other than a signed-in holder of the account, on an account whose email is not verified yet is the first proof that the caller controls the mailbox. AuthFn then removes everything set up on the account before (password, API keys, second factor, linked social accounts, handoff codes, OAuth client grants), revokes its sessions and marks the email verified, so access set up by someone who signed up with the address beforehand stops working. See [Password → Unverified accounts](./password#unverified-accounts). A `verify-email` request with `requireAccountHolder: true` is refused with `AUTHFN_UNAUTHENTICATED`, and its code stays unused, unless it comes from the account's own live session. Clients that only mean to verify a signed-in user's address send it, so an expired session cannot turn into a claim: the Swift client's `verifyOtp` and `verifyEmail` always do (`verifyEmail(email:code:claimAccount: true)` proves the mailbox without a session, on purpose), and the JavaScript client's `verifyOtp` takes `requireAccountHolder: true`.

## Email anti-enumeration

`POST /otp/send` returns `200 OK { sent: true }` regardless of whether the email exists. The OTP is sent and recorded as a challenge. If the email doesn't correspond to a real user, verification will still happen — but no session will be issued; the kernel returns the appropriate `AUTHFN_*` error.

## Code generation

The default `codeGenerator` produces a 6-digit numeric code. For longer codes or alphabets, supply your own:

```ts
import { randomBytes } from 'node:crypto';

authApp.createServer({
  database,
  pluginRuntime: {
    emailOtp: {
      delivery,
      codeGenerator: () => {
        const bytes = randomBytes(4);
        return [...bytes].map((b) => 'ABCDEFGHIJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');
      },
    },
  },
});
```

Use a high-entropy generator. The kernel does not enforce code-shape policy — you do.

## Magic-link sign-in pattern

If you'd rather show users a clickable link than a code, do *not* sign-in directly from a `GET` handler — that's CSRF-fragile. Instead:

- Send the link `https://app.example.com/sign-in/click?email=...&code=...`.
- The link's page reads the params and POSTs `/auth/otp/verify`.
- The browser hits an authenticated page on success.

The OTP is single-use and short-lived, so this gives you the magic-link UX with the security of double-submit POST.

## Related

- [Core concepts → Account linking](../core-concepts/account-linking)
- [Recipes → Magic link sign-in](../recipes/magic-link)
- [Recipes → Email verification](../recipes/email-verification)
- [Adapters → Mail](../adapters/mail) — SendFn (recommended), and Resend / Postmark / SendGrid / SES drop-ins.
- [Examples → otp-recovery](../examples/otp-recovery)
