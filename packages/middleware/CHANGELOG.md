# Changelog

## 0.4.1

The rate limiter checks the type of every store answer it decides on. A wrong
one, such as `updated: "false"` from `compareAndSet`, is now a store failure:
the check rejects, in strict mode with a `RateLimitStoreError`. Before, some
wrong answers allowed every request. Stores that answer as their type says see
no change. A `get` that answers `undefined` for a missing key, or parsed JSON
instead of the stored text, now fails every check: return `null` and the text.
The README lists what a store must return.
