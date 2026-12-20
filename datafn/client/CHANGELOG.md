# Changelog

## 0.2.0

Pairs with `@datafn/server` 0.10.0. Repair of an edit that has related records needs the server's `strictPage` support, so deploy `@datafn/server` 0.10.0 before rolling out this client; against an older server such an edit stays queued.

### Added

- Offline repair. A queued edit that expired, was refused because it is past the
  legacy-receipt cutoff, or was left ambiguous by a compacted delete is
  repaired: the client reads the affected records, their related records and the
  records a local delete cascaded into from the server, replaces the local rows,
  replays the edits still waiting to be sent in queue order, and then updates
  the search index. Each table and join store read in pages must report the same
  position on every page (positions are not compared across stores, and separate
  single-record queries share none), and a read is
  discarded and retried when a local write, pull, clone or clear changes what it
  replaces. The design and its known limits are in
  `datafn/client/OFFLINE-REPAIR.md` in the repository (DATA-171, DATA-174).

### Changed

- Automatic offline retries stop after 12 hours by default
  (`sync.pushMaxAgeMs`; keep it shorter than the server's receipt retention).
  Expired and cutoff-refused edits are kept for repair instead of being sent
  (DATA-171). With an adapter that stores `changelogUpdate` durably (the IndexedDB
  adapter does) these outcomes survive a restart; the memory adapter and
  adapters without `changelogUpdate` lose them with the process.
- The outbox keeps dependent edits behind repair work; pending changes, deferred
  writes and queries before a repair are reported consistently.
- Breaking: `switchContext` to a different namespace needs separate storage for
  each namespace (for IndexedDB, a different database name). Reusing the same
  storage adapter now fails with `DFQL_INVALID` and the client stays in the
  previous namespace (DATA-171).
