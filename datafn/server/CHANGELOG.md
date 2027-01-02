# Changelog

## Unreleased

### Fixed

- `children.*` and `children.**` include rows without a stored tree path under
  their readable parents. Writes refresh inherited inactivity for linked rows,
  including when their parent is deleted (DATA-192).

### Changed

- After a `POST /datafn/transact` request commits, `insert`, `merge`, `replace`,
  `trash`, `restore`, `archive`, `unarchive` and `delete` steps update search
  for the records they write, including records written by a delete's relation
  policy or another cascade. The server sends the stored state with its
  committed revision when available and repeats up to three times if a newer
  state is committed meanwhile. A rollback updates nothing, and a provider
  failure is logged without changing the response. `relate`, `modifyRelation`
  and `unrelate` do not update search in a `transact` or as single mutations
  (DATA-250).
- Server rules run for each read of a combined request. Every successful query
  response includes `rulesPerRead: true`, for single and combined requests.
- A combined request may hold at most `limits.maxBatchSize` reads (default 500). Larger requests return `LIMIT_EXCEEDED`.
- An authorization callback can replace a read by assigning a query object to `parsedBody`. A list, `null`, or a primitive returns `DFQL_INVALID` at the read's index.
- The server now validates partial KV saves. A direct partial KV save into stored
  text, a number, or a list returns `DFQL_INVALID` at `value`, including requests
  from programs that do not use the DataFn client. Update `@datafn/server` before
  or together with `@datafn/client`. An older server replaces stored text, a
  number, or a list with the patch (DATA-212).
- On SQLite and PostgreSQL, `readStoredLegacyGrantClassification` returns
  `unclassified` for an id with an unpaired surrogate without querying the
  database (DATA-209).

### You must change this

Rename server hooks that transform the whole combined result from
`afterQuery` to `afterQueryList`. Keep using `afterQuery` to transform one
read's result. Import `DatafnServerComposablePlugin` from `@datafn/server` if
you annotate the plugin. For example, a hook that reverses the result list becomes:

```ts
afterQueryList(_ctx, _reads, results) {
  return Array.isArray(results) ? [...results].reverse() : results;
}
```

`authorize` and `beforeQuery` receive each read separately. If a rule counts the reads in a request, enforce that limit on the request before it reaches the server.

## 0.11.0

Requires `@datafn/core` 0.3.0. Pairs with `@datafn/client` 0.2.1.

### Added

- `readStoredLegacyGrantClassification(adapter, id, options)` reads and verifies
  a grant classification alongside its lossless SQLite storage fingerprint in a
  single storage snapshot, for the exact id requested. It verifies valid SQLite
  values that `readLegacyGrantClassification` leaves unclassified: text containing
  `U+FFFD` or unpaired surrogates, surrogate pairs in a UTF-16 database, and
  whole-number `REAL` regions outside the safe integer range (DATA-157).

### Changed

- Legacy grant classification markers now use format version 3 across all
  supported stores (memory, SQLite, and PostgreSQL). Pre-version-3 markers read
  as `unclassified` on every adapter and must be re-swept after upgrading
  (DATA-157).
- `LegacyGrantClassificationResult.id` widened from `string` to `unknown`
  (source-breaking for callers treating `id` as `string`) and results include a
  physical `locator` when quarantining malformed non-string SQLite grant IDs
  (DATA-157).
- With a SQL adapter that supports transactions and row-level namespace
  isolation, mutations, pushes and atomic transacts take the namespace's erase
  fence. They need the adapter's `rawSql` (Kysely or Drizzle) and, on MySQL, `__datafn_meta` with the InnoDB
  engine. A write with a `clientId` and `mutationId` also needs InnoDB for
  `__datafn_idempotency`, which holds its receipt. Without these they fail with
  `INTERNAL` and `retryable: false`. While an erase of the namespace is
  unfinished they return a retryable `CONFLICT`. The fence does not work with
  adapters that cannot take it: the Prisma adapter, an adapter that reports no
  transactions, and a driver that refuses to start one. With these, stop the
  namespace's requests first and run one erase at a time. Upgrade every worker that
  shares the database before you erase a namespace (DATA-175).
