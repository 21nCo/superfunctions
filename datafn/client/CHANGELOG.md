# Changelog

## 0.2.0

Pairs with `@datafn/server` 0.10.0. Repair of an edit that has related records needs the server's `strictPage` support, so deploy `@datafn/server` 0.10.0 before rolling out this client; against an older server such an edit stays queued.

### Added

- Offline repair. A queued edit that the server refused, or that was not sent
  within the retry window, is repaired: the client reads the affected records,
  their related records and the records a local delete cascaded into from the
  server at stable positions, replaces the local rows, replays the edits still
  waiting to be sent in queue order, and then updates the search index. A read
  that spans a server change, or a local write, pull, clone or clear that
  changes what it replaces, is discarded and retried. The design is in
  `datafn/client/OFFLINE-REPAIR.md` in the repository (DATA-171, DATA-174).

### Changed

- Automatic offline retries stop after 12 hours by default
  (`sync.pushMaxAgeMs`); expired and cutoff-refused edits are kept for repair
  instead of being sent (DATA-171).
- The outbox keeps dependent edits behind repair work and persists push
  outcomes; pending changes, deferred writes and queries before a repair are
  reported consistently.
- Breaking: `switchContext` to a different namespace needs separate storage for
  each namespace (for IndexedDB, a different database name). Reusing the same
  storage adapter now fails with `DFQL_INVALID` and the client stays in the
  previous namespace (DATA-171).
