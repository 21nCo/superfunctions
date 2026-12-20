# Offline outbox

The client bounds the age of automatically retried mutations. The default HTTP
transport checks the deadline immediately before every fetch, including auth and
route retries. A client with an idle queue wakes when its next entry expires.

The outbox keeps expired and cutoff-refused mutations as repair work. It
records successful outcomes even behind entries that still prevent prefix
deletion. IndexedDB persists both outcomes, so a restart skips those entries
when selecting sends. A repair entry holds back writes that depend on it.
The optimistic state may remain visible locally until it can be reconciled.

IndexedDB commits each optimistic record or join change and its journal entry
in one transaction. It uses Web Locks to coordinate outbox processing and
local writes across tabs, with a transaction lock where Web Locks are
unavailable. Debounced entries become eligible when the debounce ends. A
later edit starts a new entry when coalescing would carry its debounce past
the earlier entry's deadline. Independent records can still be sent while a
retryable mutation waits.
