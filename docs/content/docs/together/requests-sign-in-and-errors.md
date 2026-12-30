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
| Start | `oauth-router` exposes lifecycle routes and forwards the request to `oauth-flow`. The flow uses a provider descriptor and policy from `oauth-providers`. |
| Redirect | `oauth-core` builds the authorization request with state and, where applicable, PKCE. The state store retains the information needed to validate the callback. |
| Callback | The flow checks and consumes the saved state. `oauth-http` exchanges the authorization code for tokens after validation. Match the redirect URI used at start, the URI configured at the provider and the URI used for token exchange. |
| Store and use | `oauth-storage` supplies state stores and token vaults. Use an encrypted vault for durable credentials, and keep provider tokens on the server. |
| Refresh or disconnect | The flow calls the provider transport as needed and updates or removes the local token set. Application hooks own identity mapping and other app-specific behavior. |

Use the route factories with your framework adapter, and put the provider credentials and vault key in runtime configuration. The default JSON callback includes the provider token set. Configure `serializeCallbackResult` to return only application-safe fields, such as a connection ID. The browser route factory also supports redirecting to an application page without putting provider credentials in the URL.

Route auth metadata describes the required authentication. Enforce it in the application before running connection management operations. For example, before calling disconnect, authenticate the caller and verify that they can manage the connection in its owning account or tenant. The shared OAuth package family and its testing utilities are listed in the [package map](/docs/packages).

## Return a stable error

`@superfunctions/errors` can register a code with its HTTP status, default message and retry policy. `@superfunctions/envelope` carries these values as data. A router handler still has to set the HTTP status when sending the body. Here is a minimal route that returns a documented error for a missing article:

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

This sample returns HTTP 404 with `ok: false`, the code `ARTICLE_NOT_FOUND` and `retryable: false`. Clients can branch on the code while the message remains free to change. Use messages and details that are safe for the caller. Keep stack traces, database errors and provider credentials out of the response, and keep request identifiers available for diagnostics. Check each function's own contract for error shape and status.

Continue with [Going to production](/docs/together/going-to-production) for limits, workers and webhook delivery.
