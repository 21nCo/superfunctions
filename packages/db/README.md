# @superfunctions/db

Shared database adapter system for Superfunctions libraries. Provides a unified interface for interacting with databases across multiple ORMs (Drizzle, Prisma, Kysely).

## Installation

```bash
npm install @superfunctions/db

# Install the integration you use. drizzle-orm is a required peer;
# @prisma/client and kysely are optional peers.
npm install drizzle-orm
npm install @prisma/client
npm install kysely

# The PostgreSQL Drizzle examples also import the pg driver directly.
npm install pg
```

## Quick Start

Memory adapter (tests and local):

```typescript
import { memoryAdapter } from '@superfunctions/db/adapters';

const adapter = memoryAdapter();

const user = await adapter.create({
  model: 'users',
  data: { email: 'user@example.com', name: 'John Doe' },
});
```

Drizzle adapter (Postgres, MySQL, SQLite):

```typescript
import { drizzle } from 'drizzle-orm/node-postgres';
import { drizzleAdapter } from '@superfunctions/db/adapters';
import { Pool } from 'pg';
import { users } from './schema';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool, { schema: { users } });
const adapter = drizzleAdapter({
  db,
  dialect: 'postgres', // 'postgres' | 'mysql' | 'sqlite'
  upsertKeys: { users: 'email' },
});
```

Runnable demos: [`examples/`](./examples/).

## Core Concepts

### Adapter Interface

All adapters implement a unified interface:

```typescript
interface Adapter {
  // CRUD operations
  create(params: CreateParams): Promise<T>;
  findOne(params: FindOneParams): Promise<T | null>;
  findMany(params: FindManyParams): Promise<T[]>;
  update(params: UpdateParams): Promise<T>;
  delete(params: DeleteParams): Promise<void>;
  
  // Batch operations
  createMany(params: CreateManyParams): Promise<T[]>;
  updateMany(params: UpdateManyParams): Promise<number>;
  deleteMany(params: DeleteManyParams): Promise<number>;
  
  // Advanced
  upsert(params: UpsertParams): Promise<T>;
  count(params: CountParams): Promise<number>;
  transaction<R>(callback: (trx: TransactionAdapter) => Promise<R>, options?: {
    isolationLevel: TransactionIsolation;
    commitDeadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<R>;
  
  // Lifecycle
  initialize(): Promise<void>;
  isHealthy(): Promise<HealthStatus>;
  close(): Promise<void>;
  
  // Schema management
  getSchemaVersion(namespace: string): Promise<number>;
  setSchemaVersion(namespace: string, version: number): Promise<void>;
}
```

Per-call isolation is opt-in: consult `capabilities.transactions.configurableIsolation`
and the advertised isolation levels before requiring it. PostgreSQL Drizzle and
Kysely honor explicit isolation. Unsupported adapters reject requested isolation.
Omitting options retains ordinary transaction behavior.

Use `trx.updateMany` with an ID and expected revision to get an affected-row
count. PostgreSQL transactions reject unique violations with
`ConstraintViolationError`, which exposes the database constraint name. On
`SerializationFailureError`, a caller can retry the entire transaction. For
diagnostics, follow the standard `Error.cause` chain to the driver error. The
chain includes any ORM query wrapper.

Inside a PostgreSQL transaction, Kysely and Drizzle expose the optional
`trx.deleteManyReturning<T>(params)` operation. Check for the method before
writing if your application needs the deleted rows. It uses the same predicate
and namespace rules as `deleteMany`, including an empty `where` to delete all
rows in scope. It returns the decoded images from one `DELETE … RETURNING`
statement, in unspecified order, or `[]` when nothing matched. The deletion
becomes durable only when the transaction commits.

Returning deletes use one plain PostgreSQL table with ordinary identifiers.
With Kysely, the configured table must be `table` or `schema.table`. Kysely
verifies the table, predicates and unchanged `RETURNING *` projection before
running SQL. Stock `CamelCasePlugin` and `WithSchemaPlugin` instances are
supported, as are result-only plugins whose `transformQuery` is
`ParseJSONResultsPlugin.prototype.transformQuery`. Other query plugins,
casts, aliases and extra relations are refused. Both adapters refuse empty or
sparse `in` and `not_in` lists. A namespace column cannot be a PostgreSQL
system column such as `ctid` or `xmin`. On a namespace-wrapped delete, the
returned rows omit namespace fields. Kysely removes these fields before result
plugins read the rows, and Drizzle does not select them.

```typescript
const deleted = await adapter.transaction(async (trx) => {
  if (!trx.deleteManyReturning) throw new Error('Deleted rows are unavailable');
  return trx.deleteManyReturning<{ id: string }>({
    model: 'users',
    where: [{ field: 'id', operator: 'in', value: ['former-user'] }],
  });
}, { isolationLevel: 'read_committed' });
```

Release gates are package-local: `pnpm run typecheck`, `pnpm run build`,
`pnpm run lint`, and `pnpm test`. Tests require the declared native SQLite development
dependency. Consumers of `@superfunctions/db/testing` must also install Vitest.

### Capabilities System

Adapters declare their capabilities, and libraries adapt accordingly:

```typescript
const adapter = memoryAdapter();

if (adapter.capabilities.operations.batch) {
  // Use batch operations
  await adapter.createMany({ model: 'users', data: users });
} else {
  // Fallback to sequential
  for (const user of users) {
    await adapter.create({ model: 'users', data: user });
  }
}
```

### Exact text filters

Use `operator: 'eq_exact'` with a well-formed string to compare stored text byte for
byte, including case, accents, Unicode normalization forms, and trailing spaces.
Check `adapter.capabilities.operations.exactStringEquality === true` before using
this operator. It works with `findOne`, `findMany`, `count`, `update`, `updateMany`,
`delete`, and `deleteMany`, including inside supported transactions.

```typescript
await adapter.updateMany({
  model: 'records',
  where: [{ field: 'id', operator: 'eq_exact', value: 'Café' }],
  data: { status: 'archived' },
});
```

| Adapter | Exact text support |
| --- | --- |
| Memory | String fields |
| Drizzle and Kysely on PostgreSQL | `text` and `varchar` columns |
| Drizzle and Kysely on SQLite | Values stored with SQLite's TEXT storage class |
| Drizzle and Kysely on MySQL | Unsupported |
| Prisma | Unsupported |

