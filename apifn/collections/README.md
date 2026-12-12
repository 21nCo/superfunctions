# @apifn/collections

OpenCollection YAML read/write/run for ApiFn. Read and write portable API request collections, generate them from OpenAPI specs or routers, and run them as a test suite with assertions, scripting, and pluggable reporters.

## Installation

```bash
npm install @apifn/collections
```

## Features

- **Read / Write** — Load and persist an OpenCollection directory (`opencollection.yml` + per-request YAML + environments)
- **Generate** — Produce a collection from an OpenAPI document or a `@superfunctions/http` router
- **Run** — Execute a collection with sequential or parallel scheduling, retries, timeouts, and bail-on-failure
- **Assertions** — Chai-like `expect`/`test` runtime with JSON Schema and JSONPath support
- **Scripting** — Sandboxed pre-request and test scripts (Node `vm`, no `process`/`require`/`fetch`)
- **Reporters** — Console, JSON, JUnit XML, and silent reporters
- **Safety** — Secret redaction in captured request/response data, path-traversal-safe writes

---

## Reading & Writing

### readCollection

Reads an OpenCollection directory. Expects `opencollection.yml` at the root; files under `environments/` become environments; any YAML with both `info` and `http` keys is a request. Items are assembled into a nested folder tree.

```typescript
import { readCollection } from "@apifn/collections";

const collection = await readCollection("./.apifn/collection");
// { info, environments, items, rootDir }
```

### writeCollection

Persists a `Collection` back to its `rootDir` (writes `opencollection.yml`, `environments/*.yml`, and each request/folder). Paths are validated against traversal.

```typescript
import { writeCollection } from "@apifn/collections";

await writeCollection(collection);
```

### validateCollection

Returns `ValidationError[]` describing structural problems (missing `info.name`, malformed environments, requests missing `http.method`, etc.).

```typescript
import { validateCollection } from "@apifn/collections";

const errors = validateCollection(collection);
```

---

## Generating Collections

### openAPIToCollection

Build a collection from an OpenAPI document. Operations are grouped by tag (default) or first path segment.

```typescript
import { openAPIToCollection } from "@apifn/collections";

const collection = openAPIToCollection(openApiDoc, {
  baseUrl: "https://api.example.com",
  environmentName: "development",
  groupBy: "tag", // or "path"
  includeExamples: true,
});
```

### routerToCollection

Introspect a `@superfunctions/http` router and produce a collection in one step.

```typescript
import { routerToCollection } from "@apifn/collections";

const collection = routerToCollection(router, {
  baseUrl: "https://api.example.com",
  info: { title: "My API", version: "1.0.0" },
});
```

Path params `{id}` become `{{id}}` template variables and URLs are prefixed with `{{baseUrl}}`.

---

## Running Collections

### runCollection

Execute a collection against an environment. Returns a `RunReport`.

```typescript
import { readCollection, runCollection, createConsoleReporter } from "@apifn/collections";

const collection = await readCollection("./.apifn/collection");
const report = await runCollection(collection, {
  environment: "development",
  reporter: createConsoleReporter(),
  parallel: false,
  bail: false,
  retries: 1,
  timeout: 30_000,
});

console.log(report.summary);
// { total, passed, failed, skipped, errors, duration }
```

#### RunOptions

| Option | Type | Description |
|--------|------|-------------|
| `environment` | `string \| Environment` | Environment name or object (required) |
| `include` / `exclude` | `string[]` | Glob-ish patterns matched against path/name/`"METHOD url"` |
| `includePaths` | `string[]` | Exact collection-relative request paths to run |
| `parallel` | `boolean` | Run requests concurrently (default: sequential) |
| `concurrency` | `number` | Max concurrent requests in parallel mode (default: 4) |
| `timeout` | `number` | Per-request timeout in ms (default: 30000) |
| `bail` | `boolean` | Stop on first failure |
| `retries` | `number` | Retry network errors and HTTP 5xx responses (default: 0) |
| `delay` | `number` | Delay between sequential requests in ms |
| `httpClient` | `HttpClient` | Custom client (default: built-in fetch-based) |
| `cookieJar` | `CookieJar` | Shared cookie jar |
| `reporter` | `RunReporter` | Progress/result reporter |
| `overrides` | `Record<string, string>` | Variable overrides (highest precedence) |
| `processEnv` | `NodeJS.ProcessEnv` | Explicit values for `{{process.env.NAME}}` (default: empty) |
| `allowScripts` | `boolean` | Execute scripts from a trusted collection (default: false) |
| `redactHeaders` | `string[]` | Extra headers to redact in captured data |

