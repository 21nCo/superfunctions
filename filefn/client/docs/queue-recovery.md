# Offline queue recovery

FILE-86 supplies the internal record writer and readers for the partition metadata and entry journals. The storage slice must use this protocol under the same exclusive partition lock for recovery and writes. Verify the principal fence immediately before each commit.

## Commit protocol

Write each metadata or journal record as one SHA-256 checksum line followed by its exact UTF-8 JSON payload. Verify the checksum before parsing and check the record version, partition binding and schema before use. The writer replaces the whole file via a temporary copy, syncing the copy before atomic rename on filesystems that expose those operations. OPFS uses the existing `createWritable` and fenced `close` for atomic replacement on browser-process interruption. The web API exposes no fsync guarantee for that stream. [File System Standard](https://fs.spec.whatwg.org/#dom-filesystemfilehandle-createwritable)

Before creating any files for a generation, commit its incremented high-water mark in the partition metadata. Keep that mark after cancellation, removal and reclamation. Commit the tombstone and migration history before removing a journal that carries them. Never expose or dispatch a generation before its journal and reservation are committed.

On first staging for an entry, reserve its generation and record its storage key in a single pending-first-save field in that same metadata write. Only set this field for a key with no committed journal. Write the data and journal, then clear the field in a metadata commit before returning or exposing the entry. On restart, a missing or zero-byte journal for that exact pending key means the first save did not commit. Keep the reservation, and clear the field only after removing any scratch data. If the journal is intact, validate its key, reserved generation, staged state and referenced data before completing the commit. Fail closed on any other damage. Resolve this field before starting another first save or reserving another generation.

Only storage that can establish an unused partition may initialize missing or empty metadata. Commit initial metadata and an independent initialization marker before reserving the first generation. Even after the last entry is removed, keep the marker. Missing or empty metadata with that marker or other partition history is a storage error. Metadata with a bad checksum is always a storage error.

## Recovery invariants

- The next allocation exceeds the committed counter and every safe generation number readable in verified partition metadata or validated journals, including cancelled journals. Collect tombstone generation evidence from the outer record, entry and holds before checking snapshot validity. A damaged timestamp or hold cannot erase a reserved number. Preserve a valid tombstone ahead of the counter and raise the counter. Reject an unreadable tombstone list or a row without a safe generation in either its outer record or its entry, since these can hide unbounded history. Reject conflicting validated owners and an exhausted counter. Never invent a margin.
- Keep migration marks, revision and epoch, and all valid tombstones when a framed metadata record contains an invalid tombstone. An invalid snapshot cannot settle a waiter. Keep valid siblings and leave the source intact on a storage error.
- Ordinary missing, empty, truncated, foreign and malformed journals fail closed. Only the exact pending first-save key can represent an unfinished first write. Validate holds against the journal generation and operation with admission absent or true. Validate published snapshot holds against their generation and validate stored replay scope with the transport contract before permitting replay. An unreadable or unsupported record must produce a storage error before exposure, replay, allocation or cleanup.

Test each interruption boundary, checksum rejection before JSON validation, and the metadata and journal cases above. The seeded corruption test must check both the preserved valid state and the high-water mark, or confirm that recovery refused the partition.

The runtime integration of this protocol belongs in the subsequent storage and staging slices. Hardware power-loss durability, restoration after site-data eviction or arbitrary multi-file loss, and tools for repairing an unreadable partition are follow-up work. The older standalone OPFS upload store keeps its existing format.
