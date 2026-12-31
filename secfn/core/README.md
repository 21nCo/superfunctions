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

Set `SECFN_MASTER_KEY` in the environment from your application’s secret store.

```ts
import {
  buildSecretAad,
  createStaticKeyProvider,
  decryptSecret,
  encryptSecret,
  getSecFnSchema,
} from "@secfn/core";

const masterKey = process.env.SECFN_MASTER_KEY;
if (!masterKey) throw new Error("Set SECFN_MASTER_KEY before running this example");
const keyProvider = createStaticKeyProvider(masterKey, "env:main");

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

## Scanning a folder

`scanDirectory` reads regular files recursively without following symlinks. It
skips unreadable files, files over the size limit (1 MiB by default), and
`.git` directories. The defaults also skip `node_modules`, `dist`, `build`, and `coverage` at
the scan root, and `.next` directories at any depth.

Starting in 0.0.6, the scan includes hidden files and directories such as
`.env.example` and `.settings/`. Version 0.0.5 skipped them. Pass
`excludePaths` to skip specific paths. The globs are relative to the scanned
folder and replace the default exclusions. The `.git` exclusion still applies.

```ts
import { createSecurityScanner } from "@secfn/core";

const scanner = createSecurityScanner({
  excludePaths: [".env.example", ".settings/**"],
});
const findings = await scanner.scanDirectory(process.argv[2] ?? ".");
console.log(findings.map(({ file, ruleId }) => ({ file, ruleId })));
```