Built-in adapters reject exact filters when the capability is unavailable.
`upsert` rejects the operator because conflicts follow the unique index's
equality rules. Ordinary `eq` keeps its existing comparison semantics. When
the row-level namespace wrapper receives an exact text filter, it also compares
the supplied namespace exactly.

The binary comparison can scan the table even when the field has a normal text
index. To narrow an indexed lookup on a text column, callers can add an ordinary
`eq` clause for the same text alongside `eq_exact`. The exact clause still
determines whether a collating alias matches.

### Text searches with `contains`, `starts_with` and `ends_with`

On Drizzle and Kysely these operators run as a SQL `LIKE`, and `%`, `_` and a
backslash in the search text stand for themselves. Kysely adds `ESCAPE '!'` only
when the text contains one of these three characters.
Drizzle always adds `ESCAPE '!'`. The notes below describe Kysely.

- On a PostgreSQL `bytea` column, `ESCAPE` fails with error 42883 under default
  parameter inference. Plain `LIKE` works when the pattern resolves to `bytea`,
  as it does with node-postgres. PGlite needs a type-17 serializer that returns the
  string.
- On SQLite, plain `LIKE` calls a replaced two-argument `like` function. A
  search with `ESCAPE` uses SQLite's built-in three-argument `like` unless
  the connection also replaces that form.
- `ESCAPE` prevents SQLite from using the trigram index of a full-text table
  for `LIKE`. Plain `LIKE` can use it.
