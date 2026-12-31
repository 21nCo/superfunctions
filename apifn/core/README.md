# @apifn/core

Core JavaScript/TypeScript library for ApiFn — route introspection, schema conversion, OpenAPI generation, and diff. The other ApiFn npm packages build on `@apifn/core`.

## Installation

```bash
npm install @apifn/core @superfunctions/http
```

`@superfunctions/http` (`>=0.2.0 <0.4.0`) is a required peer. `@sinclair/typebox` and `@testfn/core` are optional peers: install them only to convert TypeBox schemas or to use the testFn adapter from `@apifn/core/testfn`, which also needs `@apifn/collections`.

## Features

- **Route Introspection** — Walk a `@superfunctions/http` router and describe every route (parameters, request bodies, responses, security)
- **Schema Conversion** — Convert Zod and TypeBox schemas to JSON Schema, with auto-detection and deduplication
- **OpenAPI Generation** — Produce an OpenAPI 3.1 document directly from a router
- **OpenAPI Parsing & Validation** — Parse YAML/JSON specs and validate them against the OpenAPI schema
- **Diff** — Compare two OpenAPI documents and classify changes as breaking / non-breaking
- **Request Idempotency** — Claim, settle and replay keyed requests through a host-supplied atomic store, with receipt-based commit recovery
- **Integrations** — First-class hooks for authfn, secfn, watchfn, logfn, and testfn

---

## OpenAPI Generation

### fromRouter

Generate an OpenAPI document from a `@superfunctions/http` router in one step. `FromRouterOptions` combines `OpenAPIGenerateOptions` (info, servers, security schemes) and `IntrospectOptions` (include/exclude/basePath).

```typescript
import { fromRouter } from "@apifn/core";

const doc = fromRouter(router, {
  info: {
    title: "My API",
    version: "1.0.0",
    description: "Public API surface",
  },
  servers: [{ url: "https://api.example.com" }],
  // IntrospectOptions
  include: ["/v1"],
  exclude: ["/internal"],
  basePath: "/api",
});
```

### introspectRouter

Describe a router's routes without generating a full document. Returns `IntrospectedRoute[]`.

```typescript
import { introspectRouter } from "@apifn/core";

const routes = introspectRouter(router, { include: ["/v1"] });
// [{ method, path, parameters, requestBody, responses, security }, ...]
```

### generateOpenAPI

Build the document from already-introspected routes. `fromRouter` does both steps and also fails if a published route has a `$ref` into an internal route.

```typescript
import { introspectRouter, generateOpenAPI } from "@apifn/core";

const doc = generateOpenAPI(introspectRouter(router), {
  info: { title: "My API", version: "1.0.0" },
});
```

---

## Parsing & Validation

### parseOpenAPI

Parse a YAML or JSON OpenAPI string into an `OpenAPIDocument`.

```typescript
import { parseOpenAPI } from "@apifn/core";
import { readFile } from "node:fs/promises";

const doc = parseOpenAPI(await readFile("./openapi.yml", "utf8"));
```

### validateOpenAPI

Validate a document without changing it. Returns validation errors (`ValidationError[]`) for a report or gate.
Validation accepts local JSON pointers by default and refuses external references. If you validate a split document, pass trusted, preloaded JSON or YAML in `externalReferences`, keyed by resolved document URI or absolute path without a fragment. Use slash-delimited `#/` pointers within preloaded documents. Validation does not read files or make network requests.
Escape literal `%`, `?`, and `\\` within path segments as `%25`, `%3F`, and `%5C`.
Drive-qualified Windows paths and native network-share paths accept either slash style in allowlist keys. Use a URI key for an explicit `file:` reference.
Preloaded YAML supports anchors and aliases within an expansion limit. Expand YAML merge keys before preloading.
For recursion in a preloaded document, reference a distinct schema definition. A preloaded `$ref` cannot point directly to itself.
Relative references use the preloaded document's retrieval URI or path as their base, matching Swagger Parser.
Literal `$ref` strings in examples and defaults are kept as data, including in preloaded schemas.
Use `validateAndDereferenceOpenAPI` when you also need the validated copy with references resolved. Recursive schemas can produce circular objects in that copy.

```typescript
import { validateOpenAPI } from "@apifn/core";

const errors = await validateOpenAPI(doc);
if (errors.length > 0) {
  // handle invalid spec
}
```

### createOpenAPIRequestValidator

Check a request's method, route and parameters against an OpenAPI 3.1 document. `validate` never throws: it returns the matched operation with the parsed parameters, or a typed invalid result whose `issues` name each failing location. `validateRequest` makes the same checks and then checks the request body (see [Request bodies](#request-bodies)).

