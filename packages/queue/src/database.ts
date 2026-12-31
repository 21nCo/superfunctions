import {
  DEFAULT_QUEUE_JOBS_TABLE,
  queueDeliveryIdMigrationStatement,
  queueJobsMigrationStatements,
  quoteQueueTableName,
} from './migrations.js';
import type { QueueRawSqlSource, QueueSqlClient, QueueSqlValue } from './sql-client.js';
import type {
  ClaimOptions,
  ClaimedJob,
  EnqueueOptions,
  EnqueueResult,
  FailOptions,
  LeaseFence,
  QueueAdapter,
  QueueJob,
  QueueJobState,
} from './types.js';
import {
  QueueError,
  normalizeEnqueueOptions,
  normalizeFailOptions,
  normalizeFence,
  normalizeJobId,
  normalizeLeaseMs,
  normalizeLimit,
  normalizeQueueName,
  readClock,
} from './validation.js';

interface DatabaseQueueAdapterBaseOptions {
  /** Defaults to `queue_jobs`. */
  tableName?: string;
  /**
   * Clock in epoch milliseconds, defaults to `Date.now`. Leases are compared
   * against this clock, so processes sharing a table need synchronized clocks
   * and leases longer than their skew.
   */
  now?: () => number;
}

export type DatabaseQueueAdapterOptions = DatabaseQueueAdapterBaseOptions &
  (
    | {
        /**
         * A `@superfunctions/db` SQL adapter (`drizzleAdapter` or `kyselyAdapter`
         * on SQLite, D1 or Postgres). Statements run through its `rawSql`.
         */
        db: QueueRawSqlSource;
        client?: never;
      }
    | {
        /** A driver client from `createSqliteQueueClient`, `createD1QueueClient` or `createPostgresQueueClient`. */
        client: QueueSqlClient;
        db?: never;
      }
  );

function resolveClient(options: DatabaseQueueAdapterOptions): QueueSqlClient {
  if (options?.db !== undefined) {
    const rawSql = options.db?.rawSql;
    if (!rawSql) {
      throw new QueueError('FLOWFN_QUEUE_RAW_SQL_UNAVAILABLE');
    }
    if (rawSql.dialect !== 'sqlite' && rawSql.dialect !== 'postgres') {
      throw new QueueError('FLOWFN_QUEUE_DIALECT_INVALID');
    }
    return rawSql as QueueSqlClient;
  }
  const client = options?.client;
  if (client?.dialect !== 'sqlite' && client?.dialect !== 'postgres') {
    throw new QueueError('FLOWFN_QUEUE_DIALECT_INVALID');
  }
  return client;
}

interface Statements {
  insert: string;
  findDeduped: string;
  identifyDeduped: string;
  identifyJob: string;
  claim: string;
  ack: string;
  ackFenced: string;
  retry: string;
  retryFenced: string;
  deadLetter: string;
  deadLetterFenced: string;
  extend: string;
  extendFenced: string;
  peek: string;
  size: string;
}

const LIVE_STATES = "state IN ('pending', 'leased')";
const MAX_DEDUPE_ATTEMPTS = 3;
// The alias is one word so that a client that renames result columns, such as
// Kysely's CamelCasePlugin, leaves it alone.
const DELIVERY_ID = 'delivery_id AS delivery';

