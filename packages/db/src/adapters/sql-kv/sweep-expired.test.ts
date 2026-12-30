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

  async function commitWhenSweepWaits(prefix: string, change: () => Promise<void>, whileWaiting?: () => Promise<void>) {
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
          await whileWaiting?.();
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

  it('locks candidates in key order, so a later one stays free while the first is held', async () => {
    // Store the later key first and rule out ordered index reads, so only the
    // statement's own ordering can put the first key first.
    await writer.query("INSERT INTO sf_kv (key, value, expires_at) VALUES ('order:b', 'stale', 0), ('order:a', 'stale', 0)");
    await sweeper.query('SET enable_indexscan = off');
    try {
      const deleted = await commitWhenSweepWaits('order:', async () => {
        await writer.query("SELECT key FROM sf_kv WHERE key = 'order:a' FOR UPDATE");
      }, async () => {
        const { rows } = await writer.query("SELECT key FROM sf_kv WHERE key = 'order:b' FOR UPDATE SKIP LOCKED");
        expect(rows).toEqual([{ key: 'order:b' }]);
      });
      expect(deleted).toBe(2);
    } finally {
      await sweeper.query('RESET enable_indexscan');
    }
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

  it.each(['LATIN1', 'SQL_ASCII'])('matches a literal prefix in %s, and nothing for one it cannot store', async (encoding) => {
    const database = `sf_kv_encoding_${randomUUID().replaceAll('-', '')}`;
    await writer.query(`CREATE DATABASE ${database} TEMPLATE template0 ENCODING '${encoding}'
      LOCALE_PROVIDER libc LC_COLLATE 'C' LC_CTYPE 'C'`);
    const encodedPool = createPool(database);
    try {
      await encodedPool.query(SQL_ATOMIC_KV_DDL.postgres);
      // The last key is a lone byte that is not valid UTF-8 in SQL_ASCII.
      await encodedPool.query(`INSERT INTO sf_kv (key, value, expires_at) VALUES
        ('ÿ:match', 'test', 0), ('y:other', 'test', 0), (convert_from('\\xe9', '${encoding}'), 'test', 0)`);
      const store = createSqlAtomicKVStore({
        dialect: 'postgres', query: async (sql, params) => (await encodedPool.query(sql, params)).rows,
      });
      expect(await store.sweepExpired({ prefix: '😀', limit: 10 })).toBe(0);
      expect(await store.sweepExpired({ prefix: 'ÿ', limit: 10 })).toBe(1);
      const { rows } = await encodedPool.query("SELECT count(*)::int AS kept, bool_or(key = 'ÿ:match') AS matched FROM sf_kv");
      expect(rows).toEqual([{ kept: 2, matched: false }]);
    } finally {
      await encodedPool.end();
      await writer.query(`DROP DATABASE ${database}`);
    }
  });

  it('visits only the batch when it locks and deletes on a mixed table', async () => {
    await writer.query(`INSERT INTO sf_kv (key, value, expires_at)
      SELECT 'rl:other:' || i, 'expired', 0 FROM generate_series(1, 25000) i
      UNION ALL SELECT 'rl:live:' || i, 'live', 4102444800000 FROM generate_series(1, 25000) i
      UNION ALL SELECT 'rl:live:expired', 'expired', 0
      UNION ALL SELECT 'rl:target:expired:' || i, 'expired', 0 FROM generate_series(1, 5000) i
      UNION ALL SELECT 'rl:target:live:' || i, 'live', 4102444800000 FROM generate_series(1, 1000) i`);
    for (let i = 0; i < 2; i++) {
      await writer.query(SQL_ATOMIC_KV_DDL.postgres);
      await writer.query(SQL_ATOMIC_KV_SWEEP_INDEX_DDL);
    }
    await writer.query('ANALYZE sf_kv');
    type PlanNode = Record<string, string | number | undefined> & { Plans?: PlanNode[] };
    const flatten = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flatten)];
    const isTableScan = (node: PlanNode) => /Scan$/.test(String(node['Node Type']))
      && (node['Relation Name'] === 'sf_kv' || node['Index Name'] !== undefined);
    const visited = (node: PlanNode) => Number(node['Actual Loops']) * (Number(node['Actual Rows'])
      + Number(node['Rows Removed by Filter'] ?? 0) + Number(node['Rows Removed by Index Recheck'] ?? 0));

    for (const { prefix, batch } of [{ prefix: 'rl:target:', batch: 1000 }, { prefix: 'rl:live:', batch: 1 }]) {
      const explainStore = createSqlAtomicKVStore({
        dialect: 'postgres',
        async query(sql, params) {
          if (params.length === 0) return sweepQuery(sql, params);
          const { rows } = await sweeper.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, params);
          const nodes = flatten(rows[0]['QUERY PLAN'][0].Plan);
          const candidates = flatten(nodes.find((node) => node['Subplan Name'] === 'CTE candidates')!);
          const [read, ...otherReads] = candidates.filter(isTableScan);
          expect(otherReads).toEqual([]);
          expect(read).toMatchObject({ 'Node Type': 'Index Only Scan', 'Index Name': 'sf_kv_sweep_idx' });
          expect(read['Index Cond']).toMatch(/key >= .*key < .*expires_at <= /);
          expect(visited(read)).toBe(batch);
          expect(nodes.some((node) => node['Node Type'] === 'LockRows')).toBe(true);
          const lookups = nodes.filter((node) => isTableScan(node) && !candidates.includes(node));
          expect(lookups.length).toBeGreaterThanOrEqual(2);
          for (const lookup of lookups) expect(visited(lookup), JSON.stringify(lookup)).toBe(batch);
          return [];
        },
      });
      await explainStore.sweepExpired({ prefix, limit: 1000 });
    }
    const { rows } = await writer.query(`SELECT count(*)::int AS count FROM sf_kv
      WHERE key LIKE 'rl:target:expired:%' OR key LIKE 'rl:other:%' OR key LIKE 'rl:live:%'`);
    expect(rows[0].count).toBe(54000);
  });
});