```typescript
import { createOpenAPIRequestValidator } from "@apifn/core";

const validator = await createOpenAPIRequestValidator(doc, { basePath: "/api" });

const result = validator.validate(request); // a Fetch Request, or { method, url, query, headers }
if (!result.valid) {
  // result.code: "route_not_found", "method_not_allowed", "invalid_parameters" or "invalid_request"
  // A 405 response must name the allowed methods (RFC 9110, section 15.5.6).
  const headers = result.code === "method_not_allowed" ? { Allow: result.allowedMethods.join(", ") } : undefined;
  return Response.json({ issues: result.issues }, { status: result.status, headers });
}
const { path, query, header, cookie } = result.parameters;
```

Each result holds its own copy of the matched operation and of `allowedMethods`, so changing one does not affect the next. The document and the `externalReferences` map are read before creation first waits, so later changes to them have no effect.

- **Supported parameters** — A single string, number, integer, boolean or null value, or a list of them.
- **Out of scope** — Object parameters, `content` parameters, nested lists and combined schemas (`allOf`, `anyOf`, `oneOf`, `not`, `if`). One such parameter makes creation throw `OpenAPIRequestValidatorContractError` for the whole document, so a request is never checked against a rule the validator cannot apply.
- **References** — A parameter schema, or its `items`, may not have validation keywords beside a `$ref`, there or further along the reference chain, because they would replace the same limits of the referenced schema. Creation throws for `type`, `const`, `enum`, `minLength`, `maxLength`, `pattern`, `format`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `items`, `minItems`, `maxItems` and `uniqueItems`. Annotations such as `title`, `description`, `default`, `example`, `examples`, `deprecated` and `x-` extensions may stay; the validator does not apply `default`. Creation refuses a legal description too when it holds one of the refused fields beside a `$ref`: put the field in the referenced object.
- **Parameter and path item references** — The same holds for the objects around the schema. Creation throws for `name`, `in`, `required`, `schema`, `content`, `style`, `explode`, `allowReserved` or `allowEmptyValue` beside the `$ref` of a parameter, for a method or `parameters` beside the `$ref` of a path item, for `parameters` beside the `$ref` of an operation, for a path beside a `$ref` in `paths`, and for `paths` beside a `$ref` of the document itself. A `description` may stay, and so may a `summary`, which OpenAPI allows beside a `$ref` and which has no effect on a parameter.
- **Definitions beside a `$ref`** — Creation throws, naming the place, when a parameter relies on a definition that a pointer finds under any name beside a `$ref`: in a map, a schema (such as its own `properties`, `$defs` or `items`), an extension, example data or an external document. Such a name can replace a definition of the referenced object, so it is refused even where the description is legal, as in a file whose root is `{ "$ref": "#/definitions/N", "definitions": … }`; put the field in the referenced object, or write the definition out under a name of its own. The document's own `components` and its maps (`schemas`, `parameters`, `pathItems` and the others) may not hold a `$ref` directly at all, used or not, and those of an external document may not when a parameter uses them, because OpenAPI does not allow `$ref` as a component name. Creation also throws, naming the place, for a `$ref` that the validator follows to anything but an object, such as a number, a list, a string or one of its characters: write the value out instead. That includes one rare legal description: a `$ref` whose pointer passes, through an alias of a schema map such as `$defs`, a name starting with `x-` that holds a `$ref` to an external file; refer to the external file directly instead.
- **Path placeholders** — Every placeholder of a path template needs a path parameter, declared by the operation or its path item. Creation throws for an operation that lacks one, even when another method declares it.
- **Numbers** — A whole number is accepted only when JavaScript holds it exactly: `9007199254740992` is, `9007199254740993` is not. An `int64` beyond the safe integer range is returned as a `bigint`. A fraction is accepted when the parsed number prints back as the value sent, as `0.1` does, although JavaScript holds only a close binary value; one with more digits than that is an invalid parameter. Pass the contract as JSON or YAML text to keep limits beyond that range exact, because a parsed document already holds them rounded. Creation throws if a parameter uses a number that two different literals in the text round to, a decimal literal longer than 400 characters, or a literal that YAML and JavaScript read as different numbers (such as `012` or `1_000` under YAML 1.1) when the text writes that number in no plain form. It also throws for a `minLength`, `maxLength`, `minItems` or `maxItems` not written as a whole number, such as `1.00000000000000001`, which parsing would round to 1.
- **Patterns** — A value of a parameter (or list item) with a `pattern` may hold at most 1,000 characters, and creation throws for a `pattern` that could take too long on a value of that length. The check is conservative, so it refuses some harmless patterns too. It accepts literals, character escapes and classes, `^`, `$`, groups and alternatives, with these limits:
  - A repeated group holds no alternatives, anchors or variable repetition (`*`, `+`, `?`, `{n,m}`). `^(a+)+$` is refused; write `^a+$`.
  - Between two variable repetitions stands a required character that the first one, and anything between them, cannot match, as in `^[a-z]+-[a-z]+$`. `^-?\d+$` is refused; write `^-?\d\d*$` or `^(?:-\d+|\d+)$`. The required character can be a class of up to 100 characters, but not a negated class, `.`, `\D`, `\W`, `\S` or `\p{…}`.
  - No lookahead, lookbehind, backreference, named group, `\b`, lazy repetition (`+?`) or surrogate escape. `^\uD83D\uDE00$` is refused; write `^\u{1F600}$`.
  - A limit on total work. Without a leading `^` the search restarts at every character, so anchor every alternative of a pattern that is refused as taking too long. `\p{…}`, large classes and capture groups count for more: repeat `\p{…}` only in an anchored pattern, and prefer `(?:…)`.
  - A limit on size. A pattern longer than 1,000 UTF-16 code units, or one that combines many alternatives, is refused; list many fixed values with `enum`.
