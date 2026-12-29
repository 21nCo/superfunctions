---
package: "@superfunctions/oauth-router"
description: Mount OAuth start, callback and disconnect routes using an existing flow service.
---

Use this package when the app already has an [OAuth flow](/docs/packages/auth/oauth-flow) service and needs reusable HTTP routes. Pick browser routes for an app-managed sign-in or account-linking intent, or connection routes for a user connecting an external service. Use [AuthFn](https://authfn.com/docs) if you need a sign-in and session system.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/oauth-router @superfunctions/http
```

## Mount browser routes

Pass your configured flow service and the app's start resolver. The resolver should validate the request, create a browser intent and supply the configured callback URI.

```js
import { createRouter } from "@superfunctions/http";
import { createOAuthBrowserRoutes } from "@superfunctions/oauth-router";

export function createBrowserOAuthRouter(flowService, resolveStartInput) {
  return createRouter({
    routes: createOAuthBrowserRoutes({
      basePath: "/auth/social",
      flowService,
      resolveStartInput,
      callbackMode: "redirect",
      getRedirectLocation: () => "https://app.example/account",
    }),
  });
}
```

Mount the returned router with one of the [HTTP adapters](/docs/packages/http). Use a fixed or validated redirect destination. For connection routes or a browser callback configured to return JSON, supply `serializeCallbackResult` to return a public response without including the flow result's tokens.

## Main API

| Factory | Start | Callback | Disconnect |
| --- | --- | --- | --- |
| `createOAuthBrowserRoutes` | `POST <basePath>/start`, `none` | `GET <basePath>/callback/:provider`, `none` | `POST <basePath>/disconnect/:provider`, `hybrid` |
| `createOAuthConnectionRoutes` | `POST <basePath>/start`, `hybrid` | `GET <basePath>/callback/:provider`, `none` | `POST <basePath>/disconnect/:provider`, `hybrid` |

The modes above are default route metadata. Configure your HTTP stack to enforce authentication and verify that the caller owns the connection before allowing connection actions. Callbacks can arrive without an application session, so rely on the flow's validated state to bind them to the original intent. Override the metadata per route through `routeMeta` when integrating with your app.

See the [package README and source](https://github.com/21nCo/superfunctions/tree/dev/packages/oauth-router).