- SQLite's built-in `LIKE` limits the pattern to 50,000 bytes by default, and a
  longer pattern makes the query fail. When Kysely adds `ESCAPE`, each
  `%`, `_`, `!` and `\` in the search text takes one more byte.

SQLite's built-in `LIKE` compares the pattern and stored text only up to a NUL
character. A replacement `like` function handles NUL characters according to its
own implementation.
The built-in length limit counts the whole pattern, including bytes after a NUL.

### Case-insensitive substring filters

Use `operator: 'icontains'` with a string value to select rows whose text field
contains the value in any letter case. It works with `findOne`, `findMany`,
`count`, `update`, `updateMany`, `delete`, and `deleteMany`. The older `contains`
follows each database's own `LIKE` rules, so its case sensitivity varies.

```typescript
const books = await adapter.findMany({
  model: 'books',
  where: [{ field: 'title', operator: 'icontains', value: 'atomic' }],
});
```

- `%`, `_`, `!` and `\` in the value match literally. An empty string matches
  every row whose field holds text.
- `NULL` and fields that hold no text, such as numbers and dates, never match.
  A field the adapter schema declares as anything but `string` never matches,
  even when it is stored as text, such as JSON text. Without that schema, Drizzle goes by the
  column's own type, so `text({ mode: 'json' })` never matches, and Kysely goes by
  how the database stores the value.
- A Drizzle `customType` column, and any field on a Kysely connection whose plugins
  can change result values (such as `ParseJSONResultsPlugin` or your own plugin),
  can store a value in another form than the one you read. SQL would search the
  stored form, so `icontains` throws a `TypeError` there before any query runs, even
  when an adapter schema declares the field as a string. A field the schema declares
  as anything else still never matches.
- When the adapter schema declares the model, name the field exactly as declared.
  Any other name, including a qualified one such as `books.title`, is rejected
  with a `TypeError`.
- Results agree between databases for ASCII letters. Other letters fold as the
  database's `lower()` does; SQLite's built-in `lower()` folds ASCII only.
  Accents count: `cafe` does not match `Café`.
- Cloudflare D1 limits a LIKE pattern to 50 bytes, which leaves 48 for the value;
  each `%`, `_`, `!` and `\` in it takes one more. Drizzle rejects a longer value
  with `SchemaValidationError`; with Kysely, D1 itself fails the query.
- SQLite itself limits a LIKE pattern to 50,000 bytes by default. A longer value
  makes the query fail before it reads or changes a row.
- SQLite's `LIKE` reads stored text only up to a NUL character, so a match after
  one is not found.
- `icontains` often matches several rows. On the SQL adapters, `update` and `delete`
  with a flat list change every matching row, as they do for every operator; memory
  changes only the first. To change one row, filter on a field that identifies it,
  such as its ID.
- On MySQL, `update` with a flat list reads the row back with the same filter, as it
  does for every operator. If it changes the searched field so that the filter no
  longer matches, the write succeeds but the call can throw `NotFoundError` or return
  another matching row. Filter on a field the update does not change.
- A value that is not a string, or that has a NUL character or an unpaired
  surrogate, is rejected with `SchemaValidationError` before any query runs.
- `upsert` and the transaction-only `deleteManyReturning` reject the operator
  with `OperationNotSupportedError`. The managed namespace column of
  `wrapWithRowLevelNamespace` is rejected with a `TypeError`.

Check `adapter.capabilities.operations.caseInsensitiveContains === true` before
using this operator. Memory, Drizzle and Kysely support it on every dialect.
Prisma throws `OperationNotSupportedError`.

SQL adapters compile it to `lower(<column>) LIKE lower(?) ESCAPE '!'` with a
column type check and, on PostgreSQL and MySQL, fixed collations. An ordinary index on the column does not serve it.

### LIKE pattern filters

Use `like`, `ilike`, `not_like` or `not_ilike` to match the whole text of a field
against a pattern. They work with the same methods as `icontains`.

```typescript
const drafts = await adapter.findMany({
  model: 'books',
  where: [{ field: 'title', operator: 'ilike', value: 'draft _: %' }],
});
```

- `%` matches any sequence, also an empty one, and `_` exactly one character,
  counted as JavaScript counts a string's `length`: an emoji such as `😀` takes two.
  There is no escape character: `\`, `*`, `?`, `[` and `!` match literally, and a
  pattern cannot match a literal `%` or `_` alone. Use `icontains` for that.
- `like` is case-sensitive on every database, and `ilike` ignores case. Results
  agree between databases for ASCII letters. Other letters fold as the database
  folds them, and SQLite folds ASCII only. Accents always count, whatever the
  column's collation: `e` does not match `é`.
- On MySQL, `_` matches a whole character, so an emoji such as `😀` takes one `_`
  there, not two.
- On PostgreSQL, every column that Drizzle returns as a string can be searched, such
  as `uuid`, `numeric` or a `date` in string mode, in the form a read returns. The
  adapter cannot see a parser that your application sets on the database driver: if
  one turns `numeric` into a number, `not_like` and `not_ilike` can still match it.
- On SQLite, the whole text counts, also after a NUL character. Patterns with `_`
  are slow on SQLite databases stored as UTF-16.
- `NULL` and values that are not read as a string match none of the four operators, so
  `not_like` leaves them out. Add `{ operator: 'eq', value: null }` with
  `connector: 'OR'` to include `NULL`.
- What `icontains` says above about declared fields, `customType` columns, invalid
  values, `upsert`, `deleteManyReturning` and the namespace column applies here too.
- Cloudflare D1 limits the pattern it runs to 50 bytes, and Drizzle rejects a longer
  one with `SchemaValidationError`. Each `*`, `?` and `[` takes two more bytes in
  `like` and `not_like`. In a pattern with `_`, each emoji takes one more.

Check `adapter.capabilities.operations.likePatterns === true` before using these
operators. Memory and Drizzle support them on every dialect. Kysely and Prisma
throw `OperationNotSupportedError`.

### JSON array membership filters

Use `operator: 'json_array_contains_any'` with a `string[]` value to select rows
whose field holds a JSON array with at least one element that is a string equal
to one of the values. Matching is exact and case-sensitive; a one-element value
tests a single tag. It works with `findOne`, `findMany`, `count`, `update`,
`updateMany`, `delete`, and `deleteMany`, and combines with other clauses
through `connector` like every other operator.

```typescript
const links = await adapter.findMany({
  model: 'record_links',
  where: [
    { field: 'namespace_id', operator: 'eq', value: namespaceId },
    { field: 'tags', operator: 'json_array_contains_any', value: ['tag-a', 'tag-b'] },
  ],
});
```

- An object whose key equals a value, a top-level string, a nested array, a
  number, `null`, a missing field and a stored JSON string (not parsed) never match.
- An empty value array matches no rows.
- A value that is not an array, or that has a hole, a non-string element, or a
  string with a NUL character or an unpaired surrogate (neither can be stored
  in `jsonb`), is rejected with `SchemaValidationError` before any query runs.
- `upsert` rejects the operator with `OperationNotSupportedError`, because SQL
  conflict updates would not apply it, and so does the transaction-only
  `deleteManyReturning`. Fields stored as JSON text
  (`jsonStorageType: 'json-text'`) are rejected too.

Check `adapter.capabilities.operations.jsonArrayMembership === true` before
using this operator. Adapters without it throw `OperationNotSupportedError`.

| Adapter | JSON array membership |
| --- | --- |
| Memory | Array values |
| Drizzle and Kysely on PostgreSQL | `jsonb` columns |
| Drizzle and Kysely on MySQL or SQLite | Unsupported |
| Prisma | Unsupported |

On PostgreSQL the clause compiles to
`jsonb_typeof(<column>) = 'array' AND <column> ?| $n::text[]`, with the values
bound as one parameter (PostgreSQL array text cast to `text[]`). The column must be `jsonb`; `json` and `text`
columns are not supported. Create a GIN index with the default `jsonb_ops`
operator class so the planner can use it for `?|`:

```sql
CREATE INDEX record_links_tags_gin ON record_links USING gin (tags);
```

A `jsonb_path_ops` index (`USING gin (tags jsonb_path_ops)`) does not support
`?|` and cannot serve this filter.

### Where groups

A where list also accepts nested groups, for conditions that a flat list of
connectors cannot express:

```typescript
// status = 'open' AND (priority > 3 OR ownerId = 'u1')
const tasks = await adapter.findMany({
  model: 'tasks',
  where: [
    { field: 'status', operator: 'eq', value: 'open' },
    {
      group: 'or',
      clauses: [
        { field: 'priority', operator: 'gt', value: 3 },
        { field: 'ownerId', operator: 'eq', value: 'u1' },
      ],
    },
  ],
});
```

- `and` matches when every member matches, `or` when any member matches, and
  `not` negates the AND of its members. An empty `and` matches every row; an
  empty `or` or `not` matches none.
- In the top-level list a group is joined to everything before it with AND. A
  clause's `connector` applies only in the top-level list and is ignored inside
  a group.
- Groups nest at most 8 levels deep, and a statement that uses them holds at
  most 256 clauses. An empty group counts as one clause. Beyond either limit the
  adapter throws `WhereGroupLimitError` before any read or write. Flat lists
  have no limit.
- Cloudflare D1 allows less in one statement: 100 bound values, 100,000 bytes of
  SQL, 50 bytes in a LIKE pattern, and expressions nested 100 levels deep. For a
  filter with a group, Drizzle throws `SchemaValidationError` before sending a
  statement beyond one of them. Everything the statement binds counts, including
  the namespace, `limit`, `offset`, and the values an `updateMany` sets. For the
  depth, a clause counts as 5 levels, and in the top-level list each run of
  neighbours with the same connector adds one, so only a list that keeps changing
  between AND and OR gets near it. Grouped statements require bound values in
  comparisons and assignments. A raw SQL expression from a caller, column
  encoder or update default raises `SchemaValidationError`. Flat filters keep
  D1's own errors.
- `update` and `delete` refuse a tree without clauses that selects every row, such
  as an empty `and` group, before any read or write. The error is
  `OperationNotSupportedError` from an adapter that refuses groups there, or the
  plain "requires a non-empty where clause" `Error` that an empty list gets, from
  an adapter that accepts them or from the row-level namespace wrapper.
- Drizzle supports groups in reads, counts, `updateMany` and `deleteMany` on
  PostgreSQL, SQLite, D1 and MySQL. A grouped single-row `update` throws
  `OperationNotSupportedError` before running any SQL on all of them.
- With Drizzle on MySQL, a grouped single-row `delete` removes at most one row
  in a single statement. On PostgreSQL, SQLite and D1 it throws
  `OperationNotSupportedError` before running any SQL.
- In SQL, comparing a `NULL` field with a value is neither true nor false, so `not`
  around it leaves out that row. The memory adapter decides it as true or false:
  `NOT (b = 1)` returns a row whose `b` is `NULL`, and `NOT (b <> 1)` leaves it out.
  Without `not`, `ne` with a value and `not_in` with a list of values also leave out
  a row whose field is `NULL` in SQL, while the memory adapter returns it; flat
  clauses already behave this way, and groups do not change it.
  Comparing with `null` itself (`eq` or `ne`) works the same everywhere. Name the
  `NULL` case yourself when it matters. `icontains`, `like`, `not_like`, `ilike` and
  `not_ilike` on PostgreSQL and SQLite, and `eq_exact` on SQLite, are false for `NULL`,
  so `not` around them returns the row. On MySQL, `not` around `icontains` or one of
  the four LIKE operators on a text column leaves it out.
- The row-level namespace wrapper joins the namespace to the whole tree with AND.
  A group that filters on the namespace column is rejected with a `TypeError`.

Check `adapter.capabilities.operations.whereGroups === true` before using
groups. The memory adapter and Drizzle on PostgreSQL, SQLite, D1 and MySQL support
them. Kysely and Prisma throw `OperationNotSupportedError`.
With Drizzle, `upsert` and `deleteManyReturning`
still throw it for groups. A custom adapter that handles only flat lists can
call `assertNoWhereGroups(where, adapterId)`, which throws the same error and
narrows the list to `WhereClause[]`.

### NULL placement in ordering

Databases disagree on where `NULL` sorts: PostgreSQL puts it last in ascending
order, SQLite and MySQL put it first. Set `nulls` on an `orderBy` term to choose:

```typescript
const tasks = await adapter.findMany({
  model: 'tasks',
  where: [],
  orderBy: [
    { field: 'dueDate', direction: 'asc', nulls: 'last' },
    { field: 'id', direction: 'asc' },
  ],
});
```

- `nulls` is `'first'` or `'last'` and does not depend on `direction`. On an adapter
  that supports it, any other value throws a `TypeError` before a query runs.
- Each term has its own setting. A term without `nulls` keeps the adapter's
  default order.
- `NULL` values of one field are equal, so the next term orders those rows.

Check `adapter.capabilities.operations.orderNullPlacement === true` before using
`nulls`. The memory adapter and Drizzle on PostgreSQL, SQLite, D1 and MySQL support
it. An adapter without this capability, such as Kysely or Prisma, throws
`OperationNotSupportedError` before a query runs whenever `nulls` is set, even to an
invalid value.

### Namespace Isolation

Scope records by the `namespace` supplied on each operation:

```typescript
import { wrapWithRowLevelNamespace } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters';

const adapter = wrapWithRowLevelNamespace(memoryAdapter(), {
  enabled: true,
  columnName: '__ns',
  mandatory: true,
});

await adapter.create({
  model: 'users',
  data: { email: 'user@example.com' },
  namespace: 'auth',
});
// Stored with __ns = 'auth'; other namespaces cannot read this row.

await adapter.create({
  model: 'files',
  data: { path: '/readme.md' },
  namespace: 'files',
});
// Stored with __ns = 'files'.
```

## Related-row keyset pages

`findRelatedPage` reads primary rows that satisfy a primary predicate group or have a
matching related row. Each group is an AND of predicates. Groups are OR alternatives,
and several matching groups or related rows still produce one primary row.
Omitting the related filter selects by existence alone.

```typescript
if (!adapter.findRelatedPage) throw new Error('This adapter has no related-page method');

const page = await adapter.findRelatedPage({
  model: 'articles',
  namespace: 'editorial',
  primary: [[{ field: 'visibility', operator: 'eq', value: 'public' }]],
  related: {
    model: 'subscriptions',
    field: 'id',
    foreignField: 'articleId',
    where: [[{ field: 'readerId', operator: 'eq', value: readerId }]],
  },
  orderBy: [
    { field: 'revision', direction: 'desc' },
    { field: 'id', direction: 'asc' },
  ],
  after: previousPage?.next,
  limit: 20,
});
```

Describe the models at adapter construction with `adapterSchema`. Declare
`subscriptions.articleId.references` on the column pointing to `articles.id`, and
declare both tables' indexes with `relatedPageIndexes`:

- The primary index must be unique and match the ordered key's fields and
  directions. With row-level namespace isolation it starts with the configured
  discriminator, followed by the key. Use required strings or safe integers
  for the key, and include a unique tie-breaker.
- Each related group needs an index with an equality prefix containing the
  join key, the discriminator when enabled, and all equality predicates.
  The next column can cover a range on one field. Declare the related prefix
  and range columns in ascending order.
- Create the matching physical indexes in PostgreSQL before using the
  operation. Index collations must match the indexed column comparisons.
  Namespace columns need exact text collation and a reversible text codec
  for the indexed plan. The operation enforces exact namespace identity in
  both tables. Register physical Drizzle tables and their driver codecs.
  A registered table alias returns an unsupported-operation error.

The page limit is an integer from 1 to 100. Predicates support equality and
ranges on strings and safe integers. Equality also accepts booleans and
`null`, which tests for SQL NULL. Strings containing a NUL or unpaired UTF-16
surrogate are rejected. The request budget counts each predicate before
compilation, including predicates that need no SQL bind.
A missing or null key on either side cannot match a relation. A cursor has one
value per ordered field and resumes strictly past that tuple in the same store
order, even if the row at that position was deleted. A key codec must encode
the decoded cursor value back to the exact stored key.

Keep requesting pages until `next` is absent. The adapter examines up to ten
candidate positions per requested row and may return a short or empty page
with an advancing cursor. The cursor may contain a key from a rejected
candidate. Retain it server-side or protect it before giving it to an untrusted
caller. Use the same namespace, order and predicates when continuing.

Drizzle on PostgreSQL uses one bound statement. Each disjoint index interval reads a
bounded slice, the merge sorts only those slices, and the related checks seek
an indexed interval with an existence probe. Memory maintains its indexes
during writes and seeks into them with binary search. These bounds apply to
reads with the declared index shape. Index maintenance and index construction
belong to the store setup and write paths. Check the SQL plan with representative
data after creating the indexes. PostgreSQL can choose sequential scans for
small tables whose size makes them cheaper than index probes.

The operation is supported by Memory and Drizzle on PostgreSQL with the
prerequisites above. Kysely, Prisma, and Drizzle on SQLite, D1, MySQL, or
CockroachDB return `ADAPTER_OPERATION_NOT_SUPPORTED` before reading. Set
`relatedPageDialect: 'cockroachdb'` for Drizzle connections to CockroachDB.
The method is optional on `Adapter`. Its presence signals that it can be
called, and callers can handle `ADAPTER_OPERATION_NOT_SUPPORTED` to detect a
provider or request shape that cannot use related paging.
A row-level namespace wrapper requires the underlying adapter to provide
`findRelatedPageInNamespace` before it will read within a namespace.
Standalone KV and indexed-directory stores have their own interfaces.

### Fenced indexed-directory writes

The Memory, Redis, DynamoDB and Cloudflare Durable Object directory factories
also return a `FencedIndexedDirectoryStoreAdapter`. Call
`mutateFenced({ key, scope, stamp: { generation, order }, record })` to upsert or
pass `record: null` to delete. Both stamp components are non-negative safe
integers. The mutation is copied and checked when you call, so later changes to
the object you passed have no effect. A newer generation takes precedence even when its order starts at
zero. The result is `applied`, `replayed` for the current stamp, or `stale` for
an older stamp or a different scope. Retries must reuse the original stamp and
operation.

Pass the exact lookup key and the authoritative ownership scope. The first
fenced operation claims that key for the scope, including when adopting an
existing record. Use different lookup keys when different scopes can reuse a
logical ID. Record expiration and deletion keep the ordering guard. Ordinary
gets and index queries see only live records.

Coordinate adoption across every writer of the affected keys before relying on
the fence. The ordinary put, update, and delete methods remain available to
legacy consumers. Fenced writes need Redis 7 or later (or a compatible
server with script ACL checks), scripting and hash permissions, and a shared
hash slot for all directory keys when using a cluster. Redis stores the guard
and payload in separate fields at the directory record key. TTL on an adopted
record requires Redis 7.4 or compatible hash field expiration. Ordinary Redis
writes use string commands for legacy records and preserve the guard on adopted
records. Drain in-flight ordinary writes before first fencing those keys.
Keep ordering state in durable, non-evicting storage.

Index entries from before the fence can outlive their record. Upserts never
search for them. The first fenced delete of a key searches once and removes them:
Redis scans the keyspace, DynamoDB scans the whole table, and a Durable Object
lists its index entries. Allow those read commands when granting the fenced
adapter permissions. Pass `newKey: true` on the first mutation of a key that no
writer has used before, such as a freshly generated one, and its deletes never
search. Leave it out when in doubt. If the key already has a record, the option
is ignored.

On Redis, the search removes memberships it can attribute to the directory.
When a Redis index key can refer to more than one directory prefix, fenced
writes that would change its membership are rejected before writing. Legacy
discovery rejects ambiguous memberships unless it can attribute them to a
nested directory. A directory whose own prefix contains `dir:index:` cannot
run the search. Redis queries remove stale memberships from unambiguous sets
when the client has scripting permission.

In a Redis cluster, a query leaves a stale membership in place when the record
and the index are in different hash slots, because it cannot check and remove
them in one step. Results never include it, but each later query of that index
value reads its record again. Give the directory one hash slot, for example with
a hash tag in `prefix`, to have stale memberships removed.

DynamoDB uses one transaction for the fence, record, and index edges. It
rejects a mutation before writing if more than 98 distinct index edges would
change. An edge changes when it is added or removed, and every edge of a record
that has or had a TTL changes with each upsert, because its expiration moves
with the record. Unchanged edges are not written again. A record can therefore
grow past 98 edges over several upserts, but a delete removes them all: first
upsert it with fewer indexes until at most 98 remain. The same applies before
the first fenced delete of a legacy key.
A Durable Object must expose transactional storage.

The package test suite runs Memory and PGlite conformance checks. Point
`SUPERFUNCTIONS_DB_TEST_POSTGRES_URL` to an empty disposable PostgreSQL
database to also exercise node-postgres and postgres-js. The fixture creates
and drops its tables and checks PostgreSQL plans and row visits.

## Built-in Adapters

### Memory Adapter

In-memory adapter for testing and development:

```typescript
import { memoryAdapter } from '@superfunctions/db/adapters';

const adapter = memoryAdapter({
  namespace: { enabled: true },
  debug: true
});
```

A record id is unique per table. When rows are written through
`wrapWithRowLevelNamespace`, it is unique per namespace, so two namespaces can
hold the same id.

### Drizzle Adapter

For Drizzle ORM (PostgreSQL, MySQL, SQLite):

```typescript
import { drizzle } from 'drizzle-orm/node-postgres';
import { users, posts } from './schema';
import { drizzleAdapter } from '@superfunctions/db/adapters';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool, { schema: { users, posts } });
const adapter = drizzleAdapter({
  db,
  dialect: 'postgres', // 'postgres' | 'mysql' | 'sqlite'
  upsertKeys: { users: 'email' }, // conflict targets
  debug: false
});
```

**Features:**
- Full CRUD with where/orderBy/select
- Batch operations
- Transactions (async for Postgres/MySQL)
- Upsert with conflict resolution
- All where operators: eq, ne, gt, gte, lt, lte, in, not_in, contains, starts_with, ends_with
- `icontains` on every dialect (see [Case-insensitive substring filters](#case-insensitive-substring-filters))
- `like`, `ilike`, `not_like` and `not_ilike` on every dialect (see [LIKE pattern filters](#like-pattern-filters))
- `json_array_contains_any` on PostgreSQL `jsonb` columns (see [JSON array membership filters](#json-array-membership-filters))

#### Native PostgreSQL transactions

With Drizzle over a node-postgres `Pool`, use `postgresTransaction(tx)` to run
handwritten SQL and pass a real Drizzle transaction to another library. Both
use the same checked-out connection as the adapter's CRUD methods. Check
`adapter.capabilities.transactions.postgresTransaction` before requiring
native access or commit control. Other drivers, standalone clients and
replica routers do not advertise this capability.

```typescript
import {
  CommitOutcomeUnknownError, postgresTransaction,
} from '@superfunctions/db/adapters/drizzle';
import { createQueueProducer } from '@flowfn/core/producer';

// flowfnAdapter is FlowFn's PostgresAdapter on the same database.
const producer = createQueueProducer('orders', flowfnAdapter);

if (!adapter.capabilities.transactions.postgresTransaction) {
  throw new Error('A Drizzle node-postgres pool is required');
}

const controller = new AbortController();
try {
  await adapter.transaction(async (tx) => {
    const pg = postgresTransaction(tx);
    const { rows, rowCount } = await pg.query<{ id: string }>(
      'UPDATE orders SET ready = $2 WHERE id = ANY($1::text[]) AND ready <> $2 RETURNING id',
      [['first', 'second'], true],
      { tables: ['orders'] },
    );
    if (rowCount) await producer.enqueue('ship', { orders: rows }, { tx: pg.drizzle });
  }, {
    isolationLevel: 'read_committed',
    commitDeadlineMs: Date.now() + 5_000,
    signal: controller.signal,
  });
} catch (error) {
  if (error instanceof CommitOutcomeUnknownError) {
    // Reconcile the order state before deciding whether to retry.
  }
  throw error;
}
```

The producer is FlowFn's. Its `tx` option writes the job inside the
transaction, so the job rolls back with the order update. A
`@superfunctions/queue` adapter created outside the callback does not take
part in the transaction: it has no `tx` option, so its job would stay after
a rollback.

`query<R>(text, params, options)` sends one statement and its values directly to
node-postgres. It preserves numbered placeholders, arrays, dates, JSON
objects, booleans and nulls, and returns `{ rows: R[], rowCount: number | null }`.
Like `rawSql`, native access bypasses schema codecs and row-level namespaces.
Apply your own predicates. Leave transaction boundaries to the adapter and
await every operation, including enqueue, before returning. The accessor and
handle reject unsupported or expired use with `PostgresTransactionUnavailableError`.
Even a saved Drizzle query loses access when the callback settles.

With a Drizzle cache configured, each raw query must declare every table it
may change in `{ tables: [...] }`, including writes made by triggers or
functions. Use Drizzle's cache names, such as `orders` for a default-schema
table or `sales.orders` for a table declared with `pgSchema('sales')`. With
`pgTableCreator`, use the name passed to the creator before it applies a
prefix or other transformation. Pass `{ tables: [] }` for statements that
make no writes. The adapter rejects
omitted declarations before sending SQL because the cache hook needs a
table or tag to identify its entries. The table list clears entries
configured for automatic invalidation. Clear entries that opt out through
your cache directly. Without a configured cache, the options are optional.

Among raw statements, only `postgresTransaction(tx).query` with declared
tables clears Drizzle cache entries. `tx.rawSql` and raw statements through
`pg.drizzle.execute()` do not. If you use a cache, send raw writes through
`postgresTransaction(tx).query` where the adapter advertises that capability.
Elsewhere, clear the affected entries through your cache directly after the
write is committed.

`commitDeadlineMs` is absolute Unix time in milliseconds. It bounds the wait
for COMMIT. Pool acquisition, callback work and individual statements need
their own timeouts. An abort during the callback is checked again before
COMMIT. A callback failure, an abort or an expired deadline before dispatch
rolls back an open transaction. An abort preserves the signal's reason.

The adapter owns checkout and treats the call to `client.query('COMMIT')` as
dispatch. The driver exposes no public socket-write notification. Only a
`COMMIT` command tag confirms success. A missing acknowledgement, timeout,
disconnect or abort after dispatch raises the non-retryable
`CommitOutcomeUnknownError`. The adapter discards the client with
`release(true)` and sends no further SQL. Confirmed server rejections retain
the usual serialization and unique-constraint error mapping.

The adapter clears affected Drizzle cache entries after a confirmed COMMIT.
If clearing fails, it logs a warning and returns the committed result.
After `CommitOutcomeUnknownError`, it starts clearing the cache in the
background and returns the error right away. If PostgreSQL is still
committing, another reader can put the old value back in the cache.
Have affected readers bypass the cache until you check the outcome against
PostgreSQL and clear those entries again. Check the outcome before retrying
the write. If a confirmed COMMIT was followed by a cache warning, clear the
affected entries again before serving cached reads.

### Prisma Adapter

For Prisma ORM:

```typescript
import { PrismaClient } from '@prisma/client';
import { prismaAdapter } from '@superfunctions/db/adapters';

const prisma = new PrismaClient();
const adapter = prismaAdapter({
  prisma,
  modelMap: { users: 'user', posts: 'post' }, // model → Prisma model name
  schemaVersionsTable: 'schemaVersions', // optional
  debug: false
});
```

**Features:**
- Full where clause translation with AND/OR
- Select projection and orderBy
- Batch operations
- Transaction support via `$transaction`
- Upsert with unique constraints

### Kysely Adapter

For Kysely query builder:

```typescript
import { Kysely, PostgresDialect } from 'kysely';
import { kyselyAdapter } from '@superfunctions/db/adapters';

const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool })
});