function buildStatements(client: QueueSqlClient, table: string): Statements {
  const postgres = client.dialect === 'postgres';
  const payload = postgres ? 'payload::text AS payload' : 'payload';
  const columns = `id, queue, ${payload}, state, attempt, available_at, lease_until, dedupe_key, last_error, created_at, updated_at, ${DELIVERY_ID}`;
  const leased = (fenced: boolean) => `id = ? AND state = 'leased'${fenced ? ' AND attempt = ?' : ''} RETURNING id`;

  return {
    insert:
      `INSERT INTO ${table} (queue, payload, state, attempt, available_at, dedupe_key, created_at, updated_at, delivery_id) ` +
      `VALUES (?, ?, 'pending', 0, ?, ?, ?, ?, ?) ` +
      `ON CONFLICT (queue, dedupe_key) WHERE dedupe_key IS NOT NULL AND ${LIVE_STATES} DO NOTHING RETURNING id`,
    findDeduped: `SELECT id, ${DELIVERY_ID} FROM ${table} WHERE queue = ? AND dedupe_key = ? AND ${LIVE_STATES}`,
    // These two give a job enqueued before 0.3 its delivery id when it is
    // looked up before its first claim. COALESCE keeps a value stored
    // concurrently, and RETURNING takes the id and the job from the same row.
    identifyDeduped:
      `UPDATE ${table} SET delivery_id = COALESCE(delivery_id, ?) ` +
      `WHERE queue = ? AND dedupe_key = ? AND ${LIVE_STATES} RETURNING id, ${DELIVERY_ID}`,
    identifyJob:
      `UPDATE ${table} SET delivery_id = COALESCE(delivery_id, ?) ` +
      `WHERE id = ? AND queue = ? AND ${LIVE_STATES} RETURNING ${columns}`,
    // One statement: the subquery picks the next claimable job and the UPDATE
    // leases it, so two claimers can never lease the same row. Postgres skips
    // rows another transaction has locked instead of waiting on them; SQLite
    // runs the whole statement under its single writer lock. A job enqueued
    // before 0.3 has no delivery id, so its first claim stores one.
    claim:
      `UPDATE ${table} SET state = 'leased', attempt = attempt + 1, lease_until = ?, updated_at = ?, ` +
      `delivery_id = COALESCE(delivery_id, ?) ` +
      `WHERE id = (SELECT id FROM ${table} WHERE queue = ? AND ` +
      `((state = 'pending' AND available_at <= ?) OR (state = 'leased' AND lease_until <= ?)) ` +
      `ORDER BY available_at, id LIMIT 1${postgres ? ' FOR UPDATE SKIP LOCKED' : ''}) ` +
      `RETURNING id, ${payload}, attempt, ${DELIVERY_ID}`,
    ack: `DELETE FROM ${table} WHERE ${leased(false)}`,
    ackFenced: `DELETE FROM ${table} WHERE ${leased(true)}`,
    retry: `UPDATE ${table} SET state = 'pending', available_at = ?, lease_until = NULL, last_error = ?, updated_at = ? WHERE ${leased(false)}`,
    retryFenced: `UPDATE ${table} SET state = 'pending', available_at = ?, lease_until = NULL, last_error = ?, updated_at = ? WHERE ${leased(true)}`,
    deadLetter: `UPDATE ${table} SET state = 'dead', lease_until = NULL, last_error = ?, updated_at = ? WHERE ${leased(false)}`,
    deadLetterFenced: `UPDATE ${table} SET state = 'dead', lease_until = NULL, last_error = ?, updated_at = ? WHERE ${leased(true)}`,
    extend: `UPDATE ${table} SET lease_until = ?, updated_at = ? WHERE ${leased(false)}`,
    extendFenced: `UPDATE ${table} SET lease_until = ?, updated_at = ? WHERE ${leased(true)}`,
    peek: `SELECT ${columns} FROM ${table} WHERE queue = ? AND ${LIVE_STATES} ORDER BY available_at, id LIMIT ?`,
    size: `SELECT COUNT(*) AS count FROM ${table} WHERE queue = ? AND ${LIVE_STATES}`,
  };
}

function toNumber(value: unknown): number {
  const result = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(result)) {
    throw new QueueError('FLOWFN_QUEUE_ROW_INVALID');
  }
  return result;
}

function toNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : toNumber(value);
}

function parsePayload<TPayload>(value: unknown): TPayload {
  if (typeof value !== 'string') {
    throw new QueueError('FLOWFN_QUEUE_ROW_INVALID');
  }
  return JSON.parse(value) as TPayload;
}

function parseDeliveryId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new QueueError('FLOWFN_QUEUE_ROW_INVALID');
  }
  return value;
}

function serializePayload(payload: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw new QueueError('FLOWFN_QUEUE_PAYLOAD_INVALID');
  }
  if (serialized === undefined) {
    throw new QueueError('FLOWFN_QUEUE_PAYLOAD_INVALID');
  }
  return serialized;
}

/**
 * Durable queue on a SQL table, for SQLite (>= 3.35), D1 and Postgres, run
 * through a `@superfunctions/db` SQL adapter or a driver client. Create the table with `migrate()` or the shipped migration files
 * before use. Payloads are stored as JSON, so they must be JSON-serializable
 * and are returned as their JSON round trip.
 */
