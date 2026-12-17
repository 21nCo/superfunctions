---
title: "@apifn/mock"
description: "A framework-free mock server from any OpenAPI document."
---

Mock server for ApiFn. Spin up a framework-free HTTP server from any OpenAPI document that returns realistic responses, optionally validating incoming requests against the spec.

## Installation

```bash
npm install @apifn/mock
```

## Features

- **Instant mock server** — Serve the operations in an OpenAPI spec with no framework (every `OPTIONS` request gets `204` instead). A path that references a Path Item (`$ref` to `components.pathItems`) registers no methods: its requests fall through to another matching route or a `404`, so dereference those before mocking
- **Three response modes** — Deterministic from schema, from examples, or randomized
- **Request validation** — Optionally validate JSON bodies against their schemas. Query and path parameters are checked only for presence when required and, for `integer` and `number`, for numeric coercion (so `1.5` passes as an integer). Header and cookie parameters are never read, so a required one declared inline is always reported missing and the request gets `400`. A parameter declared through `$ref` is skipped entirely, so it is never checked, and so is every parameter declared on the Path Item rather than the operation: copy required query and path parameters into each operation, declared inline rather than through `$ref`, before relying on validation (not header or cookie ones, which would then always fail with `400`)
- **Latency simulation** — Add a fixed response delay
- **CORS** — Built-in headers; supports a string or array `origin` and `credentials`. Allowed methods and headers are fixed, and other CORS options are ignored. An array is sent as one comma-separated header rather than matched against the request origin, so use a string for a single allowed origin
- **Safety** — Configurable max request body size (default 10 MiB), enforced for POST, PUT and PATCH when `validateRequests: true`

---

## createMockServer

```typescript
import { createMockServer } from "@apifn/mock";
import { parseOpenAPI } from "@apifn/core";
import { readFile } from "node:fs/promises";

const spec = parseOpenAPI(await readFile("./openapi.yml", "utf8"));

const mock = createMockServer({
  spec,
  port: 4010,
  responseMode: "schema", // "schema" | "examples" | "random"
  validateRequests: true,
  delay: 0,
  cors: true,
});

await mock.start();
console.log(`Mock server listening on http://localhost:${mock.port}`);

// later
await mock.stop();
```

### MockServerOptions

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `spec` | `OpenAPIDocument` | — | The OpenAPI document to mock (required) |
| `port` | `number` | `4010` | Port to bind (use `0` for a random free port) |
| `responseMode` | `"schema" \| "examples" \| "random"` | `"schema"` | How response bodies are generated |
| `validateRequests` | `boolean` | `false` | Validate incoming params and JSON bodies. Every non-empty POST, PUT or PATCH body is parsed as JSON whatever its `Content-Type`, so a body that isn't valid JSON (most form and text bodies) gets `400 Invalid JSON body` |
| `delay` | `number` | `0` | Response delay in ms (simulate latency) |
| `maxRequestBodyBytes` | `number` | `10485760` | Body limit (10 MiB); POST, PUT and PATCH with request validation on |
| `cors` | `boolean \| CorsOptions` | — | Enable CORS; only `origin` (a string or an array of strings; a function origin is not supported) and `credentials` are read |

### MockServer

```typescript
interface MockServer {
  start(): Promise<void>;
  stop(): Promise<void>;
  server: http.Server; // underlying Node server
  port: number;        // the actually-bound port
}
```

Unmatched routes return `404 { error: "Not Found", path }`. Every `OPTIONS` request returns `204` before route matching, with the CORS headers when `cors` is enabled, so an `options` operation in the spec is never served.

---

## Response Generation

Use the generators directly when you need a mock payload without a server.

### generateResponse

Sort the operation's response keys as strings and pick the first that starts with `2` (or, with none, the first sorted key), so `200` is chosen over a `201` declared before it and produce a body for the given mode. Status codes must be explicit numbers: a range key such as `2XX` becomes status `2`, and an inline `default`-only response has no usable status, so neither can be served. A response given as a `$ref` is returned with an empty body, with the status parsed from its key as above, or `200` when the key has no leading digits (such as a `default` `$ref`; a `2XX` `$ref` still becomes the unusable status `2`).

```typescript
import { generateResponse } from "@apifn/mock";

const { statusCode, body } = generateResponse(operation, "schema");
```

### generateFromSchema

Deterministic values from a JSON schema — strings become `"string"` (format-aware for `date-time`, `email`, `uri`, `uuid`, …), numbers `0`, booleans `true`, arrays a single generated item, objects recurse over their properties.

```typescript
import { generateFromSchema } from "@apifn/mock";

generateFromSchema({ type: "object", properties: { id: { type: "string", format: "uuid" } } });
// { id: "00000000-0000-0000-0000-000000000000" }
```

### generateRandom

Like `generateFromSchema`, but produces randomized primitive values. It respects `type`, string `enum`, and a small set of formats; it does not currently enforce constraints such as `minimum`, `maximum`, `minLength`, `maxLength`, `pattern`, or array bounds.

```typescript
import { generateRandom } from "@apifn/mock";

const value = generateRandom(schema);
```

---

## Request Validation

Self-contained JSON Schema validation with no external dependencies. It checks `type`, `enum` (objects and arrays compare by identity, so separately parsed equal values don't match), `required`, `properties`, `items`, `minimum`, `maximum`, `minLength` and `maxLength`. It does not resolve `$ref` or check `format`, `pattern`, composition keywords or other constraints, so use a full validator when you need those.

### validateRequestBody

```typescript
import { validateRequestBody } from "@apifn/mock";

const result = validateRequestBody(body, operation);
// { valid: boolean, errors: ValidationError[] }  where ValidationError = { path, message }
```

Reads `operation.requestBody.content["application/json"].schema`; if the body is required but missing, returns an error. A decoded JSON `null` counts as missing: it fails a required body even when the schema allows `null`, and passes an optional body without being checked against the schema.

### validateParameters

```typescript
import { validateParameters } from "@apifn/mock";

const result = validateParameters(queryParams, pathParams, operation);
```

Checks `operation.parameters` for missing required query/path params and basic numeric coercion.

---

## Exports

```typescript
export { createMockServer }
export type { MockServer }
export { generateFromSchema, generateRandom, generateResponse }
export type { ResponseMode }
export { validateRequestBody, validateParameters }
export type { ValidationError, ValidationResult }
```

## License

MIT
