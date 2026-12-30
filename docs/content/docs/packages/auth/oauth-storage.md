---
package: "@superfunctions/oauth-storage"
description: Store short-lived OAuth state, encrypted tokens, consent and revocation failures.
---

Use this package to give OAuth state and provider tokens a storage layer. State must survive the trip to the provider and back. The callback consumes it once, while a token vault keeps the token record for the connection.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/oauth-storage
```

## Store a token set

This example encrypts a fake token set, then retrieves it by connection ID. The memory store and temporary key live only for this process.

```js
import { randomBytes } from "node:crypto";
import {
  AesGcmTokenCipher,
  EncryptedTokenVault,
  MemoryTokenVault,
} from "@superfunctions/oauth-storage";

const sampleKey = randomBytes(32);
const vault = new EncryptedTokenVault(
  new MemoryTokenVault(),
  new AesGcmTokenCipher(() => sampleKey),
);

await vault.putTokenSet({
  tokenId: "test-token-record",
  tenantId: "test-tenant",
  userId: "test-user",
  providerId: "github",
  connectionId: "test-connection",
  tokenSet: { accessToken: "test-access-token" },
  keyRef: "test-key",
});

const stored = await vault.getTokenSetByConnection("test-connection");
console.log(stored?.record.connectionId); // test-connection
```

## Main API

- `OAuthStateStore` stores and consumes expiring state. `MemoryOAuthStateStore` suits tests and single-process demos.
- `TokenVault` stores connection token records. Wrap a vault with `EncryptedTokenVault` and `AesGcmTokenCipher` to encrypt token payloads before writing them. In a deployment, resolve a key by its `keyRef` so it remains usable across restarts and by every instance that reads the vault.
- `OAuthConsentStore` and `OAuthRevocationFailureStore` hold consent and recorded revocation failures.
- `createOAuthDbStorage` builds stores and model names for the shared database abstraction. SQL adapters are available when your app uses SQL directly.

Pass the stores to [OAuth flow](/docs/packages/auth/oauth-flow) or use the state store with [OAuth core](/docs/packages/auth/oauth-core). See the [package README and source](https://github.com/21nCo/superfunctions/tree/dev/packages/oauth-storage).
