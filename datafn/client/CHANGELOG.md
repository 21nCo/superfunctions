# Changelog

## 0.2.0

Pairs with `@datafn/server` 0.10.0.

### Added

- Offline repair. A queued edit that the server refused, or that was not sent
  within the retry window, is repaired: the client reads the affected records,
  their related records and the records a local delete cascaded into from the
  server at stable positions, replaces the local rows, replays the edits still
  waiting to be sent in queue order, and then updates the search index. A read
  that spans a server change, or a local write, pull, clone or clear that
  changes what it replaces, is discarded and retried. See `OFFLINE-REPAIR.md`
  (DATA-171, DATA-174).

### Changed

- Automatic offline retries stop after 12 hours by default
  (`sync.pushMaxAgeMs`); expired and cutoff-refused edits are kept for repair
  instead of being sent (DATA-171).
- The outbox keeps dependent edits behind repair work and persists push
  outcomes; pending changes, deferred writes and queries before a repair are
  reported consistently.
