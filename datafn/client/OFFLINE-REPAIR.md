# Offline push and repair

## Outbox states

An outbox entry becomes settled when the server confirms its outcome. Applied
entries stay settled even if an earlier queue entry prevents prefix deletion.
Expired and cutoff-refused entries become repair work: they are never sent, and
only their local effect remains to be repaired. IndexedDB records both outcomes
before callbacks run, so a restart cannot resend settled entries or replay
their optimistic state. A custom adapter without `changelogUpdate` keeps these
marks in memory only. Expiry is derived again from the queued time after a
restart, so for an entry that is past its deadline such an adapter still ends
with the entry repaired and never sent. A cutoff refusal of an entry that is
not yet past its deadline is not recorded, and after a restart that entry can
be sent again.

Age is measured from the queued timestamp and checked just before every default
HTTP fetch, including authorization and routing retries. Pushes select fresh
entries past repair work. Retryable failures have their own backoff, and later
edits can bypass them when they touch independent records. After a backoff pass
finds nothing to send, the regular push interval resumes.

An edit waits behind repair work it depends on: a write to the same record, a
reference to it, a foreign key that points at it, and a delete of a record that
an unsent edit detached from (`unlinks`) or removed through a local cascade
(`cascades`). Both lists are recorded when the edit is written. A merge uses a
creation default only when it will create its row, and a foreign key counts
only for the resources its relation points at.

## Repair

Repair has its own retry timer and never holds a storage lock while it reads.

1. Read. Repair reads the repaired records and the records connected to them
   through relations (both ends, plus cascade dependents removed by an
   optimistic delete) one page at a time. Each page reports the server position
   of its table. A page at another position, or a different position when the
   read ends, discards the read.
2. Apply. Under the write lock, repair checks that the outbox and the affected
   rows are as they were when the read began. A change to the entries or rows
   the repair replaces, a cursor move from a pull or clone, or a clear in
   between discards the read. A write anywhere in a related table counts; a
   write to a resource that is not related does not.
   Otherwise it replaces the rows and join rows with the server's.
3. Replay. Repair then replays the edits still waiting to be sent, in queue
   order. It never replays a repaired edit, an edit the server has confirmed or
   an edit that is still being staged. An edit written for an older schema
   version is dropped and reported through `mutation_rejected`.
4. Finish. The repaired entries are settled and removed. Search indexes are
   updated afterwards, outside every lock. A failure marks that resource's
   index incomplete.

Pulls and clones apply their rows under the same write lock, so they cannot
interleave with the apply step. A failed read keeps the repair entries and
retries on a timer, then on every later push pass, reconnect and restart.

## Local writes

Optimistic writes and their journal entries share the write lock. An entry
stays unsendable (`staging`) until its optimistic record is committed, also
when a storage wrapper binds the journal update to the live adapter. A write
that fails locally and leaves a settled `staging` entry keeps its identity and
original deadline, so a retry under the same mutation ID rejoins the queue with
that deadline. The entry is kept only on adapters that can prune settled
entries individually, and for 30 days past the original deadline; after that,
or when the adapter rolls the failure back completely (journal row included),
no entry is left and a retry starts a new deadline. A write that changed the live adapter before it failed becomes
repair work, and a retry under its ID reports a conflict until the repair is
done. A clear drops debounced edits that wait to publish, and a late reply for
an entry sent before the clear settles nothing.

IndexedDB uses Web Locks when available and a per-database transaction lock
otherwise.

## Known limits

- A merge records whether it created its record when it was written, and a merge into a row that already exists locally does not wait for the repair of the parent its creation default names. A locally imported row that was never uploaded exists locally and not on the server. So when an insert of that parent expired, and a fresh insert of the same parent was queued after it, a merge into such an imported row is sent first. The server, which has no copy of the row, applies the default, and a database that enforces the foreign key rejects the merge, which the client then settles. Rows that came through a clone or pull are not affected.
- Applying a repair writes the server's rows, replays the waiting edits and settles the entries as separate storage writes. A storage failure in between leaves the entries pending and the repair runs again.