const adapter = kyselyAdapter({
  db,
  dialect: 'postgres', // 'postgres' | 'mysql' | 'sqlite'
  schema: { users: 'users', posts: 'posts' }, // model → table name
  schemaVersionsTable: '__schema_versions', // optional
  debug: false
});
```

**Features:**
- Type-safe query building
- Full CRUD with all operators
- Transactions
- Upsert (INSERT...ON CONFLICT)
- Multi-dialect support

### Raw SQL

`drizzleAdapter` and `kyselyAdapter` also expose `adapter.rawSql` for statements the CRUD API cannot express, such as an atomic `UPDATE … RETURNING`. Each `?` is a positional parameter, rendered for the dialect (`$1…` on Postgres). SQLite and D1 ignore question marks in quoted SQL tokens and comments when counting parameters. For other dialects, use `?` only for parameters. `rawSql` uses the adapter's connection but bypasses schema mapping and row-level namespaces. Other adapters leave it undefined. With a Drizzle cache, see [Native PostgreSQL transactions](#native-postgresql-transactions) for raw writes that clear it.

```typescript
const rows = await adapter.rawSql!.query(
  'UPDATE jobs SET state = ? WHERE id = (SELECT id FROM jobs WHERE state = ? LIMIT 1) RETURNING id',
  ['leased', 'pending']
);
await adapter.rawSql!.execute('CREATE INDEX IF NOT EXISTS jobs_state_idx ON jobs (state)');
```

`@superfunctions/queue` uses it for its durable `DatabaseQueueAdapter`.


### SQLite model inspection

`inspectSqliteModel` is optional on `Adapter`. Drizzle exposes it for SQLite
and D1, and Kysely exposes it for SQLite. Inspection is unavailable on Drizzle
`withReplicas` instances, where reads and writes use different connections.
Local SQLite needs version 3.37 or later with JSON functions enabled.

```typescript
import type { Adapter, SqliteModelInspection } from '@superfunctions/db';

