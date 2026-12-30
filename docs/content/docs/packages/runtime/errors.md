---
package: "@superfunctions/errors"
description: Define shared application failure codes with HTTP status and retryability.
---

Put recurring failure codes in an error registry when handlers and workers need to agree on what a failure means. A typed error carries the code, HTTP status, and retryability through to the layer that decides how to respond.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/errors
```

## Create a typed failure

```ts
import { createErrorRegistry, createTypedError } from "@superfunctions/errors";

const registry = createErrorRegistry([
  { code: "ITEM_MISSING", httpStatus: 404, retryable: false, defaultMessage: "Item not found" },
]);

const error = createTypedError({ code: "ITEM_MISSING", registry });
console.log(error.code, error.status, error.retryable);
```

## Main exports

| Export | Use |
| --- | --- |
| `createErrorRegistry`, `ErrorRegistry` | Register definitions and resolve codes. Use `has` to check for a code or `resolveOrDefault` when the caller defines a fallback. |
| `ErrorDefinition` | Define `code`, `httpStatus`, `retryable`, and an optional default message. |
| `createTypedError` | Build an error using a registered definition. A caller-supplied message takes precedence over the default. |
| `SuperfunctionError` | Catch typed failures and read `code`, `status`, `retryable`, and optional `details`. |

Resolving an unknown code with `resolve` throws, including when called through `createTypedError`. Keep the registry at the service boundary and use stable codes for clients. Convert errors into [Envelopes](/docs/packages/runtime/envelope) in an [HTTP](/docs/packages/http) handler, or use retryability to inform a [queue worker](/docs/packages/runtime/queue). See the [package source](https://github.com/21nCo/superfunctions/tree/dev/packages/errors) for the registry contract.
