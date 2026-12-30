# Changelog

## 0.4.2

Epoch-aligned windows can store compact counters. With
`epochCounterFormat: 'compact'`, a counter is a plain number at
`<keyPrefix><key>:<window number>` that expires one window duration after its
last hit. It can live in a `persistence` store without `incr`; then only checks
of one limiter are counted exactly, and a cost above 1 is refused. The default
format, `retained`, does not change.

## 0.4.1

The rate limiter checks the type of every store answer it decides on. A wrong
one, such as `updated: "false"` from `compareAndSet`, is now a store failure:
the check rejects, in strict mode with a `RateLimitStoreError`. Before, some
wrong answers allowed every request. Stores that answer as their type says see
no change. A `get` that answers `undefined` for a missing key, or parsed JSON
instead of the stored text, now fails every check: return `null` and the text.
The README lists what a store must return.
