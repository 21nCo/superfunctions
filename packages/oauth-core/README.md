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

`redactOAuthValue` masks recognized credential fields and patterns (such as
`token`, `state`, `code`, `oauthCode`, `…Token`, `…Secret` and credential URL
parameters) in values before they reach logs, reports or analytics. Look-alike
keys such as `statusCode`, `errorCode`, `postcode` and `encode` stay visible.
In text, an `Authorization` or `Proxy-Authorization` payload is masked to the
end of its line, including under percent-escaped key spellings such as
`%61uthorization`.

A last pass over every string masks credential spans in free text. It only
replaces text with the marker, so it never shows anything the passes before it
hid:

- credential names followed by `=` or `:` with `.`, `-` or spaces in the name
  (`api.key=…`, `"api  key": "…"`), after or before a percent escape
  (`%20apiKey = …`, `code%3D…`), and inside JSON escaped up to four quoting
  levels (`{\"token\":\"…\"}`);
- credential command-line options with a separate value (`--token …`,
  `-password "…"`, JSON argv `["--token", "…"]`); `--verbose x` and
  `--repo a/b` stay;
- URL userinfo the URL parser does not reach, including userinfo cut off at
  the end of the text (`https://user:…`); ports stay;
- `Bearer` and `Basic` credentials (prose such as "Basic authentication"
  stays), PEM private key bodies, `ghp_`, `github_pat_`, `glpat-`, `xox?-`,
  `sk-` and `spk_` tokens, AWS access key ids and JWTs.

To check whether a string carries a credential at all, redact it with a
`redactionMarker` that cannot occur in the input and look for that marker in
the result.

Browser
code imports it from the
`@superfunctions/oauth-core/redaction` subpath, whose import graph contains no
Node built-in (the root entry also loads the `node:crypto` PKCE and state
helpers):

```ts
import {
  redactOAuthValue,
  type OAuthRedactionOptions,
  type OAuthRedactedValue,
} from "@superfunctions/oauth-core/redaction";

redactOAuthValue("https://app.test/cb?token=test-link-token");
// "https://app.test/cb?token=%5BREDACTED%5D"
redactOAuthValue({ accessToken: "test-access-token", statusCode: 500 });
// { accessToken: "[REDACTED]", statusCode: 500 }
```

The subpath exports only `redactOAuthValue`, `OAuthRedactionOptions` and
`OAuthRedactedValue`, with `import`, `require` and type conditions. It is the
same redaction the root entry exports for Node consumers. The `maxStringLength`
limit (default 2,048) bounds diagnostic strings. The free-text scan can use the
full string to mask a recognized value that crosses the cut and keep the
shortening mark.

The free-text bracket scan can mask a whole multiline array or object,
including single-quoted elements on new lines, when the earlier passes
leave the opening bracket in place. Examples include `api.key=` and
`"api key":`. Multiline values under `password`, `api_key`, `client_secret`,
`auth_code`, or `authorization` can stay partly visible, including when the
length limit cuts inside an `auth_code` list. Quoted option values that begin
with a blank or punctuation after an escaped line break or tab can also stay
visible.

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
