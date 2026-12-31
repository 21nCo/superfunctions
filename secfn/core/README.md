# @secfn/core

Core contracts and utilities for SecFn V1. The scanner's file, directory, and Git-history methods perform local file and `git` I/O; the other utilities are pure.

`@secfn/core` intentionally contains no database adapter, HTTP router, or framework integration. It provides the shared types that `@secfn/server` and `@secfn/runtime` build on.

## Exports

- Encryption primitives using AES-256-GCM with per-record IV and salt.
- `KeyProvider` and `createStaticKeyProvider` for default env/master-key workflows.
- AAD helpers binding encrypted versions to tenant, namespace, secret id, and version.
- Scanner interfaces, default secret rule pack, scanner engine, and table/JSON/SARIF reporters.
- RBAC, audit event, secret, service token, runtime, and server config types.
- `SecFnError` variants.
- `getSecFnSchema()` for `@superfunctions/db` schema discovery.
- `parsePermissionPattern`, `matchesPermissionGrant` and `hasPermission` for key grants: dot-separated patterns that belong to one owner, where each `*` stands for exactly one segment.
- These are separate from `matchesPermission` in `@secfn/server`, which reads colon-separated role permissions.

## Example

```ts
import {
  buildSecretAad,
  createStaticKeyProvider,
  decryptSecret,
  encryptSecret,
  getSecFnSchema,
} from "@secfn/core";

const keyProvider = createStaticKeyProvider(process.env.SECFN_MASTER_KEY!, "env:main");

const aad = buildSecretAad({
  tenantId: "acme",
  namespace: "web",
  secretId: "secret_123",
  version: 1,
});

const encrypted = await encryptSecret("plain", keyProvider, aad);
const plain = await decryptSecret(encrypted, keyProvider, aad);
const schema = getSecFnSchema();
```

Production storage, admin routes, runtime routes, RBAC services, rate limiting, and audit persistence live in `@secfn/server`.
