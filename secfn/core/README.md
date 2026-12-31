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

<!-- region:usage -->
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
<!-- endregion:usage -->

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

## Redaction

The redaction module cleans text before it reaches a log, report or snapshot. It runs in browsers and on the server.

Redaction reduces the risk of exposing secrets but cannot guarantee their removal, so keep secrets out of logs.

From the core package directory, create a context for each report, log event or snapshot. Provide known secrets and field rules, then discard the context when the operation finishes.

```ts
import { createRedactionContext } from "./src/redaction/index.js";

const context = createRedactionContext({
  knownSecrets: process.env.API_TOKEN === undefined ? [] : [process.env.API_TOKEN],
  secretFields: ["X-Tenant-Ref"], // exact names whose values are credentials
  publicFields: ["password_policy"],
});
try {
  const line = context.clean(`password=${input} token=${other}`);
} finally {
  context.discard();
}
```

`redactText(text, options)` does the same for a single text.

- Each `clean` looks for values under credential names, provider tokens, private-key blocks and known values. It recognizes JSON escapes, percent encoding and form encoding.
- A value written without quotes (`password=…`, `--token …`) is hidden up to the next whitespace or the end of the line, whatever it holds, so text glued after it (`token=…&view=1`, `[password=…],ok`) is hidden with it. Its start, up to the first quote, bracket, `&`, `;`, `,`, `#`, `?`, `=` or backslash, is remembered as well as the whole hidden part, and the run is also read with value boundaries (a delimiter followed by the next `name=`, a closing quote or bracket followed by whitespace or more structure), so each credential in it is remembered on its own (`token=…&password=…`, `password=pa"ss…&user=x`).
- The context remembers detected credentials and their encoded forms so it can mask them when they appear again during the same operation. Each context has its own registry. Use `addSecret` to register a known value for exact matching.
- The marker is fixed text. A value that happens to be part of it (`password=REDACTED`) is still replaced by the whole marker: the output shows only that a value was hidden, and switching to another marker would itself tell the reader the value was part of the first.
- Rendering replaces only the parts found. Overlapping or touching parts are merged against the original text, and each line of a hidden part becomes one marker (`[REDACTED]` by default), so line numbers still match the input.
- Field rules are exact names, compared without ASCII case, never patterns. A public field's value is still checked for tokens, private keys and known secrets.
- The context keeps every value out of its diagnostics: errors, `toString`, `util.inspect` and JSON never show one.
- Work is linear in the input. Text the engine cannot finish within its work limit (`maxWork`), or that would grow the context's known values past their limit, is hidden whole, and so is every later text cleaned through that context, since a value the unfinished text held may not have been learned.

Headers, cookies, form fields, multipart form parts, Basic credentials and bracketed values are covered where they are written in text, as described above. Two more methods read HTTP structures with the same context, so a value found in one is hidden in the others:

```ts
const headers = context.cleanHeaders(response.headers);
const body = context.cleanForm(rawBody, contentType);
```

- `cleanHeaders` takes a plain record, a `Headers` object, a Map or a list of `[name, value]` pairs. It masks credential and cookie values and scans both written and percent-decoded field values. Repeated fields are joined with `, ` (`set-cookie` with a line break), and the joined value is checked for known secrets again.
- A header map that is not plain text throughout, or that cannot be read in one stable pass (a getter, a hole, a `Headers`-like object that adds a field to a read that has ended, a record or list that is a proxy, or a list inside it that is one; telling these apart takes the runtime's `structuredClone`, and without it every record and list is refused), throws `RedactionSourceError`. Its credentials are unknown, so every later text cleaned through that context is hidden whole.
- `cleanForm` reads an `application/x-www-form-urlencoded` body field by field, ending each value at `&` only, and looks through up to three layers of percent-encoding. With another `contentType` the body is cleaned as text. When the type names both a form and something else, or cannot be read and may name a form, the body is hidden whole, and so is every later text.
- The context can decode a Basic credential (`base64(user:password)`) and remember the password, including when the credential was written with escapes.
- An ordinary short word after `Bearer` can be hidden elsewhere in the operation.
- A credential in a header, cookie, form field, form part or Basic credential, or after `Bearer`, that is longer than 65,536 characters cannot be remembered, so its text is hidden whole, header lines in plain text included (`cleanHeaders` throws `RedactionSourceError`), and so is every later text.
