---
package: "@superfunctions/oauth-flow"
description: Start, complete, refresh and disconnect OAuth connections with one service.
---

Use this package when your app manages provider connections or a browser OAuth flow. It coordinates state checks, token endpoint calls, and token persistence for connections. [AuthFn](https://authfn.com/docs) covers application sign-in and sessions. A browser flow built directly on this package needs your own identity and session handling.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/oauth-flow @superfunctions/oauth-providers @superfunctions/oauth-storage
```

## Start a connection

This local example builds the first redirect using a fake client ID. The process-local stores and key are for the demo.

```js
import { randomBytes } from "node:crypto";
import { createOAuthFlowService } from "@superfunctions/oauth-flow";
import { getOAuthProviderDescriptor } from "@superfunctions/oauth-providers";
import {
  AesGcmTokenCipher,
  EncryptedTokenVault,
  MemoryOAuthStateStore,
  MemoryTokenVault,
} from "@superfunctions/oauth-storage";

const redirectUri = "https://app.example/oauth/github/callback";
const testKey = randomBytes(32);
const flow = createOAuthFlowService({
  providers: { github: getOAuthProviderDescriptor("github") },
  providerRuntimeConfig: {
    github: { clientId: "test-client-id", allowlistedRedirectUris: [redirectUri] },
  },
  stateStore: new MemoryOAuthStateStore(),
  tokenVault: new EncryptedTokenVault(
    new MemoryTokenVault(),
    new AesGcmTokenCipher(() => testKey),
  ),
});

const result = await flow.start({
  providerId: "github",
  redirectUri,
  subject: { kind: "connection", tenantId: "test-tenant", userId: "test-user" },
});
console.log(new URL(result.authorizationUrl).hostname); // github.com
```

## Main API

- `createOAuthFlowService` takes provider descriptors, runtime configuration, a state store and a token vault.
- `start` returns the provider authorization URL. `handleCallback` consumes the state, validates the callback, exchanges the code and can persist the connection's tokens.
- `refresh` renews a connection's tokens for providers that support refresh. `disconnect` removes local tokens and reports whether remote revocation was attempted and how connection cleanup went.
- `identityHooks` lets your app resolve a browser identity or react to connection and disconnection events. `emitEvent` receives lifecycle events.

In a deployed app, resolve client credentials on the server and use durable state and token stores with a persistent key resolver. Set `tokenStorageMode: "encrypted-required"` to require encrypted storage for flows that persist tokens.

Add [OAuth router](/docs/packages/auth/oauth-router) to expose the service over HTTP and [OAuth storage](/docs/packages/auth/oauth-storage) to choose a backing store. See the [package README and source](https://github.com/21nCo/superfunctions/tree/dev/packages/oauth-flow).
