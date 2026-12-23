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

## Redaction (`@secfn/core/redaction`)

The `./redaction` subpath cleans text before it reaches a log, report or snapshot. It has no Node built-in imports, so it runs in browsers as well as on the server.

Create one context per operation (one report, log event or snapshot), give it the secrets and field rules you already know, clean text through it, and discard it afterwards:

```ts
import { createRedactionContext } from "@secfn/core/redaction";

const context = createRedactionContext({
  knownSecrets: [process.env.API_TOKEN!],
  secretFields: ["X-Tenant-Ref"], // exact names whose values are credentials
  publicFields: ["password_policy"], // exact names that are never credentials by name
});
try {
  const line = context.clean(`password=${input} token=${other}`);
} finally {
  context.discard();
}
```

`redactText(text, options)` does the same for a single text.

- Each `clean` finds what to hide: values under credential names (`password=`, `"client_secret": "…"`, `apiKey: …`, `--token value`, `Bearer …`), including escaped spellings (`p\u0061ssword`, `refresh_t%6Fken`); provider tokens (AWS, GitHub, OpenAI, Stripe, Slack, Google, GitLab, npm, JWTs); private-key blocks, complete or truncated, with literal or escaped line breaks; and every known value (1 to 65,536 characters, matched exactly, even inside a word) in its JSON-escaped (plain JSON up to three layers deep; the HTML-safe Go and .NET spellings up to three layers for values up to 4,096 characters and one layer beyond; ASCII-only and escaped-slash ones in one layer), percent-encoded and form-encoded spellings.
- A value written without quotes (`password=…`, `--token …`) is hidden up to the next whitespace or the end of the line, whatever it holds, so text glued after it (`token=…&view=1`, `[password=…],ok`) is hidden with it. Its start, up to the first quote, bracket, `&`, `;`, `,`, `#`, `?`, `=` or backslash, is remembered as well as the whole hidden part, and the run is also read with value boundaries (a delimiter followed by the next `name=`, a closing quote or bracket followed by whitespace or more structure), so each credential in it is remembered on its own (`token=…&password=…`, `password=pa"ss…&user=x`).
- What it finds is remembered for the rest of the operation, so a later echo of one is hidden too: every value under a strong credential name (`password`, `secret`, `apiKey`, `*token`, `authorization`, `cookie` and the like), and every provider token. A bracketed value is remembered whole up to 512 characters, and each value in it that is a credential by its own key or looks generated; a cookie's value when its name is a credential name or it looks generated; and the credential after the scheme on an `Authorization` line (a `Bearer`, `Basic`, `Digest` or `Negotiate` with nothing after it stays readable). A value of four or more characters under a short-word name that also names plain data (`code`, `state`, `session`, `*key`) is hidden in place, but remembered only when it looks generated (eight or more token characters with a digit, base64 punctuation or mixed case) or is a numeric one-time code under `otp`. In prose, a run of eight or more token characters after `token` or `Bearer` is hidden and remembered whatever it looks like. Two contexts never share what they hold.
- The marker is fixed text. A value that happens to be part of it (`password=REDACTED`) is still replaced by the whole marker: the output shows only that a value was hidden, and switching to another marker would itself tell the reader the value was part of the first.
- Rendering replaces only the parts found. Overlapping or touching parts are merged against the original text, and each line of a hidden part becomes one marker (`[REDACTED]` by default), so line numbers still match the input.
- Field rules are exact names, compared without ASCII case, never patterns. A public field's value is still checked for tokens, private keys and known secrets.
- The context keeps every value out of its diagnostics: errors, `toString`, `util.inspect` and JSON never show one.
- Work is linear in the input. Text the engine cannot finish within its work limit (`maxWork`), or that would grow the context's known values past their limit, is hidden whole, and so is every later text cleaned through that context, since a value the unfinished text held may not have been learned.

Headers, cookies, form fields and bracketed values are covered where they are written in text, as described above. Structured inputs (header maps, cookie jars, form objects and other objects passed as values) and URLs are not covered by this subpath yet.
