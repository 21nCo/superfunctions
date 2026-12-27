# Changelog

## Unreleased

### Added

- A versioned sync envelope for records a caller may read only in part:
  `encodeRecordEnvelope`, `decodeRecordEnvelope`,
  `negotiatePartialRecordVersion` and their types. It tells an omitted field, a
  removed field and `null` apart, and refuses versions it does not know.
  `DatafnServerCapabilities` has an optional `partialRecords` list. No DataFn
  server sends the envelope yet, and existing sync responses are unchanged
  (DATA-87).
