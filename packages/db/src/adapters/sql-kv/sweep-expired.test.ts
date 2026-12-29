import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import Database from 'better-sqlite3';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectionString, createPool } from '../../../test-support/postgres-fixture.js';
import * as sqlKv from './index.js';
import type { SqlAtomicKVQuery } from './index.js';
import { registerSqliteSweepTests, verifySweepBatches, verifySweepValidation } from './sweep-expired.fixture.mjs';

const { createSqlAtomicKVStore, SQL_ATOMIC_KV_DDL, SQL_ATOMIC_KV_SWEEP_INDEX_DDL } = sqlKv;

describe('SQL KV expiry sweep on SQLite', () => {
  registerSqliteSweepTests(it, () => new Database(':memory:'), sqlKv);
});

describe.skipIf(!connectionString)('SQL KV expiry sweep on PostgreSQL', () => {
  const schema = `sf_kv_sweep_${randomUUID().replaceAll('-', '')}`;
  let pool: ReturnType<typeof createPool>;
  let writer: PoolClient;
  let sweeper: PoolClient;
  const writerQuery: SqlAtomicKVQuery = async (sql, params) => (await writer.query(sql, params)).rows;
  const sweepQuery: SqlAtomicKVQuery = async (sql, params) => (await sweeper.query(sql, params)).rows;
  const writerStore = createSqlAtomicKVStore({ dialect: 'postgres', query: writerQuery });
  const sweepStore = createSqlAtomicKVStore({ dialect: 'postgres', query: sweepQuery });
  let schemaCreated = false;
  let sweeperPid: number;

  beforeAll(async () => {
    pool = createPool();
    writer = await pool.connect();
    sweeper = await pool.connect();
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
      writer?.release();
      sweeper?.release();
      await pool?.end();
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

  it('drains overlapping multi-row batches without counting rows twice', async () => {
    for (let i = 0; i < 4; i++) {
      await writer.query(`INSERT INTO sf_kv (key, value, expires_at)
        SELECT 'overlap:nested:' || i, 'stale', 0 FROM generate_series(1, 100) i`);
      const [wide, nested] = await Promise.all([
        writerStore.sweepExpired({ prefix: 'overlap:', limit: 10 }),
        sweepStore.sweepExpired({ prefix: 'overlap:nested:', limit: 100 }),
      ]);
      expect(wide).toBeLessThanOrEqual(10);
      expect(wide + nested).toBe(100);
    }
  });

  it('matches a Latin-1 prefix whose Unicode successor is not representable', async () => {
    const database = `sf_kv_latin1_${randomUUID().replaceAll('-', '')}`;
    await writer.query(`CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C'`);
    const latinPool = createPool(database);
    try {
      await latinPool.query(SQL_ATOMIC_KV_DDL.postgres);
      await latinPool.query("INSERT INTO sf_kv (key, value, expires_at) VALUES ('ÿ:match', 'test', 0), ('y:other', 'test', 0)");
      const store = createSqlAtomicKVStore({
        dialect: 'postgres', query: async (sql, params) => (await latinPool.query(sql, params)).rows,
      });
      expect(await store.sweepExpired({ prefix: 'ÿ', limit: 10 })).toBe(1);
      expect((await latinPool.query('SELECT key FROM sf_kv')).rows).toEqual([{ key: 'y:other' }]);
    } finally {
      await latinPool.end();
      await writer.query(`DROP DATABASE ${database}`);
    }
  });

  it('bounds the indexed candidate selection on a mixed table', async () => {
    await writer.query(`INSERT INTO sf_kv (key, value, expires_at)
      SELECT 'rl:other:' || i, 'expired', 0 FROM generate_series(1, 25000) i
      UNION ALL SELECT 'rl:live:' || i, 'live', 4102444800000 FROM generate_series(1, 25000) i
      UNION ALL SELECT 'rl:target:expired:' || i, 'expired', 0 FROM generate_series(1, 5000) i
      UNION ALL SELECT 'rl:target:live:' || i, 'live', 4102444800000 FROM generate_series(1, 1000) i`);
    for (let i = 0; i < 2; i++) {
      await writer.query(SQL_ATOMIC_KV_DDL.postgres);
      await writer.query(SQL_ATOMIC_KV_SWEEP_INDEX_DDL);
    }
    await writer.query('ANALYZE sf_kv');
    const explainStore = createSqlAtomicKVStore({
      dialect: 'postgres',
      async query(sql, params) {
        if (params.length === 0) return sweepQuery(sql, params);
        const { rows } = await sweeper.query('EXPLAIN (ANALYZE, BUFFERS) ' + sql, params);
        const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
        console.log(plan);
        expect(plan).toMatch(/Index Only Scan using sf_kv_sweep_idx/);
        expect(plan).toMatch(/Index Cond: .*key >= .*key < .*expires_at <= /);
        expect(plan).toMatch(/LockRows/);
        expect(plan).not.toMatch(/Seq Scan on sf_kv/);
        return [];
      },
    });
    await explainStore.sweepExpired({ prefix: 'rl:target:', limit: 1000 });
    const { rows } = await writer.query(`SELECT count(*)::int AS count FROM sf_kv
      WHERE key LIKE 'rl:target:expired:%' OR key LIKE 'rl:other:%'`);
    expect(rows[0].count).toBe(29000);
  });
});
