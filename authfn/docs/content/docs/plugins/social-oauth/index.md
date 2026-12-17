---
title: Social OAuth plugin
description: Google, Apple, and GitHub OAuth — plus a resolver hook for custom providers and a native Apple flow for iOS.
---

# Social OAuth plugin

`authFnSocialOAuthPlugin` adds OAuth-based sign-in for the providers you configure. The bundled providers are **Google**, **Apple**, and **GitHub**; you can also add a custom OAuth 2.0 / OpenID provider through a resolver. The plugin handles state generation, token exchange, identity resolution, and account linking.

```ts
import { authfn, authFnPlugins } from 'authfn';
import { authFnSocialOAuthPlugin } from '@authfn/social-oauth';

const authApp = authfn({
  plugins: authFnPlugins(authFnSocialOAuthPlugin()),
});

authApp.createServer({
  database,
  pluginRuntime: {
    socialOAuth: {
      providers: {
        google: {
          clientId: process.env.GOOGLE_CLIENT_ID!,
          clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
          allowlistedReturnTo: ['https://app.example.com/post-auth'],
        },
        apple: {
          clientId: process.env.APPLE_CLIENT_ID!,
          clientSecret: process.env.APPLE_CLIENT_SECRET!,
          nativeClientIds: ['com.example.app'],
        },
        github: {
          clientId: process.env.GITHUB_CLIENT_ID!,
          clientSecret: process.env.GITHUB_CLIENT_SECRET!,
        },
      },
    },
  },
});
```

`defaultHandoffMode` is a factory option. Provider secrets, fetchers, and clocks are `pluginRuntime.socialOAuth`.

## Configuration

```ts
interface SocialOAuthPluginConfig {
  defaultHandoffMode?: 'none' | 'session-token';
  bindBrowserState?: boolean;
  allowWebSessionTokenHandoff?: false;
  requireHandoffChallenge?: boolean;
  handoffCodeTtlSeconds?: number;
}

interface SocialOAuthPluginRuntimeConfig {
  providers: Partial<Record<'google' | 'apple' | 'github', AuthFnSocialProviderConfig>>;
  fetcher?: OAuthFetchLike;
  tokenHttpClient?: OAuthTokenHttpClient;
  now?: () => Date;
  diagnostics?: false | SocialOAuthDiagnosticsConfig;
}

interface AuthFnSocialProviderConfig {
  clientId?: string;
  clientSecret?: string;
  clientSecretResolver?: OAuthClientSecretResolver;       // fetch from a secrets manager
  allowlistedRedirectUris?: string[];                     // OAuth provider redirect URIs
  allowlistedReturnTo?: string[];                         // post-auth landing pages
  scopes?: string[];                                      // override default scopes
  nativeClientIds?: string[];                             // for native flows (Apple)
  linkByVerifiedEmail?: boolean;                          // override accountLinking.oauthByVerifiedEmail
  profileResolver?: AuthFnSocialProfileResolver;          // custom identity extraction
}
```

