import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlAtomicKVStore, SQL_ATOMIC_KV_DDL, SQL_ATOMIC_KV_SWEEP_INDEX_DDL, type SqlAtomicKVQuery } from './index.js';
import { verifySweepBatches, verifySweepValidation } from './sweep-expired.fixture.mjs';

const connectionString = process.env.SUPERFUNCTIONS_DB_TEST_POSTGRES_URL
  ?? process.env.SUPERFUNCTIONS_SQL_KV_POSTGRES_URL;
if (process.env.SUPERFUNCTIONS_DB_TEST_POSTGRES_REQUIRED === '1' && !connectionString) {
  throw new Error('SUPERFUNCTIONS_DB_TEST_POSTGRES_URL is required for the PostgreSQL sweep tests');
}

describe.skipIf(!connectionString)('SQL KV expiry sweep on PostgreSQL', () => {
  const schema = `sf_kv_sweep_${randomUUID().replaceAll('-', '')}`;
  const options = { connectionString, statement_timeout: 5000, connectionTimeoutMillis: 5000 };
  const writer = new Client(options);
  const sweeper = new Client(options);
  const writerQuery: SqlAtomicKVQuery = async (sql, params) => (await writer.query(sql, params)).rows;
  const sweepQuery: SqlAtomicKVQuery = async (sql, params) => (await sweeper.query(sql, params)).rows;
  const writerStore = createSqlAtomicKVStore({ dialect: 'postgres', query: writerQuery });
  const sweepStore = createSqlAtomicKVStore({ dialect: 'postgres', query: sweepQuery });
  let schemaCreated = false;
  let sweeperPid: number;

  beforeAll(async () => {
    await Promise.all([writer.connect(), sweeper.connect()]);
    await writer.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    await Promise.all([writer, sweeper].map((client) => client.query(`SET search_path TO ${schema}`)));
    await writer.query(SQL_ATOMIC_KV_DDL.postgres);
    sweeperPid = (await sweeper.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  });

  afterAll(async () => {
    try {
      if (schemaCreated) await writer.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await Promise.all([writer.end(), sweeper.end()]);
    }
  });

  async function commitWhenSweepWaits(prefix: string, change: () => Promise<void>) {
    await writer.query('BEGIN');
    let pending: Promise<number> | undefined;
    try {
      await change();
      pending = sweepStore.sweepExpired({ prefix, limit: 10 });
      void pending.catch(() => {}); // The lock observation runs before awaiting the delete.
      const deadline = Date.now() + 3000;
      do {
        const { rows } = await writer.query(
          'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [sweeperPid],
        );
        if (rows[0].blocked) {
          await writer.query('COMMIT');
          return await pending;
        }
        await setTimeout(10);
      } while (Date.now() < deadline);
      throw new Error('The sweep did not wait for the other PostgreSQL connection');
    } finally {
      await writer.query('ROLLBACK');
      await pending?.catch(() => {});
    }
  }

  it('sweeps only the literal prefix in bounded batches without the index', async () => {
    await verifySweepBatches(sweepStore, sweepQuery, 1);
    await verifySweepValidation(createSqlAtomicKVStore({
      dialect: 'postgres',
      async query() { throw new Error('Invalid arguments reached the database'); },
    }));
  });

  it('keeps a row renewed after selection, with its new value and expiry', async () => {
    const key = 'renew:target';
    await writer.query("INSERT INTO sf_kv (key, value, expires_at) VALUES ($1, 'stale', 0)", [key]);
    let refreshedExpiry: string | undefined;
    const deleted = await commitWhenSweepWaits('renew:', async () => {
      await writerStore.set({ key, value: 'renewed', ttlSeconds: 120 });
      refreshedExpiry = (await writer.query('SELECT expires_at FROM sf_kv WHERE key = $1', [key])).rows[0].expires_at;
    });
    expect(deleted).toBe(0);
    expect(await sweepStore.get(key)).toBe('renewed');
    const { rows } = await sweeper.query('SELECT expires_at FROM sf_kv WHERE key = $1', [key]);
    expect(rows).toEqual([{ expires_at: refreshedExpiry }]);
    expect(Number(refreshedExpiry)).toBeGreaterThan(Date.now());
  });

  it('counts a deletion only once when two sweeps race', async () => {
    await writer.query("INSERT INTO sf_kv (key, value, expires_at) VALUES ('race:target', 'stale', 0)");
    const deleted = await commitWhenSweepWaits('race:', async () => {
      expect(await writerStore.sweepExpired({ prefix: 'race:', limit: 10 })).toBe(1);
    });
    expect(deleted).toBe(0);
    expect(await sweepStore.sweepExpired({ prefix: 'race:', limit: 10 })).toBe(0);
  });

  it('bounds the indexed candidate selection on a mixed table', async () => {
    await writer.query(`INSERT INTO sf_kv (key, value, expires_at)
      SELECT 'rl:other:' || i, 'expired', 0 FROM generate_series(1, 25000) i
      UNION ALL SELECT 'rl:live:' || i, 'live', 4102444800000 FROM generate_series(1, 25000) i;
      INSERT INTO sf_kv (key, value, expires_at) VALUES ('rl:target:1', 'expired', 0)`);
    for (let i = 0; i < 2; i++) {
      await writer.query(SQL_ATOMIC_KV_DDL.postgres);
      await writer.query(SQL_ATOMIC_KV_SWEEP_INDEX_DDL);
    }
    await writer.query('ANALYZE sf_kv');
    const explainStore = createSqlAtomicKVStore({
      dialect: 'postgres',
      async query(sql, params) {
        const { rows } = await sweeper.query('EXPLAIN (ANALYZE, BUFFERS) ' + sql, params);
        const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
        console.log(plan);
        expect(plan).toMatch(/Index Only Scan using sf_kv_sweep_idx/);
        expect(plan).toMatch(/Index Cond: .*key >= .*key < .*expires_at <= /);
        return [];
      },
    });
    await explainStore.sweepExpired({ prefix: 'rl:target:', limit: 10 });
    const { rows } = await writer.query("SELECT count(*)::int AS count FROM sf_kv WHERE key LIKE 'rl:%'");
    expect(rows[0].count).toBe(50000);
  });
});
