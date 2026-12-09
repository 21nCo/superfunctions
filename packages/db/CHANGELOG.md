# Changelog

## Unreleased

Add optional `TransactionAdapter.deleteManyReturning` for Kysely and Drizzle
PostgreSQL. It returns the decoded rows deleted by a single statement and
supports row-level namespace isolation.

## 0.4.2

Add optional `inspectSqliteModel` support for Drizzle SQLite and D1 and Kysely
SQLite. It verifies CRUD table and column mappings and reads SQLite's declared
foreign-key actions, preserving composite column order and marking target
columns that SQLite did not report as unresolved.

## 0.4.0

Add `createSqlAtomicKVStore` and table DDL
for Postgres and SQLite/D1, with atomic conditional writes and counters for
consumers such as shared rate limiters.

Add `runTransactionConformance` under `@superfunctions/db/testing`. On
PostgreSQL, Kysely and Drizzle transactions reject unique conflicts with
`ConstraintViolationError` and expose retryable `SerializationFailureError`
failures. Kysely now honors explicit PostgreSQL transaction isolation.
Use `updateMany` with a revision predicate for the affected-row count.

Preserve error causes in `AdapterError` and the transaction conformance helper
for consumers compiling with ES2020.
