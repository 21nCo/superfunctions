---
package: "@superfunctions/oauth-http"
description: Exchange, refresh and revoke provider tokens through a dedicated HTTP client.
---

Use this package for token endpoint calls once your app or flow service has validated the OAuth callback. The client uses each descriptor's request encoding and authentication method. It normalizes token responses and provider errors, and applies a configurable retry policy.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/oauth-http @superfunctions/oauth-providers
```

## Exchange a code with a fake endpoint

This example replaces the network request with a local response. For a real exchange, use the default fetcher, a server-side client secret, and the code and PKCE verifier from your validated callback.

```js
import { DefaultOAuthTokenHttpClient } from "@superfunctions/oauth-http";
import { getOAuthProviderDescriptor } from "@superfunctions/oauth-providers";

const client = new DefaultOAuthTokenHttpClient({
  fetcher: async () => Response.json({
    access_token: "test-access-token",
    token_type: "Bearer",
  }),
});

const tokens = await client.exchangeToken({
  provider: getOAuthProviderDescriptor("github"),
  grantType: "authorization_code",
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
  code: "test-oauth-code",
  redirectUri: "https://app.example/oauth/github/callback",
});

console.log(tokens.tokenType); // Bearer
```

## Main API

- `DefaultOAuthTokenHttpClient.exchangeToken` supports authorization code, refresh token and client credentials requests. The provider determines which grants it accepts.
- `revokeToken` calls the configured revocation endpoint. `clientSecretResolver` can resolve credentials at request time for exchange or revocation.
- `OAuthHttpError` reports a normalized error code and whether the failure is retryable. Pass `retryPolicy` and `timeoutMs` when constructing the client to tune provider calls.

Use [OAuth core](/docs/packages/auth/oauth-core) for callback state checks and [OAuth flow](/docs/packages/auth/oauth-flow) for refresh and disconnect orchestration. See the [package README and source](https://github.com/21nCo/superfunctions/tree/dev/packages/oauth-http).