async function inspectEntries(adapter: Adapter): Promise<SqliteModelInspection> {
  if (!adapter.inspectSqliteModel) {
    throw new Error('SQLite model inspection is unavailable');
  }
  return adapter.inspectSqliteModel({ model: 'entry', fields: ['id', 'parentId'] });
}
```

Pass the model and column property names used by CRUD. Drizzle resolves the
model from its registered schema, including any configured namespace and column
casing. Kysely uses its model mapping and identifier plugins for unqualified
field names. Kysely inspection supports a single table and simple column
projections. Plugins must rewrite identifiers independently of other query
clauses, as `CamelCasePlugin` and `WithSchemaPlugin` do. Clause-dependent
rewrites fall outside the inspection guarantee. Pass an empty field list to
inspect the table and its foreign keys without requesting column mappings.
Row-level namespace wrappers preserve the method when the underlying adapter
supports it. Inspection reads schema metadata shared by all rows in the table.

The result includes the SQLite schema and table name, a `columns` map, and the
outgoing `foreignKeys`. Each key includes its physical source and target
tables, source and target column arrays in constraint order, and the declared
`onDelete` and `onUpdate` actions. A `null` target column represents an implicit
primary-key reference whose physical target column was left unresolved.
Targets outside the inspected table use the names from the declaration.
The method reports the declared actions without checking whether enforcement
is enabled.

An empty `foreignKeys` array confirms that the table has no outgoing keys.
For ordinary and shadow tables, inspection checks the table definition to
detect missing constraints, truncated keys and withheld target column names.
SQLite virtual tables cannot declare foreign keys.
It verifies a missing table against the relevant SQLite catalogs before
reporting `NOT_FOUND`.
Check for the method before calling it. An invalid request, unresolved mapping,
missing table, or unavailable metadata rejects with an `AdapterError` code
(`INVALID_QUERY`, `SCHEMA_INVALID`, `NOT_FOUND`, or `QUERY_FAILED`,
respectively). Treat each failure as unverified metadata. Inspection does not
write rows or acquire a lock that protects against later schema changes.

### Atomic SQL key-value store

Use `createSqlAtomicKVStore` for shared counters and conditional writes across
multiple processes or Workers isolates. Apply the matching
`SQL_ATOMIC_KV_DDL` in your database migration. The store uses the injected
`query` callback for reads and writes. Bind the statement parameters with your
driver and return its rows. For Postgres, route both reads and writes to the
primary database.

```typescript
import { createSqlAtomicKVStore, SQL_ATOMIC_KV_DDL } from '@superfunctions/db';