export class DatabaseQueueAdapter<TPayload> implements QueueAdapter<TPayload> {
  private readonly client: QueueSqlClient;
  private readonly tableName: string;
  private readonly statements: Statements;
  private readonly now: () => number;

  constructor(options: DatabaseQueueAdapterOptions) {
    this.client = resolveClient(options);
    this.tableName = options.tableName ?? DEFAULT_QUEUE_JOBS_TABLE;
    this.statements = buildStatements(this.client, quoteQueueTableName(this.tableName));
    this.now = options.now ?? Date.now;
  }

  /** Creates the jobs table and its indexes if they do not exist, and upgrades a table created by 0.2. Safe to re-run. */
  async migrate(): Promise<void> {
    for (const statement of queueJobsMigrationStatements(this.client.dialect, this.tableName)) {
      await this.client.execute(statement, []);
    }
    if (this.client.dialect === 'sqlite' && !(await this.hasDeliveryIdColumn())) {
      try {
        await this.client.execute(queueDeliveryIdMigrationStatement('sqlite', this.tableName), []);
      } catch (error) {
        // Another process may have added the column since the check.
        if (!(await this.hasDeliveryIdColumn())) {
          throw error;
        }
      }
    }
  }

  async enqueue(queueName: string, payload: TPayload, options?: EnqueueOptions): Promise<EnqueueResult> {
    const queue = normalizeQueueName(queueName);
    const { delayMs, dedupeKey } = normalizeEnqueueOptions(options);
    const serialized = serializePayload(payload);

    // A conflicting live job can be acked between the insert and the lookup;
    // the next insert then succeeds, so a few rounds always settle.
    for (let round = 0; round < MAX_DEDUPE_ATTEMPTS; round += 1) {
      const now = readClock(this.now);
      const deliveryId = globalThis.crypto.randomUUID();
      const inserted = await this.query(this.statements.insert, [
        queue,
        serialized,
        now + delayMs,
        dedupeKey,
        now,
        now,
        deliveryId,
      ]);
      if (inserted.length > 0) {
        return { id: String(inserted[0].id), deliveryId, deduplicated: false };
      }
      if (dedupeKey === null) {
        break;
      }
      let existing = await this.query(this.statements.findDeduped, [queue, dedupeKey]);
      if (existing.length > 0 && existing[0].delivery === null) {
        existing = await this.query(this.statements.identifyDeduped, [
          globalThis.crypto.randomUUID(),
          queue,
          dedupeKey,
        ]);
      }
      if (existing.length > 0) {
        return { id: String(existing[0].id), deliveryId: parseDeliveryId(existing[0].delivery), deduplicated: true };
      }
    }
    throw new QueueError('FLOWFN_QUEUE_ENQUEUE_CONFLICT');
  }

  async claim(queueName: string, options: ClaimOptions): Promise<ClaimedJob<TPayload> | null> {
    const queue = normalizeQueueName(queueName);
    const leaseMs = normalizeLeaseMs(options?.leaseMs);
    const now = readClock(this.now);
    const rows = await this.query(this.statements.claim, [
      now + leaseMs,
      now,
      globalThis.crypto.randomUUID(),
      queue,
      now,
      now,
    ]);
    if (rows.length === 0) {
      return null;
    }
    const row = rows[0];
    return {
      id: String(row.id),
      deliveryId: parseDeliveryId(row.delivery),
      payload: parsePayload<TPayload>(row.payload),
      attempt: toNumber(row.attempt),
    };
  }

  async ack(id: string, fence?: LeaseFence): Promise<void> {
    const jobId = normalizeJobId(id);
    const attempt = normalizeFence(fence);
    await this.requireLeasedChange(
      attempt === null ? this.statements.ack : this.statements.ackFenced,
      [],
      jobId,
      attempt
    );
  }

  async fail(id: string, options: FailOptions): Promise<void> {
    const normalized = normalizeFailOptions(options);
    const jobId = normalizeJobId(id);
    const now = readClock(this.now);
    if (normalized.kind === 'dead') {
      await this.requireLeasedChange(
        normalized.attempt === null ? this.statements.deadLetter : this.statements.deadLetterFenced,
        [normalized.reason, now],
        jobId,
        normalized.attempt
      );
      return;
    }
    await this.requireLeasedChange(
      normalized.attempt === null ? this.statements.retry : this.statements.retryFenced,
      [normalized.retryAt, normalized.reason, now],
      jobId,
      normalized.attempt
    );
  }

