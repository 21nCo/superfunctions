---
package: "@superfunctions/middleware"
description: Apply reusable rate limits in routes, workers, and libraries.
---

Create a rate limiter when repeated callers share a resource, such as a public API or a queue producer. Keep the policy at the request boundary so handlers can focus on the work, and let the host application choose how to store counters.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/middleware @superfunctions/db@^0.3.4
```

Install the database peer even when you use the default in-memory counter store. The version range above also works with [Queue](/docs/packages/runtime/queue).

## Check an account's limit

```ts
import { createRateLimiter } from "@superfunctions/middleware";

const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 100 });
const result = await limiter.check({ key: "account-123" });

console.log(result.allowed, result.remaining, result.resetAt);
```

## Main exports

| Export | Use |
| --- | --- |
| `createRateLimiter` | Configure the algorithm, window, quota, and counter store. |
| `RateLimiter` | Accept a configured limiter in a reusable handler. Call `check`, `checkMany`, or `reset`. |
| `RateLimitConfig`, `RateLimitResult` | Type the configuration and the result, including the ISO reset time. |
| `RateLimitNearEvent` | Type the event that `nearLimit` sends. |
| `RateLimitStoreError` | Handle a store failure when the limiter uses `strict: true`. |
| `RateLimitCostUnsupportedError` | Handle a weighted check on a path that supports only unit charges. |

## Hear about a caller close to the limit

```ts
const limiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 100,
  nearLimit: { ratio: 0.8 },
  observability: { events: (event) => console.warn(event) },
});

await limiter.check({ key: "account-123", action: "export" });
```

With `nearLimit`, the request that takes a key's count to 80% of its limit sends one `rate_limit.near` event through `observability`. Within one limiter, delivery to the receiver starts before a later check of that counter can return a refusal. The triggering request can finish while the receiver is still working, and separate limiters sharing a store can deliver events independently. The event holds the component, the `action` and `requestId` you pass, the limit, the count, and the window. It never holds the key. The option works with fixed windows only and is off unless you set it.

## Choose a counter strategy

| Algorithm | Use |
| --- | --- |
| Fixed window | Apply a quota over a fixed duration. By default each key's window starts at its first hit. Epoch alignment uses common time boundaries and requires an atomic counter store, unless you use compact counters. |
| Sliding window | Reduce the effect of a burst straddling a fixed boundary. |
| Token bucket | Allow short bursts while limiting the sustained rate. |

The default memory store is scoped to one limiter instance. For a quota shared by several processes, use a supported atomic store. A persistence adapter that does separate reads and writes can undercount concurrent checks across processes. Pass `namespace` to keep identical keys in different tenants' buckets. For a charge above one unit, use `check` with a fixed window. A shared atomic store must support `incrIfAtMost` for that check. With the default first-hit alignment, an atomic store also needs `compareAndSet` for the limiter to initialize.

With epoch alignment, `epochCounterFormat: 'compact'` stores each counter as a plain number that expires one window duration after its last hit. Give each key one duration, because the stored key does not include it. Compact counters can also use a `persistence` adapter instead of an atomic store. Then only the checks of one limiter instance are counted exactly, limiters that share the store can miss each other's hits, and a charge above one unit is refused.

The [package README](https://github.com/21nCo/superfunctions/tree/dev/packages/middleware#readme) describes store setup, epoch alignment, and weighted checks. See [HTTP](/docs/packages/http) for request handlers and [Metrics](/docs/packages/runtime/metrics) for tracking throttles.