A request passes when its status matches the expected status (default `< 400`, or `settings.expectedStatus`) and no assertion fails.

**Redaction:** results leave the runner (the returned report and every reporter call) only after `sanitizeRequestResult` from `@apifn/core`; the JSON, JUnit and console reporters and the LogFn reporter apply it again, so a result passed to them directly is redacted too. The console and LogFn reporters keep their own per-run registry (`createReportBoundary` from `@apifn/core`), seeded at `onStart` from the environment (inline, or named in the collection), collection variables, overrides, `processEnv`, the cookie jar, `redactHeaders` and every item's request template (through folders) they receive, and from each item's request (URL, query and path parameters, headers, body and auth) at `onRequestStart`. Skipped items are registered before their names reach a report. A report sanitized once is not parsed again: reporters only re-apply the registry to its bodies, so the returned report, JSON and JUnit carry the same body. The runner keeps only sanitized, capped results and sanitizes them once more with the registry as it stands when the run completes. Only a send that rejects is retried (and a 5xx, with `retries`): a response the client returned is never resent, even when its status or headers cannot be read (a fetch body read that rejects after the head is retried as a rejected send, as before), and redaction, test scripts and reporters never resend a request. A failure while capturing or redacting withholds that field instead of rejecting the run. A header map is read as a record, a `Headers` object or a list of pairs, with text values only, and each header is read once: scripts see that same snapshot (a header whose getter threw throws the same error when a script reads it). Any other shape or value, like an unreadable header or redirect log, or a credential collection that fails on any attempt or redirect hop (a URL that does not parse), makes the item's provenance incomplete for the rest of the item, retries included; so does the `provenanceIncomplete` option of `sanitizeRequestResult` and `sanitizeRunReport` (for every result of a report), or a response marked `incomplete: true` (a client response passed on). The result then keeps only its status, status codes, sizes, durations, attempt numbers, assertion outcomes, an HTTP method, header names, the runner's provenance warnings, and names and paths scrubbed of known values; every other value (URLs, header values, bodies, errors, assertion text, other warnings and extra members) is withheld. Reporters see plain data only: a function or `toJSON` hook in a result is dropped, never run.

