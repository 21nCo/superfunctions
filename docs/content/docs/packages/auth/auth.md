---
package: "@superfunctions/auth"
description: Accept an app's authentication provider through a common request and session contract.
---

Use this package when a library needs to know who is calling without choosing how the app checks credentials. The app supplies a provider that authenticates a standard web request and returns a session for a user, an API key or a service. For sign-in endpoints, account linking and app sessions, use [AuthFn](https://authfn.com/docs).

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/auth
```

## Attach a session to a request

This example uses a fake credential and a provider that only recognizes it. In an app, pass the provider backed by your real authentication system.

```js
import { createAuthMiddleware } from "@superfunctions/auth";

const provider = {
  async authenticate(request) {
    if (request.headers.get("authorization") !== "Bearer test-api-token") {
      return null;
    }

    return {
      id: "test-session",
      type: "api-key",
      subject: { actorId: "test-service", actorType: "api-key" },
    };
  },
};

const authenticate = createAuthMiddleware(provider);
const context = {};
const request = new Request("https://app.example/account", {
  headers: { authorization: "Bearer test-api-token" },
});

const response = await authenticate(request, context, async () => {
  return Response.json(context.auth.subject);
});
console.log((await response.json()).actorId); // test-service
```

## Main API

- `AuthProvider` defines `authenticate(request)` and optional `authorize(session, resourceId)` and `revoke(sessionId)` methods.
- `AuthSession` and `AuthSubject` describe the session and the actor it represents. Use `isAuthSession` or `assertValidAuthSession` to check its shape.
- `createAuthMiddleware` attaches a session to the request context and throws `AuthenticationError` if the provider returns no session. Use it before `createResourceAuthMiddleware` on routes that check resource access.
- `createBearerAuthMiddleware` accepts a caller-supplied token validator. `extractBearerToken` reads the credential from an authorization header without validating it.

Mount the middleware with [HTTP](/docs/packages/http), or see the [package README and source](https://github.com/21nCo/superfunctions/tree/dev/packages/auth).
