---
package: "@superfunctions/envelope"
description: Return a consistent JSON shape for API successes and failures.
---

Use envelopes at an API boundary where clients need a stable response shape. A success contains `data`, an error contains a machine-readable code and failure metadata, and both carry a timestamp.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/envelope
```

## Return a success response

```ts
import { ok } from "@superfunctions/envelope";

const response = Response.json(ok({ id: "item-123" }));
console.log(await response.json());
```

## Main exports

| Export | Use |
| --- | --- |
| `ok(data)` | Build `{ ok: true, data, meta }`. |
| `err(input)` | Build `{ ok: false, error, meta }` with a code, message, numeric status, and boolean retryability. |
| `Envelope<T>`, `SuccessEnvelope<T>`, `ErrorEnvelope` | Type both branches and narrow by the `ok` flag. |
| `normalizeLegacyEnvelope` | Read older `data`, `result`, and error payloads as canonical envelopes. Supply defaults for legacy errors that lack status or retryability. |
| `toLegacyDataEnvelope`, `toLegacyResultEnvelope` | Keep older clients working while callers move to the canonical shape. |

When returning an HTTP error response, use the error's `status` if it is an integer from 400 through 599. Otherwise, use HTTP 500. The envelope is a data object. When constructing an error directly, pass a finite numeric `status` and a boolean `retryable`. Missing or invalid fields yield an `INVALID_ENVELOPE_ERROR_SHAPE` envelope. Include only details safe for the client.

Use [Errors](/docs/packages/runtime/errors) when several routes share status and retry rules. See the [package source](https://github.com/21nCo/superfunctions/tree/dev/packages/envelope) for all response types.
