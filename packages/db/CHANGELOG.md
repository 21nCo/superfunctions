# Changelog

## 0.7.0

Keep schema codec registration independent of inherited accessor fields.

Add the `like`, `ilike`, `not_like` and `not_ilike` where-operators for reads,
counts, updates and deletes. Memory and Drizzle on PostgreSQL, SQLite/D1 and
MySQL support them, reported by `capabilities.operations.likePatterns`. `%`
matches any sequence and `_` one character, counted as in a JavaScript string;
there is no escape character, so `\`, `*`, `?` and `[` match literally. `like` is
case-sensitive on every database and `ilike` is not. Accents count, whatever the
column's collation. On MySQL, `_` is one whole character, so an emoji takes one
there and two elsewhere. A value that is not read as a string, such as `NULL`,
matches none of the four, so `not_like` leaves it out. The rules `icontains` has
for declared fields, Drizzle `customType` columns, invalid values and the
namespace column apply here too. Kysely, Prisma, `upsert` and `deleteManyReturning` throw
`OperationNotSupportedError`. On D1, a pattern is limited to 50 bytes.
`contains` and `icontains` are unchanged.

Drizzle now supports where groups in reads, counts, `updateMany` and `deleteMany`
on Cloudflare D1. One statement allows 100 bound values, 100,000 bytes of SQL,
50 bytes in a LIKE pattern and an expression depth of 100. Grouped statements
that exceed these limits, or use SQL expressions in place of bound values,
throw `SchemaValidationError` before preparation. Grouped `update`, `delete`
and `upsert` still throw `OperationNotSupportedError`. `deleteManyReturning` is
not available on D1.

## 0.6.2

On Kysely, `contains`, `starts_with` and `ends_with` find the right rows when the
search text has `%`, `_` or a backslash in it. Each character now stands for
itself on SQLite, PostgreSQL and MySQL, as it does with the Drizzle adapter.
Before, such a search could miss rows or match other rows.

Kysely uses `LIKE … ESCAPE '!'` when the search text contains `%`, `_` or a
backslash and plain `LIKE` for other text.

- On PostgreSQL, plain `LIKE` still searches `bytea` columns when the pattern
  resolves to `bytea`. With default parameter inference, adding `ESCAPE` fails
  with error 42883, including a search for a byte escape such as `\000`.
- On SQLite, plain `LIKE` still calls a replaced two-argument `like` function.
  Searches that need `ESCAPE` use SQLite's built-in three-argument `like` unless
  the connection also replaces that form.

## 0.6.1

The Drizzle adapter accepts nested `and`, `or` and `not` groups on PostgreSQL,
SQLite and MySQL, reported by `operations.whereGroups`. Reads, counts,
`updateMany` and `deleteMany` support groups on all three databases. In SQL,
`not` around a comparison with a value leaves out rows where the compared field
is `NULL`. `upsert` and `deleteManyReturning` still throw
`OperationNotSupportedError` for groups.

A grouped single-row `update` throws `OperationNotSupportedError` before any SQL
runs. A grouped single-row `delete` uses one statement on MySQL and throws the
same error before any SQL runs on PostgreSQL and SQLite. A single-row `update`
or `delete` whose filter is only an empty group that selects every row is
refused before any SQL runs, with `OperationNotSupportedError` or with the plain
"requires a non-empty where clause" error.

On Cloudflare D1, `operations.whereGroups` is `false`, and any filter containing
a group throws `OperationNotSupportedError` before a query is sent. Flat filters
select the same rows as before.

A single-row `update` on Drizzle keeps its own copy of the filter. If the caller
changes the list while the write runs, the row read back on MySQL and the filter
in `NotFoundError` still match the write. `upsert` keeps a copy in the same way for
the row it reads back.

Add `sweepExpired({ prefix, limit })` to the PostgreSQL and SQLite/D1 SQL KV
store. It removes a bounded batch of expired rows for a literal key prefix.
Apply the optional `SQL_ATOMIC_KV_SWEEP_INDEX_DDL` migration for indexed sweeps.

## 0.6.0

Add `postgresTransaction(tx)` under `@superfunctions/db/adapters/drizzle` for
Drizzle on a node-postgres pool. It exposes a callback-scoped Drizzle
transaction and native PostgreSQL queries with numbered parameters and
`rowCount`. Check `capabilities.transactions.postgresTransaction` before use.

Add `commitDeadlineMs` and `signal` to transaction options for that capability.
An unconfirmed COMMIT discards the connection and rejects with
`CommitOutcomeUnknownError`. Opt into the new transaction conformance cases
with `{ postgresTransaction: true }`.

## 0.5.0

Add the case-insensitive `icontains` where-operator for reads, counts, updates
and deletes. Memory, and Drizzle and Kysely on PostgreSQL, SQLite/D1 and MySQL,
support it, reported by `capabilities.operations.caseInsensitiveContains`. It
returns the same rows on each for ASCII text without NUL characters, matches
LIKE wildcards literally, and never matches `NULL` or non-text columns. With an
adapter schema, the field must be declared by its exact name, and never matches
unless it is declared as a string. Drizzle `customType` columns and Kysely
connections whose plugins can change result values throw `TypeError`, because
SQL would search the stored form. Prisma, `upsert` and `deleteManyReturning` throw
`OperationNotSupportedError`, and invalid values throw `SchemaValidationError`
before any query runs. On D1, a value is limited to 48 bytes, less one for each
LIKE wildcard in it. `contains` is unchanged.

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
