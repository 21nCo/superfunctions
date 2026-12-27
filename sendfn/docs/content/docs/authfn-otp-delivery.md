---
title: AuthFn OTP delivery
description: Deliver AuthFn email codes and magic links through SendFn with Cloudflare Email first and Resend as fallback.
---

Use AuthFn's email OTP plugin to issue and verify codes. Pass it a SendFn delivery provider backed
by one email client, with Cloudflare Email first and Resend second.

Use a `sendfn` version that supports `emailProviders` (after 0.0.8), or build from source. Set up the
[Cloudflare Email binding](/docs/providers#email-cloudflare-email), store the Resend API key as a
Worker secret, and verify the same sender domain with both providers. On Workers Free, Cloudflare
Email can send only to verified destination addresses. Both setups below require Workers Paid to
reach unverified recipients. SendFn stops on a Cloudflare recipient plan restriction without trying Resend.
See [when Resend is tried](/docs/channels#provider-fallback).
Enable `nodejs_compat` for both Worker setups below. AuthFn uses Node.js APIs even when delivery
uses `sendfn/edge`. See [AuthFn's Worker setup](https://authfn.com/docs/recipes/self-hosting-sqlite-d1#3b-cloudflare-workers-with-d1).

## Cloudflare Worker without SendFn storage

Use `sendfn/edge` for delivery without SendFn storage. AuthFn still needs its own database.
The factory takes your Worker bindings and returns the delivery provider for AuthFn.

```ts
import {
  cloudflareEmailAdapter, createSendFn, createSendFnDeliveryProvider,
  resendAdapter, type CloudflareSendEmailBinding,
} from "sendfn/edge";

type MailEnv = { EMAIL: CloudflareSendEmailBinding; RESEND_API_KEY: string };

export function createOtpDelivery(env: MailEnv) {
  return createSendFnDeliveryProvider(createSendFn({
    emailProviders: [
      cloudflareEmailAdapter({ binding: env.EMAIL }),
      resendAdapter({ apiKey: env.RESEND_API_KEY }),
    ],
    email: { fromEmail: "noreply@example.com" },
  }));
}
```

## Worker with database-backed SendFn

For SendFn transaction records, use the main `sendfn` entry with a database that has the
[SendFn schema](/docs/persistence-and-events). Supply your Worker bindings as `env` and your SendFn
database adapter as `sendDatabase`. This entry needs Node.js APIs in the Worker. See the
[compatibility requirements](/docs/channels#provider-fallback).

SendFn stores a fingerprint of the rendered email alongside the recipient in each transaction.
That fingerprint can expose a short sign-in code. Use this setup only when access to the records
and their backups is restricted as tightly as access to AuthFn's verification data. Use the
storage-free setup above when mail transaction records need broader access.

```ts
import { createSendFn, createSendFnDeliveryProvider, resendAdapter } from "sendfn";
import { cloudflareEmailAdapter } from "sendfn/adapters/cloudflare-email";

const delivery = createSendFnDeliveryProvider(createSendFn({
  database: sendDatabase,
  emailProviders: [
    cloudflareEmailAdapter({ binding: env.EMAIL }),
    resendAdapter({ apiKey: env.RESEND_API_KEY }),
  ],
  email: { fromEmail: "noreply@example.com" },
}));
```

The bridge reports a `pending` SendFn transaction as a failed delivery to AuthFn by default
(`AUTHFN_DELIVERY_FAILED`). A queued transaction can still send later. The bridge uses the
subject and body AuthFn supplies. AuthFn already supplies the challenge ID as the SendFn user ID,
so the bridge's `defaultUserId` is only relevant to other requests that omit a user ID.

## Magic-link sign-in

Pass the `delivery` from your setup (`createOtpDelivery(env)` in the edge example) and your AuthFn
database adapter to `createServer`. Set both `text` and `html` in `pluginRuntime.emailOtp.message`
to replace the default code with a link. Return `undefined` to keep the default copy for other purposes.

```ts
import { authfn, authFnPlugins } from "authfn";
import { authFnEmailOtpPlugin } from "@authfn/email-otp";

const authApp = authfn({ plugins: authFnPlugins(authFnEmailOtpPlugin()) });
const auth = authApp.createServer({
  database: authDatabase,
  pluginRuntime: {
    emailOtp: {
      delivery,
      message({ purpose, email, code }) {
        if (purpose !== "sign-in") return undefined;
        const url = new URL("https://app.example.com/sign-in/click");
        url.hash = new URLSearchParams({ email, code }).toString();
        return {
          subject: "Sign in to Example",
          text: `Continue sign-in: ${url}`,
          html: `<a href="${url.href.replaceAll("&", "&amp;")}">Continue sign-in</a>`,
        };
      },
    },
  },
});
```

Mount AuthFn at `/auth` on the app origin. Request the link with `sendOtp`. On your click page,
read the fragment in the browser, display the email as text, and call `confirmSignIn` only after
the user confirms. `verifyOtp` submits a POST and consumes the short-lived code. Keep the
code out of logs and analytics.

```ts
import { createAuthFnClient } from "@authfn/client";

const client = createAuthFnClient({ baseUrl: "/auth" });

export function requestSignInLink(email: string) {
  return client.sendOtp({ email, purpose: "sign-in" });
}

const params = new URLSearchParams(window.location.hash.slice(1));
const email = params.get("email");
const code = params.get("code");
history.replaceState(history.state, "", location.pathname + location.search);

export async function confirmSignIn() {
  if (!email || !code) throw new Error("Request a new sign-in link.");
  return client.verifyOtp({ email, code, purpose: "sign-in" });
}
```

Handle the result before redirecting. See AuthFn's [Email OTP plugin](https://authfn.com/docs/plugins/email-otp) for settings and errors.
