---
title: "@apifn/snippets"
description: "Request code snippets for curl, fetch, Axios, Python, Go and more."
---

Code snippet generation for ApiFn. Turn any OpenAPI operation into a request snippet across 11 languages and HTTP clients. Treat a snippet as a starting point: required query parameters and non-auth headers are left out even when the spec has examples, so add them before running it.

## Installation

```bash
npm install @apifn/snippets
```

## Supported Targets

| Target | Language / Client |
|--------|-------------------|
| `curl` | cURL |
| `fetch` | Browser Fetch |
| `axios` | Axios (Node/browser) |
| `node-fetch` | node-fetch |
| `python-requests` | Python `requests` |
| `python-httpx` | Python `httpx` |
| `go-http` | Go `net/http` |
| `ruby-net-http` | Ruby `Net::HTTP` |
| `php-curl` | PHP cURL |
| `csharp-httpclient` | C# `HttpClient` |
| `java-okhttp` | Java OkHttp |

`SUPPORTED_TARGETS` exports this list at runtime.

---

## generateSnippet

Generate a snippet for a single operation.

```typescript
import { generateSnippet } from "@apifn/snippets";

const code = generateSnippet(operation, "/users/{id}", "get", {
  target: "curl",
  baseUrl: "https://api.example.com",
  auth: { type: "bearer", token: "abc123" },
  indent: 2,
});

console.log(code);
```

For authenticated requests, take `auth` from a server or CI secret store. The generated code contains that credential, so don't print it to logs or publish it.

### SnippetOptions

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `target` | `SnippetTarget` | — | Language/client (required) |
| `baseUrl` | `string` | — | Base URL (required) |
| `auth` | `{ type: string; token?; key? }` | — | Inject an auth header. `bearer` sends `token`; `apikey` sends `key` in the `X-API-Key` header; `basic` sends placeholder credentials. A missing value becomes a placeholder (`YOUR_BEARER_TOKEN`, `YOUR_API_KEY`). The runtime also reads `keyName` and `keyIn` for `apikey` (`keyIn: "query"` adds nothing) and `username` and `password` for `basic` (default `user` and `pass`), but the type does not declare them, so an inline object with them fails TypeScript's excess-property check |
| `indent` | `number` | `2` | Indentation width in spaces |

Path parameters are resolved from each parameter's `example`/`schema.example`, falling back to the `{name}` placeholder. Request bodies are synthesized from the `application/json` `example`, `schema.example`, or the schema's properties. An unknown `target` throws.

---

## generateAllSnippets

Generate one snippet per operation across an entire spec.

```typescript
import { generateAllSnippets } from "@apifn/snippets";

const { snippets } = generateAllSnippets(openApiDoc, {
  target: "python-requests",
  baseUrl: "https://api.example.com",
});

for (const s of snippets) {
  console.log(`# ${s.method.toUpperCase()} ${s.path}`);
  console.log(s.code);
}
```

Each `OperationSnippet` is `{ path, method, operationId?, target, code }`.

---

## Exports

```typescript
export { generateSnippet, generateAllSnippets, SUPPORTED_TARGETS }
export type { SnippetContext, OperationSnippet, AllSnippetsResult, SnippetTargetGenerator }
// SnippetTarget and SnippetOptions are not exported here: import them from @apifn/core
```

## License

MIT
