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
Use synchronized clocks across limiter instances. Each `check` increments
the counter for its arrival window once, including attempts over quota. The
counter is retained for at least one window or one second after that window
ends, whichever is longer. Checks that finish beyond that retention period
are denied.

Epoch-aligned keys default to `ratelimit-epoch:`. First-hit and other modes
default to `ratelimit:`. If you supply custom prefixes for different modes
sharing a store, choose prefixes where neither starts with the other.

`checkMany` reads each key before committing. If any key has exhausted its quota,
it skips all increments. If a key reaches quota after preflight, earlier
increments in that call remain charged. `reset(key)` clears the current counter
for the default window duration. Pass `reset(key, windowSeconds)` to clear the
counter for an overridden duration.
