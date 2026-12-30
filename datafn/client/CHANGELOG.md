# Changelog

## Unreleased

### Fixed

- Queries against the local copy include a row without a stored tree path under
  its readable parent in `children.*` and `children.**`. Deleting a parent
  refreshes inherited inactivity for rows linked to it (DATA-192).

## 0.3.1

### Added

- `@datafn/client/testing`, a new entry point for app tests. `expectRequests`
  runs a flow, counts its DataFn requests and session checks through a wrapped
  `fetch` or a browser page, and fails with the list of requests when there are
  more than `max`. `eachStorageMode` runs a unit-test flow without storage and
  with a local copy and shows both counts. `writeRequestCounts` adds the counts
  to a JSON report that test workers can share. The main entry does not load it
  (DATA-222).
- `IndexedDbStorageAdapter.probeNamespace(baseDbName, namespace)` tells whether
  the database of a namespace already exists, without opening or creating it. It
  returns `"present"`, `"absent"`, or `"unsupported"` when the host cannot list
  its databases (DATA-66).
- Table, relation and batch query signals accept `cache.staleTimeMs`, with a
  client default at `signals.staleTimeMs`. A returning reader can use the last
  successful result within that time. A local write through this client ends
  that freshness window from the moment it is called, as do discarding a held
  offline edit, account changes and timezone changes that affect the query.
  A KV write with a delay (`debounceMs`) counts when it is sent.
  With a `temporal.timezoneResolver`, a query that groups by the user's timezone
  re-reads on every return. Changes made on another device may stay hidden until
  the time passes, even after sync stores them. A value of 0 keeps the existing
  return behavior (DATA-219).

### Changed

- After a change of account (a `switchContext()` with another namespace), live
  queries no longer give out rows of the account before. While the first read of
  the new account runs, `get()` gives `undefined` and `loading` is `true`; open
  subscribers are called with `undefined`. This covers table, relation, KV, count
  and records-by-id signals, and signals made with `mapSignal` and
  `combineSignals`. Subscribers must accept `undefined`. A relation signal starts
  its first read when it is made, as a table signal does. Update when your app
  changes accounts without a reload; an app with Svelte stores updates
  `@datafn/svelte` as well.
- An open live query with a day, week, month or year in the user's timezone now
  follows that timezone. When a change of timezone is recorded or synced, after a
  `switchContext()`, or when a view opens after the device has moved, a live
  query whose dates now count in another timezone lets go of its rows and reads
  again. Its subscribers stay and are called with `undefined` until the new rows
  are there. In a grouping cut from the local copy, groups from before the first
  recorded timezone change follow the device. A grouping that the server cuts
  uses UTC there, and it uses UTC throughout when its clause names no timezone
  itself, even when the `temporal` setting says `"user"`. A week sent to the
  server names `weekStartsOn` from the `temporal` setting unless the clause has
  its own (DATA-266). Four cases are not covered yet; in each of them the right
  rows or groups follow with the next answer of the server:
  - A grouping in the user's timezone that only the server answers keeps its old
    groups after a synced change of timezone, until it next reads from the server,
    when the client has not read the timezone changes before.
  - After a `switchContext()` that keeps the namespace, a subscriber that is called
    with `undefined` and at that moment calls `get()` on another live query can
    still get the old rows of that one.
  - After such a switch, when the timezone changes cannot be loaded, the
    subscribers of a grouping that only the server answers get `undefined`, then
    the old groups once more, and then the new groups.
  - After such a switch to the same timezone, while storage does not have the
    timezone changes yet, a grouping that only the server answers gives `undefined`
    until the new groups arrive, although it could keep the old ones.
- When no storage is configured, a standalone KV merge or a debounced batch
  of merges sends the save without reading the value first. The server now
  validates partial KV saves. A direct partial KV save into stored text, a
  number, or a list returns `DFQL_INVALID` at `value`, including requests from
  programs that do not use the DataFn client. Update `@datafn/server` before or
  together with `@datafn/client`. An older server replaces stored text, a number,
  or a list with the patch (DATA-212).

### Fixed

- Remote `client.search()` returns `{ results }` directly. Server errors reject
  with their DataFn code and message (DATA-28).

## 0.3.0

### Added

- A remote query or search the server refuses with a rate limit (HTTP 429) now
  waits for the server's `Retry-After` and is sent again, up to 3 times and 65
  seconds in total, instead of failing at once. A signal stays `loading` or
  `refreshing` meanwhile. Configure it with `sync.readRateLimitRetry`, which takes
  the same fields as `sync.cloneRateLimitRetry`; `maxRetries: 0` restores the
  earlier behaviour (DATA-216).

### Changed

- A signal keeps its own copy of the query it was created with. Changing the
  query's filters or lists afterwards no longer changes what the signal reads
  next (DATA-216).
- Depends on `@datafn/core` 0.3.0, the version `@datafn/server` and
  `@datafn/svelte` already use, instead of 0.2.0. An app that installs the client
  next to them now gets one copy of the core and one set of schema types, not
  two. Nothing the client uses changed between the two versions (0.3.0 only adds
  the commit-event entries to the namespace storage manifest), so clone, pull,
  push and cursor recovery behave as before.

## 0.2.3

Patch release of `@datafn/client` only.

### Fixed

- Key-value calls stay with the client they were made on.
- `kv.getOrSeed` now rejects when its save is refused; before, it returned the default as if it had been saved.

## 0.2.1

Patch release of `@datafn/client` only; `@datafn/server` stays at 0.10.0.

### Fixed

- An offline edit that was never sent is no longer dropped because of its age.
  0.2.0 expired an edit 12 hours after it was written, so an edit made offline
  and sent after a longer gap was replaced by the server's copy without ever being
  sent. Age now only expires an edit that was sent at least once and whose outcome
  is unknown, counted from that first send; an edit never sent is kept and sent
  when the client is online (DATA-189). Each journal entry records `sentAt` for
  this. Adapters without `changelogUpdate` cannot store it across a restart and
  keep expiring by queued age.
- An entry queued by 0.2.0 or earlier has no `sentAt`. If it is younger than
  `sync.pushMaxAgeMs` (counted from when it was queued) it is sent; if it is older
  it is held instead of being sent or dropped, because a resend could apply twice
  once the server's receipt has expired. Held edits show in `getStatus().needsReview` and are settled with
  `client.sync.listHeldEdits()` and `client.sync.resolveHeldEdits("send" | "discard")`.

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
