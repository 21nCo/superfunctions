# Changelog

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
