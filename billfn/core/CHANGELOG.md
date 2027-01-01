# Changelog

These entries are for `@billfn/core` and for `billfn`, which re-exports it at the same version.

## 0.9.4

- The `@superfunctions/db` peer also accepts `^0.5.0` and `^0.6.0`, and the optional `@superfunctions/queue` peer also
  accepts `^0.3.0`. Every version accepted by 0.9.3 still works.
- BillFn itself behaves as in 0.9.3: the same API and options, the same schema version and the same tables.

### Upgrading from 0.9.3

- BillFn needs no change and no migration of its own.
- If you also move `@superfunctions/queue` from 0.2 to 0.3 and use its `DatabaseQueueAdapter`, upgrade the queue's own
  jobs table before you deploy: run the adapter's `migrate()`, or apply the queue package's
  `0002_queue_delivery_id.sql`. It adds one nullable column, `delivery_id`.
