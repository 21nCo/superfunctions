import type { QueueSqlDialect } from './sql-client.js';
import { QueueError } from './validation.js';

export const DEFAULT_QUEUE_JOBS_TABLE = 'queue_jobs';

const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/;

export function quoteQueueTableName(tableName: string): string {
  if (typeof tableName !== 'string' || !TABLE_NAME_RE.test(tableName)) {
    throw new QueueError('FLOWFN_QUEUE_TABLE_NAME_INVALID');
  }
  return `"${tableName}"`;
}

/**
 * DDL for the jobs table, one statement per entry, safe to re-run.
 *
 * Times are epoch milliseconds. `id` never repeats (AUTOINCREMENT / identity),
 * so a stale id cannot address a later job. The partial unique index makes a
 * `dedupe_key` unique only among pending and leased jobs. `delivery_id` is
 * null only for jobs enqueued before 0.3, until the adapter gives them one.
 *
 * On Postgres the statements also add `delivery_id` to a table created by 0.2.
 * SQLite has no `ADD COLUMN IF NOT EXISTS`, so there an existing table needs
 * `DatabaseQueueAdapter.migrate()` or `queueDeliveryIdMigrationSql`.
 */
export function queueJobsMigrationStatements(
  dialect: QueueSqlDialect,
  tableName: string = DEFAULT_QUEUE_JOBS_TABLE
): string[] {
  const table = quoteQueueTableName(tableName);
  const index = (suffix: string) => `"${tableName}_${suffix}"`;
  const id =
    dialect === 'postgres'
      ? 'id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY'
      : 'id INTEGER PRIMARY KEY AUTOINCREMENT';
  const payload = dialect === 'postgres' ? 'payload JSON NOT NULL' : 'payload TEXT NOT NULL';
  const time = dialect === 'postgres' ? 'BIGINT' : 'INTEGER';

  return [
    `CREATE TABLE IF NOT EXISTS ${table} (
  ${id},
  queue TEXT NOT NULL,
  ${payload},
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'dead')),
  attempt INTEGER NOT NULL DEFAULT 0,
  available_at ${time} NOT NULL,
  lease_until ${time},
  dedupe_key TEXT,
  last_error TEXT,
  created_at ${time} NOT NULL,
  updated_at ${time} NOT NULL,
  delivery_id TEXT
)`,
    ...(dialect === 'postgres' ? [queueDeliveryIdMigrationStatement(dialect, tableName)] : []),
    `CREATE INDEX IF NOT EXISTS ${index('available_idx')} ON ${table} (queue, state, available_at, id)`,
    `CREATE INDEX IF NOT EXISTS ${index('lease_idx')} ON ${table} (queue, state, lease_until)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${index('dedupe_idx')} ON ${table} (queue, dedupe_key) WHERE dedupe_key IS NOT NULL AND state IN ('pending', 'leased')`,
  ];
}

/**
 * Adds `delivery_id` to a jobs table created by 0.2. Safe to re-run on
 * Postgres; on SQLite it fails when the column already exists.
 */
export function queueDeliveryIdMigrationStatement(dialect: QueueSqlDialect, tableName: string): string {
  const ifNotExists = dialect === 'postgres' ? 'IF NOT EXISTS ' : '';
  return `ALTER TABLE ${quoteQueueTableName(tableName)} ADD COLUMN ${ifNotExists}delivery_id TEXT`;
}

/** The 0.2 to 0.3 upgrade as a SQL script, matching the shipped `0002_queue_delivery_id.sql` files. */
export function queueDeliveryIdMigrationSql(
  dialect: QueueSqlDialect,
  tableName: string = DEFAULT_QUEUE_JOBS_TABLE
): string {
  return `${queueDeliveryIdMigrationStatement(dialect, tableName)};\n`;
}

/** The DDL for a new jobs table as one SQL script; equivalent to the files shipped under `migrations/`, in order. */
export function queueJobsMigrationSql(dialect: QueueSqlDialect, tableName: string = DEFAULT_QUEUE_JOBS_TABLE): string {
  return `${queueJobsMigrationStatements(dialect, tableName).join(';\n\n')};\n`;
}