- **URIs** — In a value with `format: uri`, two hexadecimal digits must follow every `%`.
- **Cookie lists** — A cookie list with the defaults (`style: form`, `explode: true`) takes one item per cookie pair: `id=3; id=4` is the items `3` and `4`. An ampersand does not separate items, so `id=3&id=4` is the one item `3&id=4`. OpenAPI 3.1 leaves this format open; this is the form ApiFn reads. With `explode: false` the list is one pair, `id=3,4`.
- **Methods** — `DELETE`, `GET`, `HEAD`, `OPTIONS`, `POST` and `PUT` match in any letter case, as in Fetch. Other methods are case-sensitive, so `patch` does not match `PATCH`.
- **Paths** — A relative or absolute URL string whose path holds a dot segment (`..`, `%2e%2e`) or a backslash is `invalid_request`. A Fetch `Request` has already resolved these in its `url`.
- **Headers** — A header name that is not an HTTP token, or a value with characters HTTP does not allow (such as a line break), makes the whole request `invalid_request`, whether or not the document declares that header.

#### Request bodies

`validateRequest` checks what `validate` checks, then reads and checks the body the operation declares. It resolves to a typed result and never rejects.

```typescript
const validator = await createOpenAPIRequestValidator(doc, { maxBodyBytes: 65_536 }); // default 1 MiB (1,048,576)

const result = await validator.validateRequest(request); // a Fetch Request, or { method, url, headers, body }
if (!result.valid) return Response.json({ issues: result.issues }, { status: result.status });
if (result.body.kind === "json") save(result.body.value);
```

Creation throws `OpenAPIRequestValidatorContractError` for the whole description when one operation declares a request body outside the lists below, also for a caller that uses only `validate`. A host that validates only some routes builds the validator from a description that holds only those operations.

- **Content types** — `application/json` and exact types that end in `+json` are read and checked against their schema. `application/octet-stream`, with no schema or with `{ "type": "string", "format": "binary" }`, is left to the caller. Creation throws for every other declared type: ranges such as `*/*`, types with parameters, text, forms and multipart.
- **Matching** — The request's `Content-Type` must name a declared type exactly, ignoring case. Its parameters have no effect, except that `charset` must be `utf-8`. A missing, malformed or repeated header counts as unsupported unless the body is empty; a Fetch `Headers` object joins repeated headers into one value, which is then read as one. A body with a `Content-Encoding` must be decoded before it is passed in.
- **`result.body`** — For a valid request, one of these kinds:
  - `json`: `value` is the parsed body and `bytes` the bytes received, to forward or to verify a signature. The request's own body has been read, so do not read it again.
  - `unread`: an `application/octet-stream` body, still in the request. Its size was not checked, and it may be empty.
  - `absent`: the body is optional and the request has none.
  - `undeclared`: the operation declares no body. One that the request may still have was neither read nor checked.
