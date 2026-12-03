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

Epoch-aligned windows start at multiples of the window duration since the Unix
epoch. Use synchronized clocks across limiter instances. Each `check` increments
the counter for its arrival window once, including attempts over quota. The
counter's TTL allows in-flight checks to finish across the next boundary.
Use a distinct `keyPrefix` when first-hit and epoch-aligned limiters share a store.

`checkMany` reads each key before committing. If any key has exhausted its quota,
it skips all increments. If a key reaches quota after preflight, earlier
increments in that call remain charged. `reset(key)` clears the current counter
for the default window duration. Pass `reset(key, windowSeconds)` to clear the
counter for an overridden duration.
