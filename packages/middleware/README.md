# @superfunctions/middleware

`createRateLimiter` defaults to a fixed window that starts on the first hit for
each key. For distributed fixed-window limits, opt into epoch-aligned windows
and give each limiter an atomic store that shares the same backend.

```ts
import { createSqlAtomicKVStore } from '@superfunctions/db/adapters/sql-kv';
import { createRateLimiter } from '@superfunctions/middleware/rate-limit';

const limiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 240,
  fixedWindowAlignment: 'epoch',
  atomicStore: createSqlAtomicKVStore({ dialect: 'postgres', query }),
});

const result = await limiter.check({ key: 'account-123' });
```

The example uses the SQL adapter from `@superfunctions/db` 0.4.0. Pass a query
function for your driver and initialize the store with `SQL_ATOMIC_KV_DDL.postgres`.
Existing stores with `incr` from DB 0.3.4 also support epoch alignment.

Before enabling epoch alignment on Postgres or SQLite, arrange periodic removal
of expired `sf_kv` rows. The SQL adapter treats expired rows as absent and
leaves them on disk. Epoch mode generates a separate row per active key per
window. Native SQL store expiry maintenance is tracked in [SFNS-346](https://linear.app/21n/issue/SFNS-346/sfns-adoption-audit-gaps-hardening-follow-up).

For long-lived deployments, use a store that reclaims expired counters or has
an expiry maintenance job. The DB in-memory adapter evicts entries when their
keys are read, so use it for short-lived tests with epoch alignment. The DB
Redis adapter sets the TTL after incrementing. A failure between those commands
can leave a key without a TTL, so cover those keys in your expiry maintenance.

Epoch-aligned windows start at multiples of the window duration since the Unix
epoch. Durations round to the nearest millisecond, with ties rounded up and a
minimum of 1 ms.
Use synchronized clocks across limiter instances. Each `check` at cost 1
increments the counter for its arrival window once, including attempts over
quota; a higher cost is added only when it fits. The
counter is retained for at least one window or one second after that window
ends, whichever is longer. Checks that finish beyond that retention period
are denied, even if the store had already counted them in the ended window.

Epoch-aligned keys default to `ratelimit-epoch:`. First-hit and other modes
default to `ratelimit:`. If you supply custom prefixes for different modes
sharing a store, choose prefixes where neither starts with the other.

`checkMany` reads each key before committing. If any key has exhausted its quota,
it skips all increments. If a key reaches quota after preflight, earlier
increments in that call remain charged. `reset(key)` clears the current counter
for the default window duration. Pass `reset(key, windowSeconds)` to clear the
counter for an overridden duration.

## Namespaces

Pass `namespace` to count a key apart from the same key elsewhere, for example
per tenant or per API:

```ts
await limiter.check({ key: 'user-1', namespace: 'tenant-a' });
await limiter.check({ key: 'user-1', namespace: 'tenant-b' }); // its own bucket
await limiter.checkMany({ keys: ['user-1', 'user-2'], namespace: 'tenant-a' });

await limiter.reset({ key: 'user-1', namespace: 'tenant-a' });
```

Namespaces work with every algorithm and store, and with `cost`. Without one,
storage keys are what they were before: `keyPrefix` followed by the key.

- A namespace is 1 to 128 printable ASCII characters without spaces. Anything
  else, including an empty string, rejects with `RATE_LIMIT_NAMESPACE_INVALID`
  before the store is read. `undefined` means no namespace, so check that a
  tenant id is present before you pass it.
- A namespaced storage key is `@ns:<length>:<namespace>:` followed by
  `keyPrefix` and the key. In it a capital letter is written as `^` and the
  small letter, and `^` as `^^`; the length counts the result. All of this and
  the epoch ending count toward a store's key length limit, such as 512 bytes in
  Cloudflare KV, so keep the namespace short or hash long keys.
- The store must compare storage keys exactly, apart from case. No key, with or
  without a namespace, can then be written so that it reaches another
  namespace's bucket. Namespaces that differ only in case stay apart even in a
  database column that ignores case; keys that differ only in case share a
  bucket there, as they always have. Do not use a column collation that ignores
  punctuation or other characters.
- If you build a namespace from several values, join them so that different
  values never give the same text.
- A namespace needs a `keyPrefix` that is not empty and does not start with
  `@`; otherwise the call rejects with `RATE_LIMIT_NAMESPACE_PREFIX_CONFLICT`.
  Other limiters that share the store must not use such a prefix either.

`reset` clears exactly one bucket, and clearing an empty bucket does nothing.
With epoch-aligned windows it clears the window that is current when you call it,
for one duration; add `windowSeconds` for an overridden one. A repeat after that
window has ended clears the next one. An `atomicStore` without a `delete`
method rejects with `RATE_LIMIT_RESET_UNSUPPORTED`. With `persistence`, a check
that another limiter instance has already started can still write its count back
after the reset.

## Weighted requests

By default every request takes 1 from the limit. Pass `cost` to `check` when a
request should take more:

```ts
const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 100, maxCost: 25 });

const result = await limiter.check({ key: 'account-123', cost: 10 });
```

The request is allowed when its whole cost still fits in the window. Otherwise
it is denied, and a cost above 1 that does not fit charges nothing. The exception is a fractional
limit: a request at cost 1 is allowed while the count is below it, so 2.5 admits
three such requests. Use integer limits for an exact cap.

- `remaining` is what is left in the window, so it can be above 0 on a denial.
  A request that costs no more than `remaining` still fits. `resetAt` is the end
  of the window, as for any other request.
- A cost above the limit itself (`total` in the result) is denied every time.
  Waiting for `resetAt` does not help.
- With a cost above 1, a limit over `Number.MAX_SAFE_INTEGER` rejects with
  `RATE_LIMIT_LIMIT_INVALID`, because such a count is not exact.
- `cost` must be an integer from 1 to `maxCost`, which is 1000 unless you set
  it. Any other cost rejects with `RATE_LIMIT_COST_INVALID` before the store is
  read. Choose the cost on the server, never from the client's input.
- `maxCost` must be an integer from 1 to 1,000,000. Otherwise
  `createRateLimiter` throws `RATE_LIMIT_MAX_COST_INVALID`.

A cost above 1 works with fixed windows: in memory, with `persistence`, or with
an `atomicStore` that has `incrIfAtMost`, such as `createSqlAtomicKVStore` in the
`@superfunctions/db` release that adds it. Sliding windows, token buckets,
`checkMany` and any other `atomicStore` refuse it with a
`RateLimitCostUnsupportedError`, whose `path` names the reason, also before the
store is read.

Use such an `atomicStore` when several limiter instances share a limit. The store
then tests and charges the cost in one atomic step, so the instances cannot
exceed the limit together, with either window alignment. First-hit windows retry
when another instance changes the count, and reject with
`RATE_LIMIT_ATOMIC_CONTENTION` after 16 attempts without charging. Epoch-aligned
windows do not retry. In them, a denied request at cost 1 still adds to the
count, as it always has, while a higher cost that does not fit adds nothing.

One limiter instance checks a key's requests one at a time, so concurrent
requests through it cannot exceed the limit while it is the only writer of its
counters and the store returns the latest write. With `persistence`, a check is
a read followed by a write, and the store does not join the two. Instances that
share a store can read the same count: each then allows its request, and the
later write replaces the earlier one. The limit can be exceeded that way, with
any cost, and a higher cost can exceed it by more. If the write fails, `check` rejects, and whether the
cost was charged depends on the store.

## Near-limit event

Set `nearLimit` to hear about a key that is close to its limit:

```ts
const limiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 100,
  component: 'public-api',
  nearLimit: { ratio: 0.8 },
  observability: { events: (event) => console.warn(event) },
});

await limiter.check({ key: 'account-123', action: 'export', requestId: 'request-1' });
```

The request that takes the count from below the mark to the mark or past it
sends one `rate_limit.near` event (`RateLimitNearEvent`) through
`observability`. The mark is `ratio` times the limit, rounded up: 80 here. With
`{}`, `ratio` is 0.8. The event is off unless you set `nearLimit`, and `false`
turns it off. (`@datafn/server` turns it on by itself and sends its own event,
`datafn.rate_limit_near`.)

- The event has the limiter's `component`, the `requestId` of the call if you
  pass one, and `metadata` with `action`, `limit`, `count` and `windowMs`. It
  never has the key or the namespace. `action` and `requestId` are sent as you
  pass them, so do not put personal data in them.
- There is one event per key, limit and window, also across instances that share
  an `atomicStore`. With `persistence`, instances that read the same count can
  each send one. After a `reset` the key can send another in the same window.
- Within one limiter, delivery to the receiver starts before a later check of
  that counter can return a refusal. Separate limiters sharing a store can
  deliver events independently.
- A weighted request that jumps over the mark sends one event. One that does not
  fit charges nothing, so it sends none. `checkMany` sends an event for each key
  that reaches its own mark.
- `check` and `checkMany` wait for the receiver after the request is counted. A
  slow receiver delays that one request, and one that fails changes nothing.
- It works with fixed windows of both alignments. With another algorithm,
  `createRateLimiter` throws `RATE_LIMIT_NEAR_LIMIT_REQUIRES_FIXED_WINDOW`. A
  `ratio` that is not above 0 and at most 1 throws `RATE_LIMIT_NEAR_LIMIT_INVALID`.

## Store failures

When the store fails, `check`, `checkMany` and `reset` reject with the store's
own error; a failure never allows a request. Set `strict: true` to get one typed
error instead:

```ts
import { createRateLimiter, RateLimitStoreError } from '@superfunctions/middleware/rate-limit';

const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 100, atomicStore, strict: true });

try {
  await limiter.check({ key: 'account-123' });
} catch (error) {
  if (error instanceof RateLimitStoreError) {
    // error.code is 'RATE_LIMIT_STORE_FAILED'; error.cause is the original error
  }
  throw error;
}
```

### What a store must return

The limiter checks every store answer it decides on. An answer of another type
is a store failure and is never read as "allowed":

| Call | Answer |
| --- | --- |
| `get` | The stored text, or `null` for a key that is not there. Not `undefined`, and not parsed JSON. |
| `compareAndSet` | `{ updated }`, a real `true` or `false`. `true` only when the value was written. |
| `incr` | `{ value }`, the new count as a number. |
| `incrIfAtMost` | `{ applied, value }`: a real `true` or `false`, and the count as a number. |
| `findOne`, when `persistence` is a database adapter | The row, or `null` when there is none. In the row, `value` is text and `expiresAt` is absent, `null`, date text, a `Date` or epoch milliseconds. |

The check rejects as it does for an error the store throws, without a retry: with
a `RateLimitStoreError` in strict mode, and with the plain error otherwise. That
error, or the `cause` in strict mode, has the message
`RATE_LIMIT_STORE_ANSWER_INVALID`, or `RATE_LIMIT_ATOMIC_COUNTER_INVALID` for a
number that cannot be a count. What `set` and `delete` return is ignored; they must throw when they fail.

The limiter cannot notice a store that gives a wrong answer of the right type,
such as `true` for a value it did not write.

### Stored state

In strict mode the same error covers a counter that is not valid, contention
that outlasts the retries, and stored window state that is not valid for the
limiter's algorithm. That state stays until its TTL ends or you `reset` the key,
so do not change `algorithm` over stored counters without changing `keyPrefix`.
Without strict mode, state that is not readable JSON counts as an empty window. Errors
about the call itself, such as `RATE_LIMIT_COST_INVALID`, stay as they are. The
cause can hold details of your database, so do not send it to clients.
