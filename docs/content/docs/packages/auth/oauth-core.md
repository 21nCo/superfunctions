---
package: "@superfunctions/oauth-core"
description: Build authorization URLs and validate callback state when your app owns OAuth orchestration.
---

Use this package to implement a custom OAuth lifecycle. It builds authorization requests and checks the callback against the issued state, including the provider and redirect URI. You supply the state store and the function that exchanges the authorization code.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/oauth-core @superfunctions/oauth-providers @superfunctions/oauth-storage
```

## Create an authorization request

This starts a GitHub connection without opening a browser or calling the token endpoint. The demo uses a fake client ID and an in-memory store.

```js
import { DefaultOAuthService } from "@superfunctions/oauth-core";
import { getOAuthProviderDescriptor } from "@superfunctions/oauth-providers";
import { MemoryOAuthStateStore } from "@superfunctions/oauth-storage";

const redirectUri = "https://app.example/oauth/github/callback";
const oauth = new DefaultOAuthService({
  providers: { github: getOAuthProviderDescriptor("github") },
  providerRuntimeConfig: {
    github: { clientId: "test-client-id", allowlistedRedirectUris: [redirectUri] },
  },
  stateStore: new MemoryOAuthStateStore(),
  async exchangeCodeForToken() {
    throw new Error("The demo only starts the connection");
  },
});

const result = await oauth.createAuthorizationRequest({
  providerId: "github",
  redirectUri,
  subject: { kind: "connection", tenantId: "test-tenant", userId: "test-user" },
});
console.log(new URL(result.authorizationUrl).hostname); // github.com
```

## Main API

- `DefaultOAuthService` implements `OAuthService`. Call `createAuthorizationRequest` to issue expiring state and add a PKCE challenge when the descriptor enables it. Call `handleCallback` to consume the state and pass the verified inputs to your exchange handler.
- `OAuthProviderDescriptor` describes endpoints and protocol behavior. The runtime configuration supplies client IDs and exact redirect URI allowlists. Keep state accessible to the server that handles the callback.
- `generatePkcePair` and `consumeStateOrThrow` expose lower-level helpers for a custom service.
- `redactOAuthValue` masks recognized credential fields before logging. Import it from `@superfunctions/oauth-core/redaction` in browser code.

Use [OAuth HTTP](/docs/packages/auth/oauth-http) for provider transport or [OAuth flow](/docs/packages/auth/oauth-flow) for a service that combines the pieces. See the [package README and source](https://github.com/21nCo/superfunctions/tree/dev/packages/oauth-core).