await pool.query(SQL_ATOMIC_KV_DDL.postgres);
const atomicStore = createSqlAtomicKVStore({
  dialect: 'postgres',
  query: async (sql, params) => (await pool.query(sql, params)).rows,
});

await atomicStore.incr({ key: 'requests', ttlSeconds: 60 });
```

Pass the same store to the rate limiter from `@superfunctions/middleware`.
Use a middleware release whose DB peer dependency range includes
`@superfunctions/db@0.4.x`.

```typescript
import { createRateLimiter } from '@superfunctions/middleware';

const limiter = createRateLimiter({ atomicStore, maxRequests: 100, windowMs: 60_000 });
```

With a D1 binding, apply `SQL_ATOMIC_KV_DDL.sqlite` in the D1 migration and use
the SQLite dialect.

```typescript
const atomicStore = createSqlAtomicKVStore({
  dialect: 'sqlite',
  query: async (sql, params) => (await env.DB.prepare(sql).bind(...params).all()).results,
});
```

For better-sqlite3, bind SQLite's numbered placeholders with an object whose
keys are the one-based parameter positions. Use `statement.all(bindings)` for
statements with result rows and `statement.run(bindings)` with an empty
returned array for other statements.

A successful write replaces the TTL. A positive `ttlSeconds` sets an expiry
relative to the database statement's start time. Omitting the TTL or using a nonpositive TTL
makes the value persistent. Expired rows read as absent and the next creation
or increment can reuse them. Expired rows remain stored until they are
overwritten or deleted. Keep all writes to `sf_kv` behind the adapter.
The `cas_applied` column is internal and lets a conditional write return its
outcome and the current value from the same SQL statement.

#### Sweep expired SQL KV rows

For a new database, apply `SQL_ATOMIC_KV_DDL` first. Add this index in a
migration on PostgreSQL or SQLite/D1, including databases with an existing
`sf_kv` table. The migration can be run again safely.

```sql
CREATE INDEX IF NOT EXISTS sf_kv_sweep_idx
  ON sf_kv (key, expires_at) WHERE expires_at IS NOT NULL;
