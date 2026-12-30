---
package: "@superfunctions/admin"
description: Define and expose administration operations with explicit module enablement.
---

Use this package when a function needs an operator API or an application needs a typed client for that API. A function describes resources and operations in a capability manifest and binds their implementations to its own service. The same manifest supports discovery, HTTP descriptions, and MCP projection.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/admin
```

## Start with an empty registry

An empty registry is useful while wiring an administration deployment. It exposes no function capabilities until you supply adapters and explicitly enable their module IDs.

```js
import { createAdminRegistry } from "@superfunctions/admin";

const registry = createAdminRegistry({
  adapters: [],
  enabledModules: [],
});

console.log(registry.manifests.length); // 0
```

## Main exports

- `defineAdminCapability` defines the manifest and `createAdminCapabilityAdapter` binds operation IDs to handlers.
- `createAdminRegistry` validates the enabled set and `createAdminDispatcher` invokes operations subject to scope, permission, and mutation policies.
- `createAdminClient` calls an administration deployment with a configured transport and scope.
- `createAdminOpenApiDocument` projects the registry into an OpenAPI description.

The scope identifies the installation or a narrower tenant boundary. Authenticate operators through the deployment's transport and provide durable audit and idempotency stores for production mutations. The [Admin README](https://github.com/21nCo/superfunctions/tree/dev/packages/admin#readme) describes the deployment contracts. See the [HTTP package](/docs/packages/http) for shared request and routing primitives.
