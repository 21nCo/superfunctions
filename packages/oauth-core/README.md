# @superfunctions/oauth-core

Shared OAuth primitives for provider descriptors, PKCE, redirect validation, and callback invariants.

## Install

```bash
npm install @superfunctions/oauth-core @superfunctions/oauth-storage
```

## Quick Start

```ts
import { DefaultOAuthService } from "@superfunctions/oauth-core";
import { MemoryOAuthStateStore } from "@superfunctions/oauth-storage";

const oauth = new DefaultOAuthService({
  providers: {
    github: {
      id: "github",
      authorizationUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      defaultScopes: ["read:user"],
      supportsPkce: true,
      supportsRefreshToken: false,
      tokenAuthMethod: "client_secret_post",
    },
  },
  providerRuntimeConfig: {
    github: {
      clientId: process.env.GITHUB_CLIENT_ID!,
      allowlistedRedirectUris: ["https://app.example/oauth/callback"],
    },
  },
  stateStore: new MemoryOAuthStateStore(),
  async exchangeCodeForToken() {
    return { accessToken: "access-token" };
  },
});
```

## Package Boundary

`@superfunctions/oauth-core` owns protocol-safe OAuth building blocks:

- provider descriptors
- authorization request creation
- redirect allowlist checks
- PKCE/state generation
- one-time callback state consumption

It does not own HTTP transport, token persistence, or route exposure. Use:

- `@superfunctions/oauth-http` for token exchange and revoke transport
- `@superfunctions/oauth-storage` for state/token persistence
- `@superfunctions/oauth-flow` when you want start/callback/refresh/disconnect orchestration
- `@superfunctions/oauth-router` when you want reusable HTTP routes on top of `oauth-flow`

### Provider transport descriptors

`OAuthProviderDescriptor` includes optional transport fields consumed by
`@superfunctions/oauth-http`: `tokenBodyEncoding` defaults to form encoding;
`tokenHeaders` adds provider-required request headers; `authorizationCodeTokenPath`
selects a nested authorization-code token object without changing refresh response
parsing; and `revocationResponse: "json-ok"` requires an explicit JSON `ok: true`
even when the provider returns HTTP 200. Omitting these fields preserves the
default root-token and HTTP-status behavior.

## Browser-safe redaction

`redactOAuthValue` removes OAuth and session credentials from values before
they reach logs, reports or analytics. Browser code imports it from the
`@superfunctions/oauth-core/redaction` subpath, whose import graph contains no
Node built-in (the root entry also loads the `node:crypto` PKCE and state
helpers):

```ts
import {
  redactOAuthValue,
  type OAuthRedactionOptions,
  type OAuthRedactedValue,
} from "@superfunctions/oauth-core/redaction";

redactOAuthValue("/share#token=test-link-token");
// "/share#token=[REDACTED]"
redactOAuthValue({ code: "test-oauth-code", statusCode: 500 });
// { code: "[REDACTED]", statusCode: 500 }
```

The subpath exports only `redactOAuthValue`, `OAuthRedactionOptions` and
`OAuthRedactedValue`, with `import`, `require` and type conditions. The root
entry still exports the same symbols for Node consumers.

What it redacts in strings, object fields and `URL` values:

- Credential keys, as object fields, `Map` keys, URL parameters and `key=value`
  or `key: value` text: `code`, `oauthCode`, `oauthState`, `state`, `token`,
  `password`, `secret`, `apiKey` and any `…Token`, `…Secret` or `…Password`
  key in camelCase, snake_case or kebab-case (`accessToken`, `refresh_token`,
  `x-api-key`). Look-alikes such as `statusCode`, `errorCode`, `postcode` and
  `encode` are kept, and so are numeric `code` values and the `code` of a
  genuine `Error` from any realm (`ECONNREFUSED`, `OAuthCoreError` codes); a
  record that only inherits from `Error.prototype` has its `code` masked. Other
  credential fields are masked without being read, so getters do not run.
- Absolute URLs: credential query values, `key=value` assignments in the host,
  path and query parameters (`/reset;token=[REDACTED]`,
  `?view;state=[REDACTED]`), user info and the whole fragment. A query
  parameter value ends at `&`. In text, any other assignment in a URL keeps
  its text extent, so its value can run past the URL's end
  (`https://h.test/p;token=[REDACTED] public=ok`); a credential key that ends a
  URL also masks the value after it (`…&token: [REDACTED]`), and a credential
  key used as a scheme (`token:/…`) is read as an assignment, not a URL.
- Relative URLs (`/path`, `./path`, `../path`): credential query values and
  fragments made only of `key=value` pairs, including hash routes
  (`/#/callback?code=[REDACTED]`, `/#!/callback?…`), and the same free-text
  redaction as other strings in the path and parameters; any other fragment is
  removed. A quoted credential value is masked whole before `&`, `?` or `#`
  split the URL (`/cb?token="a&b"&next=ok` becomes
  `/cb?token=[REDACTED]&next=ok`).
- Redirect values: a query value that holds a URL, or a percent-encoded one, is
  redacted inside, up to two decoding layers in total, counting the URL's own
  query decoding (`?redirect=%2Fshare%23token%3D…` becomes
  `?redirect=%2Fshare%23token%3D%5BREDACTED%5D`). Malformed escapes decode to
  U+FFFD as in `URLSearchParams`.
- In `key=value` text, a credential value ends at whitespace, `,` or `;`
  followed by the next letter-led `key=`, so a credential containing `&`, `#`
  or `;0=` is masked whole. A quoted value is masked through its closing
  quote, along with text glued to that quote up to the next credential key. A
  key that starts with digits is read from its first letter after a `-`
  (`1-state=[REDACTED]`). Other values are kept, and assignments after them
  are still found (`view=ok&token=[REDACTED]`).

Free-text prose, other separators and encodings nested more than two layers
deep are not covered. Strings longer than `maxStringLength` (default 2,048) are
truncated after redaction.

Package-local `npm test` resolves installed dependency exports, not sibling
sources. Install the declared registry prerequisites before running release gates.

## Production Notes

- Keep provider descriptors static and resolve client/runtime secrets outside source control.
- Treat redirect allowlists as exact-match security controls, not loose prefixes.
- Use durable storage for issued state records in multi-instance deployments.
- Prefer `@superfunctions/oauth-flow` unless you intentionally need custom orchestration.

## Related Packages

- Shared storage: [../oauth-storage/README.md](../oauth-storage/README.md)
- Flow orchestration: [../oauth-flow/README.md](../oauth-flow/README.md)
- Route factories: [../oauth-router/README.md](../oauth-router/README.md)