```

The same statement is exported as `SQL_ATOMIC_KV_SWEEP_INDEX_DDL` from
`@superfunctions/db/adapters/sql-kv`. The sweep also works without the index.
Leave it out on PostgreSQL if keys can come close to the size limit of an index
entry (about 2,700 bytes). The entry also holds `expires_at`, so a key that
just fits the primary key can make the migration or a later write fail.

The store checks the database encoding on its first sweep. UTF-8 databases
use indexable key ranges. Other encodings use a literal prefix comparison.
On PostgreSQL databases with another encoding, a prefix the encoding cannot
represent matches nothing. The same holds for the few characters PostgreSQL
changes when it stores them, such as `¦` in EUC_JP, so avoid them in prefixes.
The sweep does not support the PostgreSQL server encoding `MULE_INTERNAL`. It
fails there without deleting anything.

```typescript
const deleted = await atomicStore.sweepExpired({ prefix: 'ratelimit-epoch:', limit: 500 });
```

`prefix` must be non-empty. Matching starts at the beginning of the key, is
case-sensitive, and treats wildcard characters as ordinary text. `limit` must
be an integer from 1 to 1000. Each call deletes up to that many rows in key
order and returns the number actually removed. It uses the database's
statement time, including rows that expire at that instant. Renewed live rows
and rows without an expiry stay in the table.

Schedule the call periodically for each prefix you manage. Start with one
batch per scheduled run and call again when the batch is full if you need to
drain a backlog. Another scheduled run can pick up any rows left after
concurrent activity.

`incr` starts an absent counter at zero. The amount, stored base-10 integer,
and result must be JavaScript safe integers. Invalid counters and overflow
raise `SqlAtomicKVIncrementError` and leave the stored value and expiry intact.

`incrIfAtMost` charges an amount only when it fits under a maximum, in one SQL
statement, so concurrent workers cannot take a counter past it:

```typescript
const { applied, value } = await atomicStore.incrIfAtMost({
  key: 'account-123', by: 25, max: 100, ttlSeconds: 60,
});
```

`value` is the total afterwards. When the amount does not fit, `applied` is
`false`, and the count and its expiry stay as they were. `by` must be a positive
safe integer, `max` and the stored count non-negative ones; anything else raises
`SqlAtomicKVIncrementError`. Of the stores in this package only the SQL store has
this method. It is optional in `AtomicKVStoreAdapter`, so check that a store has
it before you call it.

## JSON stored in text columns

Function authors can declare `{ type: "json", jsonStorageType: "json-text" }`
on a field in their internal `wrapWithSchema` schema when the physical column
stores JSON as text (for example SQLite `TEXT`). Native JSON storage remains the
default. The wrapper serializes values on writes and parses them on reads,
including transactions; repeated wrappers with the same codec do not encode twice.
Selected-field projections remain selected-field projections.

Codec ownership also survives intermediate wrappers declaring native storage:
those declarations cannot disable an already-active delegated JSON-text or
integer-boolean codec. The outer wrapper avoids converting the field twice.

Runtime `null` is stored as SQL NULL. Both SQL NULL and JSON text `null` read as
runtime `null`; use a tagged application value if that distinction matters.
Strings are JSON strings, even if they contain valid JSON text. Malformed stored
JSON raises a TypeError identifying the field without including its contents.

The optional Vitest peer is required only by the `@superfunctions/db/testing`
contract suites; Vitest 3.2.4+ and 4.x are supported. Production adapters do not
require Vitest.

JSON-text predicates use the same JSON serialization as writes (including each value in `in`/`not_in`). Equality compares the serialized representation, so object key order remains significant; this is not a database-native JSON structural comparison.

JSON-text fields support `eq`, `ne`, `in`, and `not_in`. Range and substring
operators reject with a field-specific error instead of silently comparing
serialized JSON using undefined application semantics.

Import `wrapWithSchema` from `@superfunctions/db/schema` when only schema wrapping is needed. This narrow ESM entry does not initialize database drivers or observability; it also supports synchronous `require()` on Node versions that support requiring synchronous ESM (validated on Node 20.19).

## Testing

Use the built-in memory adapter for testing:

```typescript
import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, it, expect } from 'vitest';

