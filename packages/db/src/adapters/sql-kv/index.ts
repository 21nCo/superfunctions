import { AdapterError, AdapterErrorCode } from '../../adapter/errors.js';
import type { AtomicKVStoreAdapter } from '../../adapter/types.js';

type SqlDialect = 'postgres' | 'sqlite';
type SqlParameter = string | number | null;
type SqlKVRow = { value?: string | null; updated?: '0' | '1' };

/** Executes one bound statement and returns its rows, or [] for statements without rows. */
export type SqlAtomicKVQuery = (sql: string, params: SqlParameter[]) => Promise<readonly SqlKVRow[]>;

export interface SqlAtomicKVStoreOptions {
  dialect: SqlDialect;
  query: SqlAtomicKVQuery;
}

export interface SqlAtomicKVStore extends AtomicKVStoreAdapter {
  compareAndSet: NonNullable<AtomicKVStoreAdapter['compareAndSet']>;
  incrIfAtMost: NonNullable<AtomicKVStoreAdapter['incrIfAtMost']>;
  /** Delete up to `limit` expired rows with a literal, case-sensitive key prefix. */
  sweepExpired(options: { prefix: string; limit: number }): Promise<number>;
}

export class SqlAtomicKVIncrementError extends AdapterError {
  override readonly name = 'SqlAtomicKVIncrementError';

  constructor(message: string) {
    super(AdapterErrorCode.INVALID_DATA, message);
  }
}

/** Apply the dialect's DDL to each database before constructing a store. */
export const SQL_ATOMIC_KV_DDL: Readonly<Record<SqlDialect, string>> = {
  postgres: `CREATE TABLE IF NOT EXISTS sf_kv (
  key TEXT COLLATE "C" PRIMARY KEY,
  value TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT,
  cas_applied INTEGER NOT NULL DEFAULT 1
)`,
  sqlite: `CREATE TABLE IF NOT EXISTS sf_kv (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER,
  cas_applied INTEGER NOT NULL DEFAULT 1
)`,
};

/** Optional additive migration for efficient expiry sweeps in either dialect. */
export const SQL_ATOMIC_KV_SWEEP_INDEX_DDL = `CREATE INDEX IF NOT EXISTS sf_kv_sweep_idx
  ON sf_kv (key, expires_at) WHERE expires_at IS NOT NULL`;

const clockSql: Record<SqlDialect, string> = {
  postgres: 'CAST(FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000) AS BIGINT)',
  sqlite: "CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)",
};

const MAX_SWEEP_LIMIT = 1000;

// C and BINARY sort UTF-8 in code point order. Increment the last scalar
// that can grow, dropping any trailing maximum scalars, to bound the prefix.
function prefixEnd(prefix: string): string | undefined {
  const characters = [...prefix];
  while (characters.length > 0) {
    const codePoint = characters.pop()!.codePointAt(0)!;
    if (codePoint < 0x10ffff) {
      return characters.join('') + String.fromCodePoint(codePoint === 0xd7ff ? 0xe000 : codePoint + 1);
    }
  }
  return undefined;
}

function ttlMilliseconds(ttlSeconds: number | undefined): number | null {
  if (ttlSeconds === undefined || ttlSeconds <= 0) return null;

  const milliseconds = Math.ceil(ttlSeconds * 1000);
  if (!Number.isSafeInteger(milliseconds)) {
    throw new RangeError('TTL must be a finite number of seconds in the safe millisecond range');
  }
  return milliseconds;
}

const counterDigits = `CASE WHEN SUBSTR(sf_kv.value, 1, 1) IN ('-', '+')
  THEN SUBSTR(sf_kv.value, 2) ELSE sf_kv.value END`;
const validCounter: Record<SqlDialect, string> = {
  postgres: "sf_kv.value ~ '^[+-]?[0-9]+$'",
  sqlite: `INSTR(sf_kv.value, CHAR(0)) = 0 AND (${counterDigits}) <> ''
    AND (${counterDigits}) NOT GLOB '*[^0-9]*'`,
};