- **Size** — `maxBodyBytes` limits the encoded bytes of a JSON body. The bytes a stream delivers are counted, whatever `Content-Length` says, and the stream is cancelled at the chunk that passes the limit. A stream may itself fetch ahead of what it delivers. When `Content-Length` is one whole number over the limit, the stream is cancelled before any read. There is no time limit: a host that needs one ends the stream itself.
- **Failures** — `missing_body`, `malformed_body` and `invalid_body` (400), `body_too_large` (413) and `unsupported_content_type` (415). Each issue has the location `body` and a JSON Pointer as `path` (`""` is the whole body). A pointer stops above a name the schema does not declare, so no part of the body is repeated. At most 100 issues are reported. An invalid parameter is reported first and leaves the body untouched. A body that was already read, is locked or fails while it is read gives `invalid_request` with the location `request`.
- **Schema keywords** — `type` (one or a list, so nullable is `["string", "null"]`), scalar `enum` and `const`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `items`, `minItems`, `maxItems`, `uniqueItems` (scalar items only), `properties`, `required`, `additionalProperties`, and `format` with `uuid`, `email`, `date`, `date-time`, `uri`, `ipv4`, `ipv6`, `int32` or `int64`. Annotations such as `title`, `description`, `default`, `examples`, `$defs` and `x-` extensions have no effect. Creation throws for every other keyword, by name, including `allOf`, `anyOf`, `oneOf`, `not`, `if`, `patternProperties`, `$id`, `$dynamicRef` and `readOnly: true`.
- **Schema form** — A schema states its `type` or implies it with `const` or `enum`, a list states its `items`, `const` and `enum` do not go with an object or list type, and only annotations may stand beside a `$ref`. Schemas may refer to themselves.
- **Values** — The rules for numbers, patterns and URIs above hold in a body too, and a number JavaScript cannot hold exactly is refused even in an undeclared property. An object may not repeat a property name, and a body may nest objects and lists 64 levels deep.

### upconvertFrom3_0

Up-convert an OpenAPI 3.0 document to 3.1.

```typescript
import { upconvertFrom3_0 } from "@apifn/core";

const doc31 = upconvertFrom3_0(doc30);
```

---

## Schema Conversion

ApiFn converts framework-native schemas to JSON Schema for OpenAPI output.

| Function | Description |
|----------|-------------|
| `detectSchemaType(schema)` | Detect whether a value is a Zod, TypeBox, or plain JSON schema (`SchemaType`) |
| `convertSchema(schema)` | Convert any supported schema to JSON Schema, auto-detecting the type |
| `convertZodSchema(schema)` | Convert a Zod schema to JSON Schema |
| `convertTypeBoxSchema(schema)` | Convert a TypeBox schema to JSON Schema |
| `deduplicateSchemas(input)` | Extract shared/duplicated schemas into reusable `components` (`DeduplicateSchemasResult`) |

```typescript
import { convertSchema, detectSchemaType } from "@apifn/core";
import { z } from "zod";

detectSchemaType(z.object({ id: z.string() })); // "zod"
const jsonSchema = convertSchema(z.object({ id: z.string() }));
```

### apiSchema

Attach a schema descriptor to a route so introspection can pick up request/response shapes.

```typescript
import { apiSchema } from "@apifn/core";
```

---

## Diff

### diffOpenAPI

Compare two OpenAPI documents. Returns a `DiffResult` with a list of `DiffEntry` changes, each classified by severity.

```typescript
import { diffOpenAPI, formatDiffAsText, formatDiffAsJson } from "@apifn/core";

const result = diffOpenAPI(beforeDoc, afterDoc);

console.log(formatDiffAsText(result)); // human-readable
const report = formatDiffAsJson(result); // DiffReportJson (machine-readable)
```

- `formatDiffAsText(result)` — colored/plain text summary
- `formatDiffAsJson(result)` — structured `DiffReportJson` for CI artifacts

---

## Request Idempotency

`createRequestIdempotency` lets a host retry a keyed request after a lost response and get the original result back. It needs no database of its own: the host supplies an atomic conditional store and, for handlers with a durable commit receipt, a receipt source.

```typescript
import { createRequestIdempotency } from "@apifn/core";

const idempotency = createRequestIdempotency({
  store,             // { get(storeKey), compareAndSet(storeKey, expectedVersion, next) }
  receipts,          // optional: { find(storeKey) } over receipts committed with the effect
  leaseMs: 30_000,   // how long a holder owns the key: above store latency plus the handler's longest transaction
  retentionMs: 86_400_000,
  maxResponseBytes: 65_536,
  credentialHeaders: ["x-session-token"], // optional: extra headers never stored or replayed
});

const claim = await idempotency.claim({
  scope: { principal: user.id, tenant: org.id, operation: "createOrder", target: storeId },
  key: request.headers.get("idempotency-key")!,
  body: validatedBody,
  recovery: "receipt",
});

switch (claim.outcome) {
  case "acquired": {
    // Write the effect and a receipt with claim.token's storeKey, fingerprint, generation and claimId
    // in one transaction; the receipt store accepts one receipt per storeKey.
    const response = await createOrder(claim.token, validatedBody);
    const settled = await idempotency.settle(claim.token, response);
    // "settled" or "committed": send settled.response, the full response (a committed receipt wins over the
    // handler's own result); "conflict": a receipt for a different body holds the key; "stale": no receipt
    // exists and a newer claim owns the key.
    return settled;
  }
  case "replay":        // claim.response: the stored response; check claim.response.omitted (below)
  case "conflict":      // same key, different body or recovery mode
  case "in_progress":   // another holder owns the key; claim.retryAfterMs
  case "indeterminate": // an expired holder without a receipt contract may have committed
  case "invalid_key":   // the key is empty, too long or not visible ASCII
}
```