describe('My Library', () => {
  it('should create records', async () => {
    const adapter = memoryAdapter();
    
    const result = await adapter.create({
      model: 'users',
      data: { name: 'John' }
    });
    
    expect(result).toHaveProperty('id');
    expect(result.name).toBe('John');
  });
});
```

Use `runTransactionConformance(createAdapter)` from
`@superfunctions/db/testing` to register the transaction tests. The factory
receives the model and table names for each case and returns an adapter
connected to a test database. The suite creates and drops its two tables for
adapters exposing PostgreSQL `rawSql`, and calls `adapter.close()` after each
test. Pass `{ serializable: false }` as the second argument to run the three
cases supported by the memory adapter. Pass `{ postgresTransaction: true }` for
Drizzle on a node-postgres pool to check shared writes, handle expiry and
rollback on abort.

`testAdapterContract(config).testJsonArrayMembership()` returns the
`json_array_contains_any` conformance cases for adapters that report
`jsonArrayMembership`. `runAll()` and `describeAdapterContract` include them
when `config.jsonArrayMembership` is set. The cases use one model (default
`json_array_members`) with an `id` text primary key, a `label` text column and a
`tags` JSON column (`jsonb` on PostgreSQL), which the caller creates for SQL
adapters. Pass `jsonArrayMembership: { encodeJson: JSON.stringify }` when the
driver does not encode JavaScript arrays as JSON, as with Kysely on node-postgres.

## TypeScript

Full TypeScript support with strict types:

```typescript
import type {
  Adapter,
  CreateParams,
  WhereClause,
  TableSchema
} from '@superfunctions/db';

const adapter: Adapter = memoryAdapter();

const params: CreateParams = {
  model: 'users',
  data: { name: 'John' }
};

const user = await adapter.create(params);
```

## Error Handling

Standardized error classes across all adapters:

```typescript
import { 
  AdapterError, 
  NotFoundError, 
  ConnectionError 
} from '@superfunctions/db';

try {
  await adapter.findOne({ model: 'users', where: [{ field: 'id', operator: 'eq', value: '123' }] });
} catch (error) {
  if (error instanceof NotFoundError) {
    console.log('User not found');
  } else if (error instanceof ConnectionError) {
    console.log('Database connection failed');
  } else if (error instanceof AdapterError) {
    console.log('Adapter error:', error.code);
  }
}
```

On MySQL, and with Prisma on every database, `update()` writes first and then
reads the row back with the same `where`. When the write changes a field that
`where` tests, such as `status` from `pending` to `done`, it can throw
`NotFoundError` although the row was changed. To know whether a guarded write
happened, call `updateMany()` with the row's unique key and the guard in `where`:
a count above 0 means that this call wrote the row. A read by its key afterwards
can already show a later write.
Adapters with `capabilities.operations.returning === true` return the written row
from `update()` itself.

## License

Apache-2.0

## Contributing

Contributions welcome! See [Contributing Guide](../../CONTRIBUTING.md) for details.

## Related Packages

- `@superfunctions/cli` - Schema management and migrations