- Structured data is redacted exactly. URLs (the request URL, redirect records, `Location`, `Content-Location` and `Referer`, each resolved against the hop that carried it) are parsed by the WHATWG URL parser; userinfo is removed and credential query and fragment parameters (by key, such as `code`, `state` or `access_token`, split on `&` as `URLSearchParams` does) become `[REDACTED]`, and a URL with nothing to redact is kept as written. An explicit empty query or fragment (`?`, `#`, `custom:token=…?#`) is kept, on an opaque-path URL too. A URL that does not parse keeps only the text before its first `:`, `@`, `?`, `#`, `\`, `;` or `=`. The base runner's body keys (`passcode`, `totp`, any key ending in `token`, `code`, `otp`, …) are redacted in URLs too, a `key=value` path segment included (`/x/token=…` loses the value and the rest of the path). The path is also read as written, tokenized as the parser tokenizes it (a backslash is a slash for `http`, `https`, `ws`, `wss`, `ftp` and `file`; `.`, `..` and `%2e` segments; surrounding spaces and controls, tabs and newlines removed), so a position the parser's dot-segment removal drops (`/token=…\..\safe`) is still found. A query or fragment that is itself a URL (absolute or scheme-relative), and each `&` part of a query, fragment or form body that is one (after `a=1&`), is read as a URL first and then as a parameter list, so an `=` in its userinfo never splits it before its userinfo is removed. A relative `Location`, `Content-Location` or `Referer` header is emitted as its own text with only the masked spans replaced (query and fragment parameters, keyed segments, matrix values), so `./`, `../` and empty segments stay as written and it resolves against the hop that carried it to the same target (when a later `..` climbs out of a keyed segment the cut would remove, as in `/token=…/../../safe`, its dot-resolved path is emitted instead: `/safe`); the scheme of the URL it came from (with a stand-in host, so the base's host is never copied into it) only classifies it, exactly as the parser resolves it, so `https:/token=…` under an `https` URL is a path. A keyed segment's value runs to the end of the path, as for any URL. A URL nested in a parameter has no base, so a special-scheme one without `//` is read both on its own and as a path under its scheme. Each `key=value` path segment is recorded on its own (`/password=…/access_token=…`), and so is a URL (with its userinfo) that starts at a later segment of what a keyed segment cuts off (a scheme, or `//` before an authority, after `/token=a/`), read to the next such start, so the work stays linear (past eight starts, provenance is incomplete), and a URL with userinfo syntax that does not parse is withheld and its userinfo recorded. A host that holds a known value as the parser decodes it (`https://%74…`) is replaced whole. A parameter value, matrix parameter value or opaque-path value that holds a URL or a parameter list (`next=/cb?code=…`, `x=1;token=…`, `;access_token=<encoded URL>`, percent-encoded or not) goes through the same rules, and so does a matrix part with no key or an empty key that holds an absolute URL (`;<encoded URL>`, `;=<encoded URL>`) and an opaque path that is itself a URL (`custom:` before an `https` URL with userinfo). A credential matrix value that starts a URL across segments (`/a;access_token=https:` and then `//`, userinfo, host and path) is cut like a keyed segment, and so is a matrix or keyed-segment value under any key (empty included) that is only a scheme with userinfo in a following segment (`/a;next=https:`, `/next=https:`), and a bare scheme (`https:`) is never recorded as a value, so a report URL keeps its own scheme. An opaque path is masked to the next `&`, and its values split on `;` too are recorded (`urn:x:token=…;client_secret=…`); a value the parser reads as an absolute URL (`https:u:p@h` without slashes, after leading spaces or tabs) is read as a URL, and also as a list when it has `=`. Headers are redacted by name (`authorization`, `cookie`, `x-api-key` and similar, names with credential words, plus `redactHeaders`). Cookies are split on `;` and each `Set-Cookie` field is redacted on its own; one quote rule covers both headers: a value whose quote is still open at the next `;` or `,` is redacted to the end of its field, so no quoted text is ever read as a cookie name (a backslash never closes a quote); every cookie value is redacted (the first `Set-Cookie` pair whatever its name), an attribute keeps only a value of its own strict syntax (`Path=/x` without `,`, `Domain=a.example`, `Max-Age=60`, an RFC 1123, RFC 850 or asctime `Expires` date), and any other attribute value is redacted, and a part without `=` or with a name that is not a token is redacted whole, as is a `Set-Cookie` field whose first pair is not `token=value` (no `=`, or a name such as `bad name`). Parameters are decoded as `URLSearchParams` decodes them (a malformed escape stays literal), and a key or a part without `=` that holds a URL loses its userinfo too. JSON bodies are redacted by member (a credential member's value whatever its JSON type, `false` and `null` included, a count excepted; `null` and booleans are never recorded), including the value of a `{name, value}` object or `[name, value]` pair in any member order; form bodies by key. One name rule covers query, fragment and form keys, header names, JSON members and the name of a name/value object, OAuth 1.0a and OIDC keys included (`pwd`, `oauth_verifier`, `id_token_hint`); `state` and `nonce` are credentials except as JSON members, and metadata names such as `token_type` are not.
- Other text (non-JSON bodies, header values, errors, assertion names and values, warnings) gets three linear passes: credential values the run already knows, a line-oriented keyword rule that redacts from a credential key and separator to the end of its line (and further while brackets stay open), the enclosing container of a quoted credential name such as `"X-Api-Key"`, private keys and `Bearer` credentials, and URL tokens through the URL rule above, which owns a URL's values (keys inside a URL, an opaque path such as `mailto:token=…` included) and only the URL's own extent, so a safe `&page=2` after a redacted value stays, and text after the whitespace that ends a URL is read by the other passes. These passes only add to the base runner's text rule: after them, every value of one of its body keys written as `key=value` (up to `&` or whitespace, in a URL path, matrix, opaque path or host too) is redacted to that extent (a path, `;`, `,`, `?` or `#fragment` after the value goes with it, as in the base) and recorded, unless the value is exactly a redaction marker followed by `&`, whitespace or the end, so a second pass changes nothing. This pass may over-redact.
- The run keeps one registry of credential values, seeded before the first reporter call and the first send from credential-named variables, environment entries and jar cookies and updated with what each send puts on the wire (including the jar cookie the client adds), each response, redirect and retried 5xx response, and the variables and cookies each script sets (after every script, and a variable, request URL, body or header when the script assigns it, so a value a script sets, removes and echoes in an error is covered). What the URL rule redacts in any other header (`Link`, `Refresh`) is recorded too, and so is what the text passes redact in a non-JSON, non-form request or response body and in each JSON string leaf (`{"msg":"token=…"}`). Every output string, URL fields included, is scrubbed of these values, as written and in decoded form (`%74…`, `+` for a space); the registry's automata are log-structured, so adding a value per request and scrubbing in between stays near linear over a run. A top-level URL (the request URL, a result or hop URL) is recorded with the same parse the report uses (`https:alice:…@host` has userinfo). A body cut at the 10 MiB cap is recorded as cut, so every later pass trims any end that begins a known value (even after an earlier copy of the value shrinks the body), and the body stays within the cap after the final scrub. The returned report (and so the JSON and JUnit output) is built from the sanitized results, scrubbed again with the registry as it stands when the run completes, so a value a later or parallel request reveals is scrubbed from every result; streaming callbacks (`onRequestComplete`, so LogFn and console output) receive those final results, in item order, when the run completes, since a sink cannot retract a record. The values recorded from URLs, forms and cookies are exactly the ones the structured redaction replaced, read in the same parse. Only values under credential keys or names are recorded (any length from 4 characters; a whole masked value of 3 characters is matched only as a whole word), never literals or token counts; a `code` (in any URL, form or matrix position) whatever it looks like only from a code exchange (a request body whose `grant_type` is `authorization_code` or another code grant, not `client_credentials`), otherwise only when it is opaque (a digit or base64 punctuation, or mixed case that is not camelCase or PascalCase words, as a generated code is, but not an identifier such as `HTTP_404`, `VALIDATION_ERROR` or `InProgress`, with or without `state` beside it), never from variables, and values under names that also name plain data (`key`, `state`, `nonce`, `auth`, `sig`, a `*Key` member) only when they are opaque. A cookie value (header or jar) is recorded when its cookie is named as a credential (`sid`, `session`, `csrf`, … as a word of the name, so `connect.sid` and `PHPSESSID` are and `sidebar_state` is not) or the value is opaque, so `theme=dark` is not. Separator-joined words with at most one digit run each, or a short digit run before letters (`ERR42_BAD_REQUEST`, `OAUTH2_ERROR`, `ERR_2FA_REQUIRED`), and camelCase or PascalCase words with short digit runs between them (`Http404Error`, `OAuth2Error`) are identifiers (an unseparated run such as `HTTP40400` and a UUID are not), and a decimal value under a count's name (`x-ratelimit-remaining-tokens`, `*-remaining`, `*-limit`) is never recorded. A URL or list nested under a credential key is read for its own credentials too (up to three levels; a deeper `next=` chain is masked whole and makes provenance incomplete), and so is what a keyed path segment cuts off (`/token=a&client_secret=…`). Capture follows masking: the one function that writes a marker over a value reports the masked text to the registry, so every value a reporting position masks is recorded (collection runs the same redaction as the report and discards its output). The registry records the masked text, its decode forms (percent-decoded once, backslash and `\uXXXX` escapes decoded once, and both orders) and, in each form, its whitespace tokens and every maximal run of letters, digits and `-._~+/=%` (from 4 characters). Left out, and nothing else: a known auth scheme as the first token of `Authorization` or `Proxy-Authorization`, a name before `=` (its value is recorded; after `?`, `&`, `#`, `;` or `/` it is judged by that name's weak-name rule, so `?state=pending` is not), a scheme before `:/` or `:\`, a URL authority's host and port, and the quoted value of a descriptive Digest param (`realm`, `uri`, `algorithm`, `qop`, `nc`, `charset`, `userhash`). So a credential header (`Authorization`, `X-Api-Key`, a configured name; the whole value is always masked) has every value in it recorded whatever quotes, brackets, delimiters, JSON literals or escapes surround it (a name before `:` is recorded too, an accepted over-match), and nothing in a masked value is parsed, so an unclosed quote or container needs no special case. A masked value over 64 KiB cannot be recorded whole and makes provenance incomplete. A value under a weak or generic name that is not opaque as a whole (`auth: Bearer …`) records only its opaque pieces, so `code: HTTP 404` records nothing; what the Layer 2 keyword rule masks in prose is recorded only where it is opaque; a `{{variable}}` placeholder left in a collection's request template names a variable and is never recorded. A `Basic` credential's password is recorded as UTF-8 (and as its Latin-1 bytes when they differ). A body a script assigns is read under every reading a send could give it (form, JSON and text), whatever its content type when it is assigned. Observing scripts never changes what they do: `req`, `req.headers`, `env` and the cookie jar forward every operation as the plain objects would (accessor definitions, `Object.freeze`, any jar property), and no getter, `toString` or `valueOf` runs for the observer. A write it cannot read that way (an accessor, an object value, a script's `Proxy`, a frozen `req` or jar) makes the item's provenance incomplete. Every route to `req.headers` (a read, `Object.getOwnPropertyDescriptor(s)`) gives the observing view of the runner's headers; a headers object the script assigned is returned as assigned, so after `req.headers = h`, `req.headers === h` is `true`. Writes through `h` are not seen, so assigning a headers object that is not frozen makes the item's provenance incomplete (the request is still sent as the script left it); set headers through `req.headers[name]` to keep the report's diagnostics. After the pre-request scripts the request is read once, each getter called once, and every attempt sends that one read, which is also what the report records. A field whose read throws, whatever it throws (`undefined` and `null` included), is never sent: each attempt fails with that error and the item's provenance is incomplete.
- Collection and environment names and request names and paths are redacted with the run registry in the run report, JUnit suite and test case names, console output and LogFn events (`onStart` and `onRequestStart` receive sanitized names). `resultItemOf(result)` returns the collection item a report result ran, for callers that correlate results with items (the reported path is sanitized).
- When part of a response cannot be read (a header, a header map that is not an object, or a redirect log that is not a list of hops with a text `url` and `location`), credentials it carried could not be recorded, so the report withholds the body and every value derived from the response (assertion names and expected, actual and error values, error text), for that request's retries too. Scripts get the response headers as one read-once record snapshot (`HttpClientResponse.headers` is a `Record<string, string>`), the same snapshot the report collects, and assertion outcomes are unchanged.

The report shows the request as sent and the response as received. The response body is redacted in full before it is cut to the 10 MiB capture limit.

---

## Reporters

| Reporter | Factory | Output |
|----------|---------|--------|
| Console | `createConsoleReporter({ color?, write? })` | Colored per-request badges + summary |
| JSON | `createJsonReporter({ write?, indent? })` | Full `RunReport` as JSON |
| JUnit | `createJUnitReporter({ write? })` | JUnit XML (`reportToJUnitXml(report)` for a string) |
| Silent | `createSilentReporter()` | No output |

```typescript
import { runCollection, createJsonReporter } from "@apifn/collections";

await runCollection(collection, {
  environment: "development",
  reporter: createJsonReporter({ indent: 2 }),
});
```

---

## Assertions

`createAssertionRuntime()` returns a Chai-like `expect`/`test` API used inside test scripts.

```typescript
import { createAssertionRuntime } from "@apifn/collections";

const { expect, test, getResults } = createAssertionRuntime();
const response = {
  status: 200,
  body: { id: "usr_123", roles: ["admin"], profile: { email: "dev@example.com" } },
  responseTime: 120,
};

test("returns the user", () => {
  expect(response.status).to.equal(200);
  expect(response.body).to.have.property("id");
  expect(response.body.roles).to.include("admin");
  expect(response.body).to.have.jsonPath("$.profile.email");
  expect(response.responseTime).to.be.below(500);
});

const results = getResults(); // AssertionResult[]
```

Supported matchers: `.equal`, `.include`, `.matchSchema`, `.have.property`, `.have.length` / `.have.length.above`, `.have.jsonPath`, `.be.below`.

---

## Scripting

The runner rejects selected requests that contain scripts before sending any HTTP requests. Set `allowScripts: true` only when you trust the scripts as fully as local code. The Node `vm` context exposes host objects, and its 10-second synchronous execution limit cannot bound asynchronous work.

```typescript
import { executePreRequestScript, executeTestScript } from "@apifn/collections";
```

Use these helpers directly only with trusted script code.

- `executePreRequestScript({ code, env, req, cookies?, timeoutMs? })` — mutate `req`, set `env` variables before sending
- `executeTestScript({ code, env, req, res, cookies?, assertionResults, timeoutMs? })` — assert against `res` with `expect`/`test`

---

## Environments & Variables

```typescript
import {
  readEnvironments,
  selectEnvironment,
  interpolateVariables,
  resolveVariableContext,
  loadDotEnvFile,
} from "@apifn/collections";

const envs = await readEnvironments("./.apifn/collection/environments");
const env = selectEnvironment(envs, "development");

const context = resolveVariableContext({
  collection: {},
  environment: env.variables, // collection < environment < overrides
  overrides: loadDotEnvFile(".env"),
});

const { value, warnings } = interpolateVariables(
  "{{baseUrl}}/users?token={{process.env.API_TOKEN}}",
  context,
  { processEnv: { API_TOKEN: process.env.API_TOKEN } },
);
```

`{{var}}` tokens are replaced from the context. Unknown context tokens are left intact and reported in `warnings`. `{{process.env.X}}` requires an explicit value for `X` in the `processEnv` option and throws if the value is missing.

---

## HTTP Client & Cookies

```typescript
import { createFetchHttpClient, createCookieJar } from "@apifn/collections";

const jar = createCookieJar();
const client = createFetchHttpClient({ cookieJar: jar, followRedirects: true, maxRedirects: 10 });
```

The built-in fetch client handles redirects manually, strips sensitive headers on cross-origin redirects, downgrades 303 to GET, and injects/stores cookies via the jar.

## License

MIT
