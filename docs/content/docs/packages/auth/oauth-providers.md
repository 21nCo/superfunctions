---
package: "@superfunctions/oauth-providers"
description: Use bundled OAuth provider descriptors and validate scopes with the policy registry.
---

Use this package when your app needs provider URLs, default scopes and capabilities for Google, Microsoft, Yahoo, Apple or GitHub. A descriptor tells [OAuth flow](/docs/packages/auth/oauth-flow) how to talk to a provider. A policy tells your app which scopes and operations it should allow for a feature.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/oauth-providers
```

## Check a scope before starting a connection

```js
import {
  createDefaultProviderPolicyRegistry,
  getOAuthProviderDescriptor,
} from "@superfunctions/oauth-providers";

const github = getOAuthProviderDescriptor("github");
const registry = createDefaultProviderPolicyRegistry();
const scopes = ["read:user"];
await registry.validateScopes({
  providerId: github.id,
  feature: "profile.basic",
  requestedScopes: scopes,
  tenantId: "test-tenant",
  userId: "test-user",
  purpose: "Read a connected GitHub profile",
});

console.log(github.authorizationUrl); // https://github.com/login/oauth/authorize
```

Call this check before asking the provider for scopes. With the provider, callback URI and subject prepared as in the [OAuth flow example](/docs/packages/auth/oauth-flow), call `await flow.start({ ...startInput, scopes })` with the same nonempty scope list you validated. An empty or omitted scope list falls back to the provider descriptor's defaults. If your policy selects no scopes, stop before starting the connection. To request the defaults, validate them explicitly first and pass the same nonempty list. The provider and user still determine the scopes that are granted.

## Main API

- `getOAuthProviderDescriptor` and `listOAuthProviderDescriptors` return the provider settings used to start OAuth and call token endpoints.
- `getProviderPolicy` and `listProviderPolicies` describe provider capabilities, operation policies and allowed scopes.
- `createDefaultProviderPolicyRegistry` builds a `ProviderPolicyRegistry` with the bundled policies. Its default consent and audit stores are in memory. Pass persistent `consentStore` and `auditStore` implementations if your app needs to retain that data.

Pass a custom descriptor to [OAuth core](/docs/packages/auth/oauth-core) or [OAuth flow](/docs/packages/auth/oauth-flow) for providers outside the bundled set. See the [package README and source](https://github.com/21nCo/superfunctions/tree/dev/packages/oauth-providers).
