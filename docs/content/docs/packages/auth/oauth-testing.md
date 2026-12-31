---
package: "@superfunctions/oauth-testing"
description: Test OAuth integrations using fake provider descriptors, browser flow fixtures and in-memory stores.
---

Use this package in tests that need OAuth inputs without contacting a real provider. The helpers supply fake endpoints and credentials, plus a browser flow fixture for checking request wiring and safe event output.

<!-- package-facts -->

## Install

```sh
npm install --save-dev @superfunctions/oauth-testing
```

## Set up a fake provider and browser intent

```js
import { strict as assert } from "node:assert";
import {
  createBrowserAuthFixture,
  createMockOAuthProviderDescriptor,
  InMemoryOAuthStateStore,
} from "@superfunctions/oauth-testing";

const fixture = createBrowserAuthFixture();
const provider = createMockOAuthProviderDescriptor({
  id: fixture.startInput.providerId,
});
const stateStore = new InMemoryOAuthStateStore();

assert.equal(new URL(provider.authorizationUrl).hostname, "mock.example");
assert.equal(fixture.startInput.subject.kind, "browser-auth");
assert.equal(await stateStore.get(fixture.callbackInput.state), null);
```

The state store starts empty. Configure your flow service with this store, the descriptor and a fake token client. Use the state ID returned by `start` in place of the fixture's placeholder when testing the callback.

```js
const { stateId } = await flow.start(fixture.startInput);
await flow.handleCallback({ ...fixture.callbackInput, state: stateId });
```

## Main API

- `createMockOAuthProviderDescriptor` supplies a descriptor with fake endpoints and accepts descriptor overrides.
- `InMemoryOAuthStateStore` and `InMemoryTokenVault` are test-friendly aliases of the in-memory storage implementations.
- `createBrowserAuthFixture` supplies sample start and callback inputs, a fake token set and a redacted event snapshot. `createAuthFnSchemaCompositionFixture` supplies AuthFn schema composition test data.
- `redactSecrets` recursively masks values of matching credential keys in test fixtures. Use [OAuth core's redaction helper](/docs/packages/auth/oauth-core) when redacting application output.

See [OAuth flow](/docs/packages/auth/oauth-flow) for wiring a service, [OAuth storage](/docs/packages/auth/oauth-storage) for production stores, and the [package README and source](https://github.com/21nCo/superfunctions/tree/dev/packages/oauth-testing).
