---
title: Requests, sign-in and errors
description: Follow HTTP requests through routing, identity checks and error responses.
---

Superfunctions routers use the web `Request` and `Response` types. A framework adapter handles the boundary with your web server. The function handles its own routes and knows which services it needs to answer them.

## Follow a request

| Boundary | What happens there |
| --- | --- |
| Web server and adapter | Accept the request, preserve its method, headers and body, and forward the path expected by the function's router. |
| Router and middleware | Match the method and path, validate the input and run middleware required by the route. |
| Identity and authorization | Resolve the session or API key, then check that the caller may perform the requested action in the right tenant. |
| Service and database | Run the operation using the configured database adapter or other runtime dependencies. |
| Response | Send the function's status, headers and body to the caller. Preserve headers such as `Set-Cookie` and `Retry-After` when they are present. |

For AuthFn, check what path the router actually receives. If an Express mount strips `/api/auth`, a direct session request reaches the router as `/session`. Set `basePath: "/"` in the AuthFn declaration for that mount. If AuthFn generates OAuth callback URLs from `basePath`, use an adapter mount that preserves the complete path and set `basePath` to the public prefix. Use the framework's [HTTP adapter guide](/docs/packages/http/overview) and [AuthFn's docs](https://authfn.com/docs) for the mount you choose.

The session endpoint can return HTTP 200 with a null session when the caller is signed out. A route that requires sign-in should reject a missing or invalid identity. Once it has an identity, check permissions and resource ownership separately. Cookie-authenticated mutations must use the CSRF protection required by the function.

## Browser sign-in and third-party OAuth

An AuthFn sign-in creates an application session. A third-party OAuth connection gives an application permission to call a provider. The application decides how to bind that connection to a signed-in account or tenant. These steps describe the shared OAuth packages:

| Step | Packages and responsibilities |
| --- | --- |
| Start | The app can use `oauth-providers` to validate requested scopes before starting. `oauth-router` forwards start requests to `oauth-flow`, which uses the provider descriptor configured by the app. |
| Redirect | `oauth-core` builds the authorization request with state and, where applicable, PKCE. The state store retains the information needed to validate the callback. |
| Callback | The flow delegates to `oauth-core`, which consumes and validates the saved state before calling the exchange handler. `oauth-http` exchanges the authorization code for tokens. Match the redirect URI used at start, the URI configured at the provider and the URI used for token exchange. |
| Store and use | `oauth-storage` supplies state stores and token vaults. Use an encrypted vault for durable credentials, and keep provider tokens on the server. |
| Refresh or disconnect | The flow calls the provider transport as needed and updates or removes the local token set. Application hooks own identity mapping and other app-specific behavior. |

```mermaid
sequenceDiagram
  accTitle: Shared OAuth connection lifecycle
  accDescr: Router and flow coordinate authorization, callback validation, token exchange and storage, and later refresh or disconnect operations.
  participant App as App or browser
  participant Router as oauth-router
  participant Flow as oauth-flow
  participant Policy as oauth-providers
  participant Core as oauth-core
  participant Store as oauth-storage
  participant HTTP as oauth-http
  App->>Policy: Validate requested scopes when using a provider policy
  App->>Router: Start connection
  Router->>Flow: Start with provider and redirect URI
  Flow->>Core: Build request from configured provider descriptor
  Core->>Store: Save temporary state
  Core-->>Flow: Authorization URL and state ID
  Flow-->>Router: Authorization URL
  Router-->>App: Redirect or return URL
  App->>Router: Provider callback with code and state
  Router->>Flow: Complete connection
  Flow->>Core: Handle callback with provider, code and state
  Core->>Store: Consume saved state
  Core->>Core: Validate callback against state
  Core->>HTTP: Exchange code through the configured handler
  HTTP-->>Core: Provider token set
  Core-->>Flow: Validated callback token set
  Flow->>Store: Save token set
  Flow-->>Router: Connection result
  Router-->>App: JSON or redirect
  App->>Flow: Refresh from application code
  Flow->>HTTP: Refresh provider tokens
  Flow->>Store: Update token set
  App->>Router: Disconnect
  Router->>Flow: Disconnect connection
  opt Remote revocation requested and supported
    Flow->>HTTP: Revoke provider token
  end
  Flow->>Store: Delete local tokens
```

Use the route factories with your framework adapter, and put the provider credentials and vault key in runtime configuration. The default JSON callback includes the provider token set. Configure `serializeCallbackResult` to return only application-safe fields, such as a connection ID. The browser route factory also supports redirecting to an application page without putting provider credentials in the URL.

Route auth metadata describes the required authentication. Enforce it in the application before running connection management operations. For example, before calling disconnect, authenticate the caller and verify that they can manage the connection in its owning account or tenant. The shared OAuth package family and its testing utilities are listed in the [package map](/docs/packages).

For production, use `EncryptedTokenVault` for durable tokens and set `tokenStorageMode: "encrypted-required"` to reject plaintext writes. Existing plain vaults remain writable by default for compatibility. Reserve `plaintext-unsafe` for tests or a controlled migration. `createDefaultProviderPolicyRegistry()` is an in-memory helper. Supply explicit durable stores when you need to retain consent or audit records.

When migrating a function-local integration, move redirect and callback checks to [OAuth core](/docs/packages/auth/oauth-core), outbound provider calls to [OAuth HTTP](/docs/packages/auth/oauth-http), and state and tokens to [OAuth storage](/docs/packages/auth/oauth-storage). Use [OAuth router](/docs/packages/auth/oauth-router) for lifecycle routes and keep account linking in the [flow](/docs/packages/auth/oauth-flow) hooks or application. Use [OAuth testing](/docs/packages/auth/oauth-testing) fixtures and the [OAuth flow package tests](https://github.com/21nCo/superfunctions/tree/dev/packages/oauth-flow) to exercise the redirect, callback and cleanup paths.

## Return a stable error

`@superfunctions/errors` can register a code with its HTTP status, default message and retry policy. `@superfunctions/envelope` carries these values as data. A router handler still has to set the HTTP status when sending the body. Here is a minimal route that returns a documented error for a missing article:

```mermaid
flowchart TD
  accTitle: Turn a domain error into an HTTP response
  A[Domain error] --> B[Resolve registered code]
  B --> C[Read HTTP status and retry policy]
  C --> D[Build error envelope with safe details]
  D --> E[Return body and HTTP status]
```

```ts
import { err } from "@superfunctions/envelope";
import { createErrorRegistry } from "@superfunctions/errors";
import { createRouter } from "@superfunctions/http";

const errors = createErrorRegistry([
  { code: "ARTICLE_NOT_FOUND", httpStatus: 404, retryable: false },
]);

const router = createRouter({
  routes: [{
    method: "GET",
    path: "/articles/:id",
    async handler() {
      const { code, httpStatus, retryable } = errors.resolve("ARTICLE_NOT_FOUND");
      return Response.json(
        err({ code, message: "Article not found", status: httpStatus, retryable }),
        { status: httpStatus },
      );
    },
  }],
});

const response = await router.handle(new Request("http://localhost/articles/example"));
console.log(response.status, await response.json());
```

This sample returns HTTP 404 with `ok: false`, the code `ARTICLE_NOT_FOUND` and `retryable: false`. Clients can branch on the code while the message remains free to change. Keep the mapping from a public code to its HTTP status consistent across services that share the contract. Use messages and details that are safe for the caller. Keep stack traces, database errors and provider credentials out of the response, and keep request identifiers available for diagnostics. Check each function's own contract for error shape and status.

Continue with [Going to production](/docs/together/going-to-production) for limits, workers and webhook delivery.