/** Postgres and SQLite/D1 KV store with atomic writes. */
export function createSqlAtomicKVStore({ dialect, query }: SqlAtomicKVStoreOptions): SqlAtomicKVStore {
  function param(index: number): string {
    return dialect === 'postgres' ? `$${index}` : `?${index}`;
  }

  const now = clockSql[dialect];
  const ttl = `${now} + CAST(${param(3)} AS BIGINT)`;
  const alive = `(sf_kv.expires_at IS NULL OR sf_kv.expires_at > ${now})`;
  const expired = `expires_at <= ${now}`;
  const insert = `INSERT INTO sf_kv (key, value, expires_at) VALUES (${param(1)}, ${param(2)}, ${ttl})`;
  const encodingSql = dialect === 'postgres'
    ? "SELECT current_setting('server_encoding') AS value"
    : "SELECT hex(CAST('a' AS BLOB)) AS value";
  const utf8Encoding = dialect === 'postgres' ? 'UTF8' : '61';
  let usesUtf8: boolean | undefined;

  // RETURNING on Postgres 16 and SQLite sees the written row. Remember the
  // predicate in that row so a conflict can return both its result and the
  // current value, including when another writer inserted after our snapshot.
  const insertIfAbsent = `${insert}
    ON CONFLICT (key) DO UPDATE SET
      cas_applied = CASE WHEN ${alive} THEN 0 ELSE 1 END,
      value = CASE WHEN ${alive} THEN sf_kv.value ELSE excluded.value END,
      expires_at = CASE WHEN ${alive} THEN sf_kv.expires_at ELSE excluded.expires_at END
    RETURNING CAST(cas_applied AS TEXT) AS updated, value`;

  const matches = `${alive} AND sf_kv.value = ${param(4)}`;
  const replaceIfMatch = `UPDATE sf_kv SET
    cas_applied = CASE WHEN ${matches} THEN 1 ELSE 0 END,
    value = CASE WHEN ${matches} THEN ${param(2)} ELSE sf_kv.value END,
    expires_at = CASE WHEN ${matches} THEN ${ttl} ELSE sf_kv.expires_at END
    WHERE key = ${param(1)} AND ${alive}
    RETURNING CAST(cas_applied AS TEXT) AS updated, value`;

  // SQLite casts malformed text and saturates overflowing integers. Prove the
  // syntax and bound the significant digits before casting on either engine.
  const amount = `CAST(${param(2)} AS BIGINT)`;
  const current = `CASE
    WHEN NOT ${alive} THEN 0
    WHEN ${validCounter[dialect]} AND LENGTH(LTRIM((${counterDigits}), '0')) <= 16
      THEN CAST(sf_kv.value AS BIGINT)
    ELSE NULL END`;
  const next = `((${current}) + ${amount})`;
  const safeRange = `BETWEEN ${Number.MIN_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}`;
  const increment = `INSERT INTO sf_kv (key, value, expires_at)
    VALUES (${param(1)}, CAST(${amount} AS TEXT), ${ttl})
    ON CONFLICT (key) DO UPDATE SET value = CAST(${next} AS TEXT), expires_at = excluded.expires_at
      WHERE (${current}) ${safeRange} AND ${next} ${safeRange}
    RETURNING value`;

  // The conflict clause locks the row and reads its latest version, so the test
  // and the charge are one step. A refused charge writes the row back unchanged
  // and returns its total. An unusable count matches nothing and returns no row.
  const usable = `(${current}) BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}`;
  const fits = `(${current}) <= CAST(${param(4)} AS BIGINT) - ${amount}`;
  const incrementIfAtMost = `INSERT INTO sf_kv (key, value, expires_at)
    VALUES (${param(1)}, CAST(${amount} AS TEXT), ${ttl})
    ON CONFLICT (key) DO UPDATE SET
      cas_applied = CASE WHEN ${fits} THEN 1 ELSE 0 END,
      value = CASE WHEN ${fits} THEN CAST(${next} AS TEXT) ELSE sf_kv.value END,
      expires_at = CASE WHEN ${fits} THEN excluded.expires_at ELSE sf_kv.expires_at END
      WHERE ${usable}
    RETURNING CAST(cas_applied AS TEXT) AS updated, value`;
  const readCounter = `SELECT CASE WHEN ${usable} THEN sf_kv.value ELSE NULL END AS value
    FROM sf_kv WHERE key = ${param(1)} AND ${alive}`;

  return {
    async get(key) {
      const [row] = await query(`SELECT value FROM sf_kv WHERE key = ${param(1)} AND ${alive}`, [key]);
      return row?.value ?? null;
    },
    async set({ key, value, ttlSeconds }) {
      await query(
        `${insert} ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
        [key, value, ttlMilliseconds(ttlSeconds)],
      );
    },
    async delete(key) {
      await query(`DELETE FROM sf_kv WHERE key = ${param(1)}`, [key]);
    },
    async sweepExpired(options) {
      const { prefix, limit } = options ?? {};
      if (typeof prefix !== 'string' || prefix.length === 0) {
        throw new TypeError('Sweep prefix must be a non-empty string');
      }
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SWEEP_LIMIT) {
        throw new RangeError(`Sweep limit must be an integer from 1 to ${MAX_SWEEP_LIMIT}`);
      }
      // Drivers may replace lone surrogates, and PostgreSQL text cannot store NUL.
      if (/[\uD800-\uDFFF]/u.test(prefix) || (dialect === 'postgres' && prefix.includes('\0'))) return 0;

      // The Unicode range assumes UTF-8 byte order. Other encodings use their
      // engine's literal prefix function without binding a synthetic upper key.
      // PostgreSQL compares UTF-8 bytes as hex there, because it rejects a bound
      // prefix that its encoding cannot represent. SQL_ASCII bytes stay as stored.
      usesUtf8 ??= (await query(encodingSql, []))[0]?.value === utf8Encoding;
      const end = usesUtf8 ? prefixEnd(prefix) : undefined;
      const keyMatches = usesUtf8
        ? `key >= ${param(1)}${end === undefined ? '' : ` AND key < ${param(3)}`}`
        : dialect === 'postgres'
          ? `starts_with(encode(convert_to(key, CASE current_setting('server_encoding')
              WHEN 'SQL_ASCII' THEN 'SQL_ASCII'::name ELSE 'UTF8'::name END), 'hex'), ${param(1)})`
          : `instr(key, ${param(1)}) = 1`;
      const boundPrefix = usesUtf8 || dialect === 'sqlite' ? prefix
        : Array.from(new TextEncoder().encode(prefix), (byte) => byte.toString(16).padStart(2, '0')).join('');
      // Only the candidate read uses the prefix. With an array PostgreSQL can
      // look up each candidate key instead of joining against the whole prefix.
      // It may still scan a table of a few pages, where a scan costs less.
      const keyIn = (batch: string) => dialect === 'postgres'
        ? `key = ANY(ARRAY(SELECT key FROM ${batch}))` : `key IN (SELECT key FROM ${batch})`;
      // Lock the candidates in key order so overlapping sweeps acquire their
      // locks in the same order. SQLite serializes the writes itself.
      const lockKeys = dialect === 'postgres' ? `, locked AS MATERIALIZED (
          SELECT key FROM sf_kv WHERE ${expired} AND ${keyIn('candidates')}
          ORDER BY key FOR UPDATE
        )` : '';
      const batch = dialect === 'postgres' ? 'locked' : 'candidates';
      // Order candidates by both index columns so PostgreSQL can plan an
      // index-only read. The delete rechecks expiry after a concurrent writer.
      const rows = await query(`WITH candidates AS MATERIALIZED (
          SELECT key FROM sf_kv
          WHERE ${keyMatches} AND ${expired}
          ORDER BY key, expires_at LIMIT ${param(2)}
        )${lockKeys}
        DELETE FROM sf_kv WHERE ${expired} AND ${keyIn(batch)}
        RETURNING '1' AS value`, end === undefined ? [boundPrefix, limit] : [boundPrefix, limit, end]);
      return rows.length;
    },
    async setIfAbsent({ key, value, ttlSeconds }) {
      const [row] = await query(insertIfAbsent, [key, value, ttlMilliseconds(ttlSeconds)]);
      return row?.updated === '1'
        ? { inserted: true }
        : { inserted: false, existing: row?.value ?? undefined };
    },
    async compareAndSet({ key, expected, value, ttlSeconds }) {
      const params = [key, value, ttlMilliseconds(ttlSeconds)];
      const [row] = expected === null
        ? await query(insertIfAbsent, params)
        : await query(replaceIfMatch, [...params, expected]);
      if (row?.updated === '1') return { updated: true };
      return row?.value == null ? { updated: false } : { updated: false, existing: row.value };
    },
    async incr({ key, by = 1, ttlSeconds }) {
      if (!Number.isSafeInteger(by)) {
        throw new SqlAtomicKVIncrementError('Increment amount must be a safe integer');
      }
      const [row] = await query(increment, [key, by, ttlMilliseconds(ttlSeconds)]);
      if (row?.value == null) {
        throw new SqlAtomicKVIncrementError('Stored value and resulting counter must be safe integers');
      }
      return { value: Number(row.value) };
    },
    async incrIfAtMost({ key, by, max, ttlSeconds }) {
      if (!Number.isSafeInteger(by) || by < 1) {
        throw new SqlAtomicKVIncrementError('Increment amount must be a positive safe integer');
      }
      if (!Number.isSafeInteger(max) || max < 0) {
        throw new SqlAtomicKVIncrementError('Counter maximum must be a non-negative safe integer');
      }
      const expiry = ttlMilliseconds(ttlSeconds);
      // An amount above the maximum never fits, so it must not create a row.
      const [row] = by > max
        ? [(await query(readCounter, [key]))[0] ?? { value: '0' }]
        : await query(incrementIfAtMost, [key, by, expiry, max]);
      if (row?.value == null) {
        throw new SqlAtomicKVIncrementError('Stored value must be a non-negative safe integer');
      }
      return { applied: row.updated === '1', value: Number(row.value) };
    },
  };
}