| Option | Stage | Default | Notes |
| --- | --- | --- | --- |
| `defaultHandoffMode` | factory | `'none'` | `'session-token'` requests a handoff on web redirects and requires `handoffChallenge`. Native return targets infer `'session-token'`. |
| `bindBrowserState` | factory | `true` | For cookie-bound sign-ins, the browser must store the short-lived HttpOnly binding cookie set by `/social/start` (`__Host-` on HTTPS). The callback refuses a missing or different cookie with `AUTHFN_OAUTH_STATE_INVALID`. See [Handoff mode](#handoff-mode) for fetch credentials and the verifier-bound fallback. Native shells that cannot carry the binding cookie can set this to `false`. |
| `allowWebSessionTokenHandoff` | factory | omitted | Deprecated. `false` is accepted for compatibility. `true` throws a configuration error. |
| `requireHandoffChallenge` | factory | `false` | Native session-token handoffs must send `handoffChallenge`; see [Handoff code exchange](#handoff-code-exchange). |
| `handoffCodeTtlSeconds` | factory | `60` | Lifetime of a one-time social handoff code, in whole seconds from 1 to 300. |
| `providers` | `pluginRuntime.socialOAuth` | required | Map of provider id → config. |
| `fetcher` | `pluginRuntime.socialOAuth` | global `fetch` | Inject a custom fetcher (proxy, instrumentation). |
| `tokenHttpClient` | `pluginRuntime.socialOAuth` | default | Override the token endpoint client. |
| `now` | `pluginRuntime.socialOAuth` | system clock | Override the clock (tests). |
| `diagnostics` | `pluginRuntime.socialOAuth` | `false` | Configure diagnostic event reporting, or disable it explicitly. |

## Per-provider deep dives

- [Google](./google) — scopes, prompt parameters, hosted-domain restriction.
- [Apple](./apple) — JWT-based client secret, native Apple flow, the form_post quirk.
- [GitHub](./github) — emails endpoint, organization membership.
- [Custom providers](./custom-providers) — wiring a provider that's not in the bundled set.

## Routes

The plugin mounts the following routes (paths shown relative to the kernel's basePath, typically `/auth`):

| Method | Path | Operation ID | Notes |
| --- | --- | --- | --- |
| `POST` | `/auth/social/start` | `startSocialOAuth` | Begin a flow. Body: `{ provider, returnTo?, callbackMode?, handoffMode?, handoffChallenge? }`. |
| `GET` | `/auth/social/callback/:provider` | `callbackSocialOAuth` | Provider's `redirect_uri` lands here. |
| `POST` | `/auth/social/callback/:provider` | `callbackSocialOAuthForm` | For Apple's `form_post` response_mode. |
| `POST` | `/auth/social/handoff/exchange` | `exchangeSocialHandoff` | Exchange a one-time handoff code and its verifier for a bearer session. Body: `{ code, verifier }`. |
| `POST` | `/auth/social/native/apple/start` | `startNativeAppleSignIn` | Native Apple flow start. |
| `POST` | `/auth/social/native/apple/complete` | `completeNativeAppleSignIn` | Native Apple flow complete. |
| `POST` | `/auth/social/disconnect/:provider` | `disconnectSocialOAuth` | Remove a provider's identity from the current user. |

## Handoff mode

- A web redirect with `handoffMode: 'none'` sets session cookies at the callback. The browser completing the callback must carry the binding cookie from `/social/start` by default.
- A web redirect with `handoffMode: 'session-token'` requires `handoffChallenge`. This applies to absolute `http(s)` URLs and relative paths, including when the server infers the handoff mode from `defaultHandoffMode`.
- A native return target can still receive a session token without a challenge. Set `requireHandoffChallenge: true` to require a code handoff for native redirects too.
- With `callbackMode: 'json'`, `handoffMode: 'session-token'` returns the session handoff in the response body.

For a cookie-bound sign-in, make the `/social/start` request in the browser that will complete the callback. The browser must store the binding cookie from the response's `Set-Cookie` header. Use the same hostname for `/social/start` and the configured provider callback URL. The cookie is host-only, so the browser withholds it from other hostnames on the same site.

A same-origin fetch can use the default `credentials: 'same-origin'`. A cross-origin fetch needs `credentials: 'include'` and a server that allows credentialed CORS from the app's origin. With `credentials: 'omit'`, the browser ignores `Set-Cookie` and the callback fails with `AUTHFN_OAUTH_STATE_INVALID`. [Fetch Standard](https://fetch.spec.whatwg.org/#concept-request-credentials-mode)

Cross-site fetches need an HTTPS AuthFn endpoint so the binding cookie can use `Secure` and `SameSite=None`. A `SameSite=Lax` binding cookie also cannot accompany Apple's cross-site form POST callback. Even with HTTPS and `credentials: 'include'`, third-party cookie blocking can prevent the browser from storing the binding cookie. Safari blocks third-party cookies by default. [WebKit tracking prevention](https://webkit.org/tracking-prevention/#full-third-party-cookie-blocking)

Web apps that cannot carry the binding cookie should use the [verifier-bound code handoff](#handoff-code-exchange) with `handoffChallenge`. When using `createBrowserHandoff`, add the app's bare origin (for example, `https://app.example.com`) to the provider's `allowlistedReturnTo`. The helper adds a fragment to the return URL. See [Browser social handoff](../../sdk/client#browser-social-handoff) for the client setup.

## Handoff code exchange

The client keeps a random verifier (43–128 characters) and sends `handoffChallenge`, the base64url SHA-256 of the verifier, to `/social/start` with `handoffMode: 'session-token'` and a web or native `returnTo`. The callback redirects to `returnTo#token=<one-time code>&handoff=code&regionId=...` without issuing a session or setting cookies. The client calls `POST /social/handoff/exchange` directly with `{ code, verifier }` and receives the session in the response body. `client.exchangeSocialHandoff({ code, verifier })` makes that request. The code is stored hashed, can be redeemed once with its matching verifier, and expires after `handoffCodeTtlSeconds`.

Browser apps can let `createBrowserHandoff` from `@authfn/client` keep the verifier, bind the return to the flow that started it, and retire it after one use; see [SDK → Client → Browser social handoff](../../sdk/client#browser-social-handoff).

## Migrating to 0.3

- Remove `allowWebSessionTokenHandoff` from the plugin options. A web redirect cannot carry a session token.
- For web handoff, send `handoffChallenge` and redeem the code. `createBrowserHandoff` in `@authfn/client` 0.5.0 or later handles both steps.
- `bindBrowserState` is now on by default. Use `handoffMode: 'none'` for a web session cookie only if the callback browser can store the binding cookie from `/social/start` and send it back. Check the [fetch and cross-site cookie requirements](#handoff-mode). If your web deployment cannot carry the binding cookie, use the verifier-bound code handoff. Native shells that cannot carry the binding cookie can set `bindBrowserState: false`.
- If you override `handoffCodeTtlSeconds`, use a value of at most 300 seconds.

## Schema

The plugin contributes:

| Table | Purpose |
| --- | --- |
| `authfn_oauth_states` | One row per in-flight OAuth flow. Carries the signed state, code verifier, nonce, and intent. |
| `authfn_oauth_accounts` | One row per (user × provider) link. Carries the provider's account id, profile snapshot, scopes. |

## Identity resolution

After a successful token exchange, the plugin resolves the user's identity:

1. If you supplied a `profileResolver`, it runs first.
2. Otherwise, the bundled provider descriptor (Google: `userinfo` endpoint; Apple: identity token claims; GitHub: `user` + `user/emails`) is used.
3. The resolved profile carries `{ providerAccountId, email?, emailVerified?, name?, profile? }`.

If you need to enrich identity (e.g. fetch organizations from GitHub, fetch hosted-domain from Google), use a `profileResolver`:

```ts
profileResolver: async ({ providerId, tokenSet, fetcher }) => {
  const me = await fetcher(`https://api.github.com/user`, {
    headers: { Authorization: `Bearer ${tokenSet.accessToken}` },
  }).then((r) => r.json());
  return {
    providerAccountId: String(me.id),
    email: me.email ?? undefined,
    emailVerified: me.email_verified ?? false,
    name: me.name,
    profile: me,
  };
},
```

## Account linking

By default, OAuth identities for an existing email are *not* automatically linked. To enable, set `accountLinking.oauthByVerifiedEmail: true` (globally) or `linkByVerifiedEmail: true` on the specific provider config. See [Concepts → Account linking](/docs/core-concepts/account-linking).

## Allowlists

Both `allowlistedRedirectUris` and `allowlistedReturnTo` have no wildcard support. This is intentional — wildcards are the most common source of OAuth open-redirect vulnerabilities. To allow a family of return targets, list each one explicitly.

`allowlistedRedirectUris` is exact-match. An `allowlistedReturnTo` entry matches a `returnTo` that is the same string, or, when the entry is a bare origin with no path, query or fragment:

- `https://app.example.com` (or `http:`) matches any target with the same origin.
- A custom scheme such as `myapp://oauthsignin` matches targets with the same scheme, host and port (`myapp://oauthsignin/done` matches; `otherapp://oauthsignin` and `myapp://other` don't). Custom-scheme URLs have no web origin, so they are never compared by origin.
- An entry without a host, such as `myapp:callback`, matches only itself.
- A relative path such as `/post-auth` matches only itself, and only when it is a plain path (one leading `/`, no `//`, backslash or control characters). The browser resolves it against the origin that serves the authfn callback, so use it only when the app and authfn share that origin. It follows the same handoff rules as an absolute web URL.

`javascript:`, `vbscript:`, `data:`, `file:`, `blob:`, `about:` and `filesystem:` targets are refused even if listed.

## Errors

| Code | When |
| --- | --- |
| `AUTHFN_OAUTH_PROVIDER_UNSUPPORTED` | Provider not configured. |
| `AUTHFN_OAUTH_STATE_INVALID` | State token malformed or expired. |
| `AUTHFN_OAUTH_STATE_REPLAYED` | State token already used. |
| `AUTHFN_OAUTH_CALLBACK_INVALID` | Provider returned an error or callback didn't match. |
| `AUTHFN_REDIRECT_URI_DISALLOWED` | `redirect_uri` or `returnTo` not on the allowlist. |
| `AUTHFN_RATE_LIMITED` | Provider rate-limited the request. |
| `AUTHFN_CONFLICT` | Email already in use; `accountLinking` policy declined. |
| `AUTHFN_2FA_REQUIRED` | OAuth sign-in succeeded but the user has 2FA enrolled. |

## Events

- `authfn.oauth.started`
- `authfn.oauth.completed`
- `authfn.oauth.failed`
- `authfn.user.created` (first-time sign-up)
- `authfn.account_linked` / `authfn.account_linking.conflict`
- `authfn.session.issued`

## Related

- [Concepts → Account linking](/docs/core-concepts/account-linking)
- [Plugins → Native handoff](../native-handoff)
- [Plugins → Two-factor](../two-factor)
- [Recipes → Adding a custom OAuth provider](/docs/recipes/custom-oauth-provider)
- [Examples → social-oauth](/docs/examples/social-oauth)