- Creating a public link takes the same fence and has the same requirements. The
  link, its grant and its activation commit together. While an erase of the
  namespace is unfinished, or when one starts before the link's directory entry
  is written, `POST /datafn/public-links` returns 409 `CONFLICT` with
  `retryable: true` and no link is left once the erase is done. It returns 500 when
  the entry cannot be written, also if an erase started before. An adapter that reports
  transactions but has no `rawSql` gets `INTERNAL` with `retryable: false` and
  a message that says so (DATA-259).
- `eraseNamespace` checks what it can refuse before it runs a plugin's
  `eraseNamespace` hook. On MySQL it refuses a `__datafn_idempotency` or
  `__datafn_changes` table that is not InnoDB, and names the `ALTER TABLE`
  statement to run (DATA-259). It deletes from DataFn's own tables, public links
  included, under a lock. A plugin's own tables are not covered by that lock:
  stop the namespace's requests first and run one erase at a time. If another
  erase claims the namespace while the hooks run, the call fails with
  `DATAFN_NAMESPACE_ERASE_SUPERSEDED` ("another erase has claimed this
  namespace") and deletes nothing more; repeat it to complete the erase
  (DATA-175).

### Fixed

- PostgreSQL mutations, pushes and atomic transacts that take the commit-event
  fence use `READ COMMITTED` when the adapter supports setting that level.
  These writes can wait for the previous holder even when the database defaults
  to `REPEATABLE READ` or `SERIALIZABLE`. Writes that do not take the fence keep
  the database's default. When `READ COMMITTED` is unavailable, ordinary writes,
  including deletes that only affect unwatched resources, use the database's
  default and still report retryable commit-event fence conflicts. Watched
  deletes are refused before storing an event the adapter cannot deliver (DATA-248).
- A merge through `/mutation` or `/transact` that creates a record now sets its
  creation timestamp and actor, matching `/push`. Merging into an existing
  record preserves its creation fields (DATA-256).
- Closed legacy grant classifier edge cases: exact SQLite `REAL` timestamp
  compare-and-set guards, memory field-presence and `Object.is` compare-and-set
  semantics, physical-locator quarantine for malformed SQLite grant IDs, lossy
  non-timestamp SQLite integer quarantine, and fail-closed SQLite readback when
  malformed bytes replace a classified text value (DATA-157).
- With placement disabled, a public-link resolve request follows only the
  host's `limits.maxPayloadBytes`, also when middleware reads the body first, so
  a lower default in the HTTP router cannot reject it (DATA-178):
  - A declared length over the limit returns 413 `LIMIT_EXCEEDED` before the
    body is parsed, including when there is no body.
  - When the resolve handler reads a body that was already partly read, it
    returns 400 `DFQL_INVALID`. If middleware parses such a body first, the
    response is still 500.

## 0.10.3

Patch release of `@datafn/server` only. Requires `@datafn/core` 0.3.0 and pairs
with `@datafn/client` 0.2.1 or later in 0.2.x. No schema change and no
re-indexing. We recommend this update to every app with `shareable` types that
lets its users delete records through sync.

### Fixed

- Deleting a record through sync removes the shares given on that record. Until
  now these shares stayed, and a record that came back under the same ID was open
  to the same people. The shares are removed right after the delete, also in the
  older permission tables while they are in use. A delete through sync that finds
  no record ends the shares that are left under the ID as well, but not those in
  an older permission table.
- Unsharing a parent through sync ends the access that its records inherit from
  it, as an unshare by mutation does. Through sync, the access stays while
  another share of the person still covers the parent.
- Unsharing a parent also ends the access inherited further down, from a record
  below it that no other share opens to the person. A folder that the person
  made stays theirs, but the access they inherited through it to records of
  others ends with the parent. While the server reads the older permission
  tables, this reaches records below parents of the same type only.
- Unsharing a parent ends the inherited access also when the ID of the parent
  holds a colon, as the IDs that the client creates do.
- Unsharing a record, or a whole type, for a person who has no share on it ends
  what is left: a share in the older permission table, and the access inherited
  from the record, from an earlier one with that ID or from the records of the
  type. Access from a record that another share of the person still covers stays.
- Unsharing also ends the person's shares in the older permission table when the
  server reads that table but no longer writes to it, and those that the app
  stored there under IDs of its own. When the server sees that the older table
  exists but cannot read or clear it, the unshare fails instead of answering that
  it is done. It also fails when the database does not let the server find out
  whether that table exists, for example when rights are given table by table. A
  database adapter without transactions can have ended the current share by then.
- Unsharing a parent ends the inherited access of exactly this person, also in a
  database that does not tell upper and lower case apart.
- Where the inherited access is ended, the server gives the person nothing more
  from the parent. A device that already has copies of the records inside can
  keep them, also after a new clone. This is not new in 0.10.3.
- When a permission table cannot be read or cleared, the delete goes through as
  before. Shares that could not be removed stay, and the server logs a warning
  that names the table.
- The server has to read its permission tables and records from the main
  database. Behind a read replica or a query cache, such as the one Cloudflare
  Hyperdrive has on by default, the shares of a deleted record can stay, without
  a warning.

## 0.10.2

Patch release of `@datafn/server` only. Requires `@datafn/core` 0.3.0 and pairs
with `@datafn/client` 0.2.1. No schema change and no re-indexing. We recommend
this update to every app that lets its users call `POST /datafn/search` or
`executor.search`. Read "Changed" first if your app has a search provider.

### Changed

- `POST /datafn/search` and `executor.search` are answered by the database
  search alone. A configured `searchProvider` is not called for them. It still
  answers `search` in a query of one type, and `server.search()`.
  - The database adapter must report text search
    (`capabilities.operations.fulltext`). Of the adapters in
    `@superfunctions/db`, the Drizzle adapter does; the Kysely, Prisma and
    memory adapters do not. Without it, every such search is refused with
    status 400 and code `DFQL_UNSUPPORTED`; it never returns an empty list. An
    app with a search provider can search one type at a time instead, with
    `search` in a query, and the message says so.
  - A record is found when one of its text fields holds the whole query as one
    piece of text. Upper and lower case may count, depending on the database; on
    PostgreSQL they count at present.
  - Search fields that do not hold text are skipped, and a type that has none of
    the fields named in `fields` is left out.
  - These searches accept `prefix`, `fuzzy` and `fieldBoosts`, but the options
    may have no effect there.
  - The score is 1 when a field begins with the query, and lower the later the
    query stands in it.
  - Records shared from another namespace are not found.

### Fixed

- `POST /datafn/search` and `executor.search` return what a query of each type
  returns to the same caller:
  - Records follow the type's record access, including `shareable` types with
    `default: "private"`. A request without an actor gets no record of such a
    type.
  - A hit's `data` holds the fields the type names and its read policy allows,
    and only these fields are searched.
  - A field in `select`, `fields` or `filters` that the read policy withholds
    is refused with `FORBIDDEN` (403).
  - A type without a read policy is left out unless `allowUnknownResources` is
    set. Named in `resources`, it is refused with `FORBIDDEN` (403).
  - Trashed records, archived records and records with an inactive ancestor are
    left out. Set `metadata.includeTrashed`, `metadata.includeArchived` or
    `metadata.includeAncestorInactive` to `true` to include them. The type of
    `executor.search` names these options.
- `limit` and `limitPerResource` count the records the caller may read.
- A filter over a relation finds the related record among the hits of the same
  search, also when the caller may not read the relation key.
- A search whose request is aborted ends with `DFQL_ABORTED`, also when it is
  aborted during a database read.

Unchanged: `server.search()` is the trusted host search. It returns every
record of the namespace with all stored fields, trashed and archived ones
included.

## 0.10.1

Patch release of `@datafn/server` only. Requires `@datafn/core` 0.3.0 and pairs
with `@datafn/client` 0.2.1.

### Fixed

- Inline `children.*` on a forward self-referential htree relation, in `/query`
  and in `/transact` query steps, applies the resource's policy to each direct
  child (DATA-172):
  - Only fields the read policy allows are returned, and the implicit order uses
    only those fields.
  - On resources with the `archivable` or `trash` capability, archived and
    trashed children are left out unless the query sets
    `metadata.includeArchived` or `metadata.includeTrashed`.

  Unchanged: children are matched by their stored path, so a row linked only by
  its foreign key is not returned, and a readable record with a stored path and
  no children returns `children: []`. `children.**` also behaves as before.

## 0.10.0

Requires `@datafn/core` 0.3.0. Pairs with `@datafn/client` 0.2.0.

### Added

- `clone` accepts `strictPage`. With a `page`, it returns a page that is
  complete (`completePage: true`) or fails, and reports the latest change
  position of each join store the page involves, so a client can repair its
  offline edits from pages that were read at one position (DATA-174).

### Changed

- A retry of a mutation whose legacy 0.2.x receipt still exists is refused
  after the attribution cutoff (`legacy-receipt-cutoff`), and the cutoff is
  checked again once the change-log evidence has been read, so evidence that
  arrives after the cutoff no longer counts (DATA-171, DATA-174).

## 0.9.1

### Fixed

- During an upgrade from 0.2.x, set `idempotency.legacyTransition.until` to
  enable lookup of legacy mutation receipts in the database store (DATA-168).
  When the change log attributes a receipt to the retry's namespace and write,
  `/mutation` and `/push` acknowledge the retry without repeating the write and
  save a scoped receipt. Ambiguous receipts return a non-retryable conflict.

## 0.9.0

Requires `@datafn/core` 0.3.0.

### Added

- Commit events: `datafnCommitEventsPlugin` calls your `onDelete` hook inside
  the transaction of a permanent delete of a watched resource (including cascade
  deletes), with the row exactly as the delete removed it. An event the hook
  enqueues with `enqueueCommitEvent` is stored in that same transaction, so a
  committed delete keeps it and a rolled-back one leaves none (DATA-110).
- `createCommitEventDrainer` and `drainCommitEvents` deliver those events to an
  idempotent sink. Each event and each cleanup decision is sealed with a host
  secret, claims use a generation fence and lease, and a row whose seals no
  longer verify is isolated and never acted on (DATA-109). The plugin, drainer,
  fence helpers and types are exported; see the Commit Events guide.
- Two on-demand internal tables, `commit_events` and `commit_event_fences`,
  listed in the namespace storage manifest so a namespace copy includes them.
  Namespace erase deletes the commit events created at or before its cutoff and
  keeps the namespace's fence row, a lock row that holds the namespace
  identifier.

### Fixed

- `DbIdempotencyStore` overwrites a retryable result only while the stored
  result is still the one it read, so a stale overwrite cannot replace a result
  another retry stored.
- Delete traversal keys records by resource and id together, so resources whose
  names contain `:` no longer collide when relation delete policies are checked
  and applied.

### Changed

- Commit-event capture is opt-in: a host that does not install the plugin
  records no events. Namespace erase may create the empty `commit_events`
  table if it is missing. The `NamespaceStorageLogicalRole` type widens by
  `commit_events` and `commit_event_fences`.

## 0.8.1

0.8.0 was tagged but never published; this release carries its changes.

### Added

- `DatafnServer.eraseNamespace(namespace, { principalIds? })` removes everything
  DataFn stores for one namespace, for a host's account-deletion job: public
  links, the grants and sharing edges the namespace issued, the grants,
  memberships and hierarchy edges its principals hold in other namespaces,
  every resource and many-many join table, and the change log, revisions,
  idempotency, seed, outbox and sync metadata rows. Each step deletes by
  predicate, so a retry after a partial failure completes the erase. It emits
  `datafn.namespace.erased` with per-table counts, and refuses an empty
  namespace or a database without row-level namespace isolation
  (`DatafnNamespaceEraseError`) (DATA-98).
- `classifyLegacyGrantIdentities()` and `readLegacyGrantClassification()` classify
  legacy grants into qualified grant identities, with `ADD_GRANT_IDENTITY_SQL` and
  `ADD_GRANT_INCARNATION_SQL` for the new columns and
  `resolveQualifiedGrantRecipient()` for recipients. The classifier supports
  memory, SQLite and PostgreSQL stores (DATA-81).

### Changed

- Share issuance and V1 backfill write a `grant_incarnation` value, so stores
  need the new nullable columns before upgrading (hence a minor version) (DATA-81).
- Depends on `@superfunctions/db` 0.4.4 (was 0.4.2).
