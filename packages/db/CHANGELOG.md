# Changelog

## 0.4.5

Accept nested `and`, `or` and `not` groups wherever a where list is accepted,
reported by `operations.whereGroups`. The memory adapter evaluates them; Drizzle,
Kysely and Prisma throw `OperationNotSupportedError`. Trees deeper than 8 levels
or holding more than 256 clauses throw `WhereGroupLimitError` before any read or
write.

The memory adapter lets two namespaces hold the same record id when rows are
written through `wrapWithRowLevelNamespace`. Without a namespace, an id stays
unique per table. `runRowLevelNamespaceContractTests` covers this for adapters
that report no schema constraints.

## 0.4.4

Add the `json_array_contains_any` where-operator for reads, counts, updates and
deletes. Memory and Drizzle and Kysely on PostgreSQL support it, reported by
`capabilities.operations.jsonArrayMembership`; on PostgreSQL it compiles to
`jsonb_typeof(...) = 'array' AND ... ?| $n::text[]`, which a GIN `jsonb_ops`
index serves. Other adapters and `upsert` throw `OperationNotSupportedError`, and invalid
values throw `SchemaValidationError` before any query runs.

Add optional `TransactionAdapter.deleteManyReturning` for Kysely and Drizzle
PostgreSQL. It returns the decoded rows deleted by a single statement and
supports row-level namespace isolation.

## 0.4.3

Add `findRelatedPage` to Memory and Drizzle on PostgreSQL for indexed,
namespace-scoped keyset reads with direct predicates or related-row existence.
Sparse matches can return a short page with an exclusive continuation marking
the last examined key. Other built-in row adapters reject the operation before
reading.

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