- **Scope** — The record and receipt key is a digest of the tenant, principal, operation, target and idempotency key, so a different caller or tenant never sees another scope's result. Pass identifiers, never credentials. Pass the validated, parsed JSON body: the body fingerprint uses `canonicalJson`, which encodes plain JSON data only (sorted keys, undefined properties omitted) and throws a `TypeError` for anything a JSON serializer would convert, such as sparse arrays, undefined array items, `Date`, `Buffer`, class instances and any object with a `toJSON` method, so a `Date` never shares a fingerprint with its ISO string. An omitted body never matches a `null` body. The recovery mode is fixed per operation: to change it, use a new operation name or let the old one's records and receipts drain for a full retention period. A `recovery: "none"` request over a released or expired `"receipt"` record that the store still holds is a `conflict`, with or without a `receipts` source. `canonicalJson` also rejects array subclasses, arrays with extra properties and getter properties, and its errors name the depth and array index only, never a body member name. A `toJSON` getter is rejected without being called. `canonicalJson` also rejects symbol-keyed and non-enumerable object members. Response header names must be HTTP tokens, header values may contain only horizontal tab, visible ASCII, space and bytes 0x80-0xFF (no other control characters and no code points above U+00FF), and `headers` must be a plain object (a `Headers` instance throws a `TypeError`); a `__proto__` header is kept as an ordinary field. Every instance that shares a store must use the same recovery mode per operation and the same `receipts` source.
- **Store contract** — `compareAndSet` writes (or deletes, for `null`) only when the stored `version` equals the expected one, or when no record exists and the expected version is `null`. Every write gets a fresh version, so a stale holder cannot settle, release or overwrite a newer claim. `release` writes a `released` tombstone that frees the key but keeps its generation until retention ends. A claim no handler ran under is freed the same way: when `claim` fails after its write (the `receipts` source rejects the post-write lookup, or the store applies the claim write and then rejects, for example on a lost acknowledgement), it releases exactly the version it wrote by a conditional write that never clears a newer writer's record, then rethrows the original error. A store that evicts a record before then restarts the key's generation at 1, so ownership never rests on the generation: each claim has a unique `claimId`, the handler writes it into its receipt, and `settle` and `release` treat a receipt as the holder's own commit only when its `claimId` matches the token's.
- **Commit recovery** — With `recovery: "receipt"`, the receipt source is the only commit evidence for a commit, and the store never records a receipt. The only store writes are a claim's acquire, the release of a claim no handler ran under, and the holder's own `settle` and `release`, each conditional on the version its claim wrote; `claim` and `recover` never write commit evidence. `claim` and `recover` read the receipt for every record state: a receipt for the same body replays (`source: "receipt"`, the full response), even before the holder's lease expires, and a receipt for a different body is a `conflict`, never a replay. When the source has no receipt, the store record decides: a running lease is `in_progress`, an expired claim is taken over (`not_committed` for `recover`), and a completed record its holder settled replays from the store until its own `expiresAt` (a record settled from the holder's own validated receipt is flagged `receiptSettled`; a fallback settled without one is not). The receipt source's retention is therefore the replay window for a commit whose holder did not settle it: once the host prunes the receipt and the claim has expired, the key is free again. A receipt-source outage fails closed (the lookup error is thrown) except over a completed record settled from the holder's own validated receipt (`receiptSettled: true`), which replays from the store until its own `expiresAt`; a fallback settled without a receipt may be contradicted by a late commit, so it never replays during an outage. A completed record without the flag (including one written by an earlier build) counts as unflagged, and a flag that is not a boolean fails closed. Each `claim` and `recover` decides at its single receipt read: a receipt the source returns was the key's commit when the source answered, and a store record read before that lookup decides only if it has not expired by the time the source answers (an outage after its `expiresAt` throws; after an empty answer the lookup decides nothing, because a commit can land during it with no store write, so `claim` and `recover` read the store and the receipt again and report the key free only from a receipt lookup issued after the record was seen expired; `recover` reports `in_progress` if every lookup outlasts the record read before it). A receipt the source returns that fails validation (malformed, an invalid status, another key) always fails closed, over any record. A request whose `recovery` differs from the live record's is a `conflict`, so it never takes over or downgrades a claim. When a `receipts` source is configured and the record has expired or been evicted, the receipt is checked for every request: a `recovery: "none"` request over a retained receipt is a `conflict` that neither acquires the key nor exposes the receipt's response. With a `receipts` source, every claim rechecks the receipt after its write and before a handler can run: a receipt that landed meanwhile releases that claim (a tombstone that keeps the receipt contract), and the claim replays it (`source: "receipt"`) or reports `conflict`; a `recovery: "none"` claim reports `conflict`. `settle` and `release` read the receipt before validating or writing the holder's own result. Another claim's receipt decides with no store write (`settle` gives `committed` for the same body, `conflict` for another body; `release` the same). The holder's own receipt (its `claimId` and body) gives `settled` with the receipt's response, never the holder's in-memory one, which may differ from what its transaction committed, and `settle` records that response, flagged `receiptSettled`, over the claim's own pending version, so the settled commit keeps replaying from the store after the host prunes the receipt, until the record's own `expiresAt`. When that write loses to a takeover, `settle` writes nothing and decides from the receipt read after the write (`settled` while the receipt is retained, `stale` once it is pruned, and a failing read throws), so the commit replays only while its receipt is retained: once the host prunes it and the takeover's lease expires, the key is free. `release` gives `committed` and writes nothing. Without a receipt, they write the holder's result over its own pending version and read the receipt again: a receipt found then decides the same way, and `settle` replaces the record it just wrote over that exact version and deadline: with the receipt's response (flagged) when it is the holder's own commit, otherwise with a tombstone that keeps the receipt contract, so its fallback never replays over a commit (a replacement that loses to a newer writer reads the receipt again; a rejected replacement reads the store: when it holds the replacement, a receipt read now decides (an empty or unreachable source leaves the receipt already validated); when the fallback is still live there, or the store cannot be read, `settle` fails closed and throws the store error rather than report a result over a fallback that may stay live; otherwise, including a fallback that is released or expired, the receipt is read again as after a lost write: `stale` with none, and a failing read throws). A fallback that could not be replaced never replays during an outage, but a healthy source that no longer has the receipt lets it replay from the store, so hosts must retain each receipt past the actual `expiresAt` of every fallback it contradicts, including a takeover holder's: a fallback's deadline is `retentionMs` after `settle` samples its clock, which happens only once `settle`'s first receipt lookup has returned, so a duration-based retention must be at least `retentionMs` plus the longest time from a commit to that clock sample in any holder's `settle` of the same key (including that lookup's latency); equal retention periods are not enough; otherwise a won write is `settled` or `released` and a lost one is `stale`. When the write over the holder's own commit loses its acknowledgement, the store is read for the exact version it attempted, which counts as written only while that record is live (neither released nor expired). When the holder's write without a receipt in hand, or `release`'s tombstone, is rejected, the receipt is read: a receipt decides (`committed`, `conflict`, or `settled` for the holder's own; a fallback the rejected write may have applied is replaced as above, fenced to its exact version), and with none the store error is thrown. A failing receipt read throws, also after a won write; the holder's settled record then replays from the store. When a claim's post-write recheck finds a receipt and releasing that unused claim does not cleanly win, the receipt is read again: a receipt then decides, and with none the claim decides again from fresh reads. One window remains outside the library's fence: a holder whose lease expired can still commit after that final read. The receipt store's one-receipt-per-key rule still prevents a second effect, and the next `claim` or `recover` replays the receipt, but the caller that settled may already have sent its fallback. Keep `leaseMs` above the handler's longest transaction to make that rare. A claim is handed out only while its lease still runs after the claim write and the `acquired` diagnostic (`onDiagnostic` runs inside the lease window): a claim that outlasted `leaseMs` is released and retried (reported `in_progress` if every attempt is too slow), so set `leaseMs` above the store's write latency plus the handler's longest transaction. A completed record carries only the fields a holder's settle writes; any other field fails closed. `recovery: "receipt"` without a `receipts` source throws, and so do `settle` and `release` of a `"receipt"` token on an instance without one, before any store write. Without receipts, an expired claim is `indeterminate` until its retention ends.
- **`recover(request)`** — Reports a key's state without claiming it: `replay`, `conflict`, `in_progress`, `not_committed`, `indeterminate` or `absent`.
- **Bounded data** — Stored responses keep the status, headers and string body within `maxResponseBytes`; a larger body (then headers) is dropped and listed in `omitted`, and a dropped body takes its representation headers (`content-length`, `content-encoding`, `etag`, digests) with it. Responses need a final status (200-599), no body for `204`, `205` and `304`, and header names that do not repeat in a different case (`Location` and `location`); `settle` throws a `TypeError` otherwise, and stored records and receipts that break these rules fail closed. Credential headers such as `authorization` and `set-cookie`, plus any names passed in `credentialHeaders`, hop-by-hop headers such as `transfer-encoding`, and fields a `connection` header nominates are never stored or replayed. Receipt responses are validated like settled ones, and a malformed receipt fails closed. Only the stored copy is bounded: `settle` and `release` return the full response to the first caller. Without a receipt, `settle` returns a fresh copy of the holder's own full response as validated when `settle` was called (same status, body, header names and values), never the caller's object. `settle` reads the response, and the library reads stored records, receipts and tokens, exactly once through own data properties into a validated copy; a getter or setter on any of their fields (status, body, a header) is rejected with a `TypeError` (a malformed record or receipt fails closed) without being called, and every check, stored copy and returned response derives from that one copy. For the holder's own receipt-backed commit, `settle` returns the receipt's response with the replay header rules applied plus only the holder's own credential headers (`set-cookie` and the `credentialHeaders` names, never a field its `connection` header nominates), so the first delivery equals every replay apart from credentials; for another holder's commit or a `release`, it returns the receipt's response with the replay header rules applied, and a receipt-mode replay reads the full response from the receipt (`source: "receipt"`) whenever the source returns one. A replay from the store whose `omitted` lists `body` has the original status and remaining headers but no body: do not send it as if it were the original response (a client expecting a JSON body would reject it). Send a response the client can act on instead, such as a `409` problem saying the original result is too large to replay, and set `maxResponseBytes` above the largest response clients need replayed. Replays copy only the status, headers, body and `omitted` of a stored response. `normalizeIdempotentResponse(response, { maxBytes, credentialHeaders })` applies the same rules; `maxBytes` must be a positive integer up to 16 MiB. `onDiagnostic` events carry the action, outcome, operation, store key digest and generation only.
- **Defaults** — Store keys and body fingerprints use a portable SHA-256 (`sha256Fingerprint`) that needs no Web Crypto, so they work on Node 18, which has no global `crypto`. Versions use `crypto.randomUUID()`; pass `nonce` on runtimes without it. `fingerprint` replaces the body digest only and must be collision-resistant; store keys always use SHA-256.

---

## Integrations

### watchfn

Fetch endpoint performance metrics and stream request telemetry to a watchfn instance.

```typescript
import {
  fetchEndpointMetrics,
  createWatchFnClient,
  apifnWatchMiddleware,
} from "@apifn/core";

// Fetch p50/p95/p99 + error-rate metrics; degrades gracefully to [] on failure
const metrics = await fetchEndpointMetrics({
  baseUrl: "https://watch.example.com",
  timeRange: "PT1H", // ISO 8601 duration
});

const client = createWatchFnClient({ baseUrl: "https://watch.example.com" });

// Middleware records per-endpoint timing and status to watchfn
const router = createRouter({ routes }); // from @superfunctions/http
router.use(apifnWatchMiddleware({ baseUrl: "https://watch.example.com" }));
```

`apifnWatchMiddleware` is a `@superfunctions/http` `Middleware`, so it also works in `createRouter({ middleware: [...] })` and in a route's `middleware` list. It returns the downstream `Response` unchanged (status, headers and body, which it never reads) and records that response's status. When the router's error handler turns a thrown error into a response, it records that response's status. Telemetry failures never change the response: they are logged with `console.warn` unless `silent: true`. By default (`fireAndForget: true`) it returns the response without waiting for the event POST to finish.

### authfn

Mint short-lived test tokens (TTL ≤ 3600s) and inject bearer auth into collection runs.

```typescript
import { mintTestToken, createAuthfnCollectionMiddleware } from "@apifn/core";

const { token, expiresAt } = await mintTestToken(
  { baseUrl: "https://auth.example.com", adminKey: process.env.AUTHFN_ADMIN_KEY },
  { ttl: 900, scopes: ["read"] },
);

const client = createAuthfnCollectionMiddleware(baseHttpClient, token);
```

### secfn

Fetch (non-consuming) rate-limit information for endpoints.

```typescript
import { fetchRateLimits } from "@apifn/core";

const limits = await fetchRateLimits(rateLimiter, ["GET /users"]); // RateLimitInfo[]
```

### logfn

Structured reporter and CLI logger.

```typescript
import { logfnReporter, createCliLogger } from "@apifn/core";

const logger = createCliLogger({ /* CliLoggerOptions */ });
```

### testfn

Adapter that plugs ApiFn collection runs into testfn. It lives in the `@apifn/core/testfn` subpath so that the root entry never loads testFn; install `@testfn/core` (`>=0.0.2 <0.1.0`) and `@apifn/collections` at the release that matches your `@apifn/core` yourself to use it. Importing the subpath without `@testfn/core` fails with a module-not-found error naming `@testfn/core`; the adapter loads `@apifn/collections` when `discover()` or `run()` is called, and those calls fail with an error naming `@apifn/collections` if it is missing. Installing `@apifn/core` alone installs neither package. `@testfn/core` is ESM-only: the CommonJS build of `@apifn/core/testfn` `require()`s it, so CommonJS use needs a Node.js version with `require(esm)` (20.19+ or 22.12+), and its CommonJS type declarations import `@testfn/core` with `resolution-mode` `import`, which needs TypeScript 5.3+.

```bash
npm install @testfn/core @apifn/collections
```

```typescript
import { ApifnTestAdapter } from "@apifn/core/testfn";
```

The adapter requires `@apifn/collections` 0.0.5 or later. Pass `allowScripts: true` to the adapter constructor only for trusted collections. Pass a `processEnv` object with the specific values needed by collection templates.
Discovered test IDs use the collection-relative request path. Rediscover saved test selections if multiple requests in a suite share a display name.

---

## Redaction

`redactUrl`, `redactText`, `redactHeaders`, `redactBody` and `redactJsonValue` replace credentials with `[REDACTED]`. This includes the user name and password in addresses, including addresses nested in other paths and addresses used as JSON keys. Empty and self-closing XML elements with a credential name have their quoted attribute values masked.

Redaction matches a registered path as written when its lowercase hostname is registered separately, even if the address uses different host capitalization or includes the scheme's default port.

The path can stay visible when the registered hostname has capital letters or non-ASCII characters, or when the registered value contains a port, whitespace, a query, special characters, or another address. Redaction can also miss the path in adjacent addresses, form link targets, addresses without a scheme, addresses with unusual separators, and schemes outside the supported web and FTP schemes.

In rare cases, overlapping registered values with percent-encoded or non-ASCII characters can leave part of a value visible when the address uses different host capitalization or an explicit default port. Redaction lowers the risk of exposing secrets and offers no guarantee. Keep secrets out of logs and saved output.

Redaction can also mask harmless data in these cases.

- An `@` in the path or query of an inner address can cause its host and path to be masked. For example, `https://docs.example.test/go/https://pages.example.test/@scope/name` becomes `https://docs.example.test/go/https://[REDACTED]@scope/name`.
- A doubled slash in a path followed by an `@` can be treated as an inner address.
- When repeated `Location` fields are joined for display, one mark can also cover the start of a later field.
- When masking shortens sign-in data in one JSON string, other inner addresses in the same JSON value can be masked through their end.
- An attribute such as `type="text"` on an empty credential element can also mask the word `text` elsewhere in the report.
- A second pass with the same credential registry can mask the number appended to distinguish identical masked JSON address keys.
- A percent-encoded `@` in the query of an inner IPv6 address can cause its host and query to be masked.
- A percent-encoded `@` in the query of an inner address with a port can cause its host, port and part of its query to be masked.
- An oversized attribute on an empty credential element can cause other strings in the same JSON value to be withheld.
- An address in a JSON key can be masked as a whole when only its numbered form, such as `<address> (2)`, is configured as a credential name.
- An attribute value with `//` on a credential element can cause the whole text to be withheld, in some cases only on a second pass.

## Exports

```typescript
// OpenAPI
export { fromRouter, introspectRouter, generateOpenAPI, parseOpenAPI, validateOpenAPI, createOpenAPIRequestValidator, upconvertFrom3_0 }

// Schema
export { detectSchemaType, convertSchema, convertZodSchema, convertTypeBoxSchema, deduplicateSchemas, apiSchema }

// Diff
export { diffOpenAPI, formatDiffAsText, formatDiffAsJson }

// Request idempotency
export { createRequestIdempotency, canonicalJson, normalizeIdempotentResponse, sha256Fingerprint }

// Integrations
export { fetchEndpointMetrics, createWatchFnClient, apifnWatchMiddleware }
export { mintTestToken, createAuthfnCollectionMiddleware }
export { fetchRateLimits }
export { logfnReporter, createCliLogger }

// Types — HTTP, OpenAPI document objects, introspection descriptors,
// diff, validation, snippets, mock, and integration types
```

The `@apifn/core/testfn` subpath exports `ApifnTestAdapter` and needs the optional `@testfn/core` peer and `@apifn/collections`.

The `@apifn/core/types` subpath exports the shared model types declared by the core package, including HTTP/OpenAPI, schema, diff, validation, snippet, mock, and integration data shapes. Types declared alongside runtime modules, such as `FromRouterOptions`, `SchemaType`, and `DiffReportJson`, are exported from the package root.

## License

MIT
