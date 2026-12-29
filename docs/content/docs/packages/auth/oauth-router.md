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

Pass your configured flow service and the app's start and callback resolvers. For sign-in and account linking, the start resolver should validate the request, bind the new intent to the initiating browser's session or short-lived cookie, and supply the configured callback URI and a `browser-auth` subject with the intent ID. Wrap the flow service's `start` method so that after it returns, you save its `stateId` against that intent on the server before returning the result to the router.

In `resolveCallbackInput`, look up the intent using the returned state and reject the request if the browser binding is missing or does not match. This hook runs before the code exchange and any session creation. After verifying the binding, return `{ redirectUri }` using the exact configured callback URI saved for that intent at start. The router still reads `code` and `state` from the callback URL. Use this approach for browser and connection routes so proxy rewrites and extra provider query parameters cannot change the URI used for the exchange.

```js
import { createRouter } from "@superfunctions/http";
import { createOAuthBrowserRoutes } from "@superfunctions/oauth-router";

export function createBrowserOAuthRouter(
  flowService,
  resolveStartInput,
  resolveCallbackInput,
) {
  return createRouter({
    routes: createOAuthBrowserRoutes({
      basePath: "/auth/social",
      flowService,
      resolveStartInput,
      resolveCallbackInput,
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

The modes above are default route metadata. Configure your HTTP stack to enforce authentication and verify that the caller owns the connection before allowing connection actions. Flow state identifies the stored intent. The app must also verify that the callback came from the browser that started it. Override the metadata per route through `routeMeta` when integrating with your app.

See the [package README and source](https://github.com/21nCo/superfunctions/tree/dev/packages/oauth-router).
