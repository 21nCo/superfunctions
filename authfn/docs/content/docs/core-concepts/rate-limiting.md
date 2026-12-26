---
title: Rate limiting
description: What authfn does and doesn't enforce, and how to add the limits you need.
---

# Rate limiting

**The AuthFn HTTP rate limiter is off by default.** AuthFn logs this startup warning once per JavaScript realm. The built-in OTP and other route protections described below still apply.

```text
[authfn] WARNING: rate limiting is OFF. ...
```

Enable it with a `resolveClientIp` that reads the client's IP from your platform or a proxy you trust. Without `resolveClientIp`, every request is counted as the one IP `unknown`: the per-IP limits then apply to all your traffic together, so a handful of clients can lock everyone out. AuthFn warns about that too. A limiter at the edge (below) also helps, but the startup warning stays until `rateLimit` is enabled.

Pick the source that matches where AuthFn runs:

```ts
// Direct internet traffic to Cloudflare Workers with the visitor IP header preserved.
resolveClientIp: (request) => request.headers.get('cf-connecting-ip') ?? undefined,

// Behind one reverse proxy you control that appends the client IP to x-forwarded-for:
resolveClientIp: (request) => request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim(),
```

Each example holds only under its condition:

- **Cloudflare:** use this example for direct internet ingress where Cloudflare's `CF-Connecting-IP` header reaches the Worker. If a request transform removes the header, those clients share the `unknown` bucket. On same-zone Worker subrequests, `CF-Connecting-IP` reflects the calling Worker's `x-real-ip`. On cross-zone Worker subrequests, Cloudflare supplies a shared address. For Worker callers, read a verified client IP only from an authenticated caller. See [Cloudflare's request header documentation](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip).
- **Reverse proxy:** AuthFn's origin must accept traffic only from that proxy (a private network, firewall rules or mutual TLS). If the origin is also reachable directly, a client can send its own `x-forwarded-for`.

Never read a header a client can set directly (such as the first `x-forwarded-for` entry, or `x-real-ip` without a proxy that overwrites it): a client could then choose its own key and escape the limits.

authfn can enforce per-route limits through `createServer({ rateLimit })`. You should still put a limiter at the edge of your platform — a CDN, a WAF, a gateway — where it can deny traffic before any application code runs.

```ts
authApp.createServer({
  database,
  rateLimit: {
    enabled: true,
    mode: 'local', // 'strict' | 'best-effort' | 'local'
    // Direct Cloudflare ingress with the visitor IP header preserved.
    resolveClientIp: (request) => request.headers.get('cf-connecting-ip') ?? undefined,
    policies: {
      password: { ipLimit: 10, windowSeconds: 60 },
      'otp-send': { ipLimit: 5, windowSeconds: 60 },
    },
  },
});
```

Use `strict` with an atomic store, `best-effort` with a shared cache, or `local` for process-local protection. `resolveClientIp` must read a trusted platform or proxy context — forwarding headers are ignored unless you parse them there.

This page also documents the logical replay protections the kernel already enforces, and how to add extra limits with middleware or hooks.

## What authfn already enforces

A handful of routes have built-in protections that aren't traditional rate limits but serve a similar purpose:

- **OTP attempt counter.** Each OTP challenge tracks `attemptCount`. After a small number of failed verifications (per the plugin's config), the challenge is invalidated.
- **Per-email OTP budget** (TypeScript kernel). Wrong codes and new challenges are also counted per email across all challenges and purposes (by default 10 wrong codes and 20 challenges per hour). Requesting a new code does not reset the count. This is stored with the challenges, so it applies whether or not the HTTP rate limiter is enabled. Because the budget belongs to the email, anyone who knows an address can use it up and block that address's OTP sign-in and password reset until the window passes; enable the HTTP rate limiter as well, so a single client cannot do this cheaply. The Python port does not enforce this budget yet, only the per-challenge counter, and it has no `rateLimit` setting: a Python deployment must throttle OTP sends and verifications itself (at the edge, or in middleware in front of the AuthFn routes). On a database shared with the TypeScript kernel, compatibility is one-way: Python accepts codes the TypeScript kernel sent (it falls back to SHA-256 for hashes not in its own PBKDF2 format) and skips challenges the TypeScript kernel refused, but TypeScript does not accept Python's codes. So the Python OTP routes can check TypeScript-issued codes without the per-email budget: throttle them, or do not serve OTP verification from Python on a shared database.
- **OAuth state replay.** OAuth states are one-shot. Replaying the same state returns `AUTHFN_OAUTH_STATE_REPLAYED` and the request is rejected without further processing.
- **Native handoff codes.** One-time, short TTL.
- **Two-factor attempts.** When `rateLimit` is enabled, `/2fa/challenge`, `/2fa/confirm` and `/2fa/disable` use the `two-factor` policy: 30 requests per IP and 5 per challenge ID (for `/2fa/challenge`) or per session cookie (for `/2fa/confirm` and `/2fa/disable`, which only accept cookie sessions); challenge ids are trimmed and lower-cased before counting in a 5-minute window by default. Other body fields do not change the counter.

These protect against logical replay attacks but do not protect against high-volume probing or credential stuffing.

## What you should rate-limit

The following routes are sensitive enough to want explicit limits:

| Route | Limit by | Rationale |
| --- | --- | --- |
| `POST /auth/sign-in/password` | IP + email | Credential stuffing, brute force. |
| `POST /auth/sign-up/password` | IP | Mass account creation. |
| `POST /auth/otp/start` | IP + email | OTP-bombing attacks against a victim's inbox. |
| `POST /auth/oauth/:provider/start` | IP | Provider-side abuse / quota burn. |
| `POST /auth/2fa/challenge` | IP + user | Brute force on the second factor. |
| `POST /auth/api-keys` | IP + user | Mass key creation. |
| `DELETE /auth/account` | IP + user | Repeated cascade-delete abuse. |
| `POST /auth/password/reset/start` | IP + email | Reset-link spam. |

## How to enforce limits

Three good options, in increasing order of integration with authfn:

### Option 1: Edge-layer limiter

Cloudflare WAF rate limit rules, AWS WAF, fastly, your reverse proxy. Match on path, source IP, and for some routes a JSON-body field (`email`). This is the lowest-overhead option and works regardless of how authfn is deployed.

### Option 2: Middleware in front of authfn

Wrap your framework's authfn mount with a rate-limiting middleware. With Hono, for example:

```ts
import { rateLimiter } from 'hono-rate-limiter';

app.use('/auth/sign-in/*', rateLimiter({
  windowMs: 60 * 1000,
  limit: 10,
  // Use the same trusted source as your resolveClientIp (see above). This
  // example assumes direct Cloudflare ingress with the visitor IP header preserved.
  // Behind your own proxy, read the last x-forwarded-for entry it appended.
  keyGenerator: (c) => `${c.req.header('cf-connecting-ip') ?? 'unknown'}:${c.req.path}`,
}));

app.route('/auth', toHono(auth.router));
```

When the limit is exceeded, return a 429 with `Retry-After`. The first-party SDKs surface `AUTHFN_RATE_LIMITED` whether the kernel or your middleware emits it.

### Option 3: Custom plugin or hook

If your limiter needs to know about plugin-specific context (e.g. the resolved `userId` after sign-in), use a `before*` hook to enforce a per-actor limit:

```ts
import { AuthFnRateLimitedError } from 'authfn';

authApp.createServer({
  database,
  hooks: {
    async beforeSessionIssue(ctx, input) {
      const ok = await limiter.consume(`session:${input.userId}`, 5, 60_000);
      if (!ok) {
        throw new AuthFnRateLimitedError('Too many sign-ins; try again in a minute', {
          retryAfterMs: 30_000,
        });
      }
    },
  },
});
```

The kernel will translate the throw into a `429 AUTHFN_RATE_LIMITED` envelope with `details.retryAfterMs` carried through.

## How clients should behave

The client SDKs don't compute a delay for you; the caller decides whether to back off and retry:

- `@authfn/client` doesn't throw on a 429. It returns an error envelope: check `!result.ok`, then read `result.error.code` (`'AUTHFN_RATE_LIMITED'`) and `result.error.details`.
- Any other HTTP caller, Python included, reads the same `{ ok: false, error: { code, details } }` body from the 429 response. The Python `authfn` package is the server port: its `RateLimitedError` becomes that response; it doesn't call an AuthFn server.
- The built-in limiter sends `details.resetAt`, the ISO time its window ends. Wait until then before retrying.
- `details.retryAfterMs` is present only when your own hook throws it, as in the example above.
- On the social handoff exchange, `@authfn/client` keeps only `resetAt` from the details.

The Swift client throws `AuthFnError.server(code: "AUTHFN_RATE_LIMITED", message:)` and doesn't read `details`, so pick a backoff of your own there.

Show the user a "wait a minute and try again" message; don't auto-retry on the user's behalf without a backoff strategy.

## Multi-region and rate limiting

If you're multi-region and want a shared global limit (so that a credential-stuffing campaign hitting both `api.us` and `api.eu` is throttled in aggregate), use a globally-replicated counter store: Cloudflare D1 with replicas, AWS DynamoDB Global Tables, Redis with cross-region streams. Per-region limits without cross-region awareness are easier but won't catch a coordinated attacker.

## Observability

Every request the built-in limiter refuses emits one `authfn.rate_limited` event with `outcome: 'rejected'`. Its `metadata` has:

- `scope`: the route category, such as `password` or `otp-send`.
- `dimension`: the limit that refused the request, `ip` or `identifier`.
- `key`: the SHA-256 hash (hex) of the client IP or the identifier, so you can group refusals without the raw value. The hash is unsalted, so someone with the event can still test a guessed IP or email against it. Treat it as pseudonymous, not anonymous.

A sink that fails doesn't change the `429`. AuthFn doesn't await this event, but like every failed request the refusal also emits `authfn.request.failed`, which it does await. A slow sink, or one that writes events one after another, can therefore still delay the response. A `429` thrown by your own hook, or by a used-up OTP or two-factor challenge, doesn't emit this event.

## Related

- [Errors](./errors) — `AUTHFN_RATE_LIMITED`.
- [Observability](./observability) — `authfn.rate_limited` event.
- [Security](./security) — full threat model.
- [Hooks](./hooks) — `beforeSessionIssue` and others.