  async extendLease(id: string, leaseMs: number, fence?: LeaseFence): Promise<void> {
    const normalizedLeaseMs = normalizeLeaseMs(leaseMs);
    const jobId = normalizeJobId(id);
    const attempt = normalizeFence(fence);
    const now = readClock(this.now);
    await this.requireLeasedChange(
      attempt === null ? this.statements.extend : this.statements.extendFenced,
      [now + normalizedLeaseMs, now],
      jobId,
      attempt
    );
  }

  async peek(queueName: string, limit: number): Promise<QueueJob<TPayload>[]> {
    const queue = normalizeQueueName(queueName);
    const normalizedLimit = normalizeLimit(limit);
    if (normalizedLimit === 0) {
      return [];
    }
    const rows: Record<string, unknown>[] = [];
    for (const row of await this.query(this.statements.peek, [queue, normalizedLimit])) {
      if (row.delivery !== null) {
        rows.push(row);
        continue;
      }
      // Nothing comes back when the job was acked or dead-lettered since the read.
      rows.push(
        ...(await this.query(this.statements.identifyJob, [
          globalThis.crypto.randomUUID(),
          toNumber(row.id),
          queue,
        ]))
      );
    }
    const jobs = rows.map((row) => {
      const leaseUntil = toNullableNumber(row.lease_until);
      return {
        id: String(row.id),
        deliveryId: parseDeliveryId(row.delivery),
        queue: String(row.queue),
        payload: parsePayload<TPayload>(row.payload),
        state: row.state as QueueJobState,
        attempt: toNumber(row.attempt),
        availableAt: new Date(toNumber(row.available_at)),
        leaseUntil: leaseUntil === null ? null : new Date(leaseUntil),
        dedupeKey: (row.dedupe_key as string | null) ?? null,
        lastError: (row.last_error as string | null) ?? null,
        createdAt: new Date(toNumber(row.created_at)),
        updatedAt: new Date(toNumber(row.updated_at)),
      };
    });
    // A 0.2 job retried since the read comes back with its new availableAt.
    return jobs.sort((a, b) => a.availableAt.getTime() - b.availableAt.getTime() || Number(a.id) - Number(b.id));
  }

  async size(queueName: string): Promise<number> {
    const queue = normalizeQueueName(queueName);
    const rows = await this.query(this.statements.size, [queue]);
    return toNumber(rows[0]?.count ?? 0);
  }

  private async query(sql: string, params: readonly QueueSqlValue[]): Promise<Record<string, unknown>[]> {
    try {
      return await this.client.query(sql, params);
    } catch (error) {
      if (error instanceof QueueError) throw error;
      const seen = new Set<Error>();
      for (let failure = error; failure instanceof Error && !seen.has(failure); failure = failure.cause) {
        seen.add(failure);
        const missingTable = this.client.dialect === 'postgres'
          ? 'code' in failure && failure.code === '42P01'
            && failure.message.match(/[\p{L}\p{N}_$]+/gu)?.includes(this.tableName)
          : /^(?:D1_ERROR: )?no such table: (?:(?:main|temp)\.)?(.+?)(?:: SQLITE_ERROR)?$/.exec(failure.message)?.[1] === this.tableName;
        if (missingTable) {
          const migration = this.tableName === DEFAULT_QUEUE_JOBS_TABLE
            ? 'the shipped SQL'
            : 'the SQL from queueJobsMigrationSql(dialect, tableName)';
          throw new QueueError(
            'FLOWFN_QUEUE_TABLE_MISSING',
            `Queue table "${this.tableName}" is missing. Run queue.migrate(), or apply ${migration}.`,
          );
        }
      }
      throw error;
    }
  }

  private async hasDeliveryIdColumn(): Promise<boolean> {
    const rows = await this.query("SELECT name FROM pragma_table_info(?) WHERE name = 'delivery_id'", [
      this.tableName,
    ]);
    return rows.length > 0;
  }

  private async requireLeasedChange(
    sql: string,
    values: QueueSqlValue[],
    jobId: number,
    attempt: number | null
  ): Promise<void> {
    const params = attempt === null ? [...values, jobId] : [...values, jobId, attempt];
    const rows = await this.query(sql, params);
    if (rows.length === 0) {
      throw new QueueError('FLOWFN_QUEUE_JOB_NOT_LEASED');
    }
  }
}
