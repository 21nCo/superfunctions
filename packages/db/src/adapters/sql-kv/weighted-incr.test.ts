import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectionString, createPool } from '../../../test-support/postgres-fixture.js';
import {
  createSqlAtomicKVStore,
  SQL_ATOMIC_KV_DDL,
  SqlAtomicKVIncrementError,
  type SqlAtomicKVQuery,
} from './index.js';

const POSTGRES_WORKERS = 8;

interface Fixture {
  /** One per worker. SQLite has a single in-process connection. */
  queries: SqlAtomicKVQuery[];
  close(): Promise<void>;
}

async function sqliteFixture(): Promise<Fixture> {
  const db = new Database(':memory:');
  const query: SqlAtomicKVQuery = async (sql, params) => {
    const statement = db.prepare<unknown[], { value?: string | null; updated?: '0' | '1' }>(sql);
    const bindings = Object.fromEntries(params.map((value, index) => [index + 1, value]));
    if (statement.reader) return statement.all(bindings);
    statement.run(bindings);
    return [];
  };
  return { queries: [query], close: async () => { db.close(); } };
}

async function postgresFixture(): Promise<Fixture> {
  const admin = createPool();
  const database = `sf_weighted_${randomUUID().replaceAll('-', '')}`;
  try {
    await admin.query(`CREATE DATABASE ${database}`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  const pools = Array.from({ length: POSTGRES_WORKERS }, () => createPool(database));
  return {
    queries: pools.map((pool) => async (sql, params) => (await pool.query(sql, params)).rows),
    async close() {
      try {
        await Promise.all(pools.map((pool) => pool.end()));
        await admin.query(`DROP DATABASE ${database}`);
      } finally {
        await admin.end();
      }
    },
  };
}

describe.each(['sqlite', 'postgres'] as const)('SQL KV weighted increments on %s', (dialect) => {
  const enabled = dialect === 'sqlite' || Boolean(connectionString);
  const test = it.skipIf(!enabled);
  const key = 'bucket';
  let fixture: Fixture | undefined;
  const run = (sql: string) => fixture!.queries[0](sql, []);
  const store = (worker = 0) => createSqlAtomicKVStore({ dialect, query: fixture!.queries[worker] });
  const readRow = async () => (await run(
    "SELECT value || '@' || COALESCE(CAST(expires_at AS TEXT), 'never') AS value FROM sf_kv WHERE key = 'bucket'",
  ))[0]?.value;

  beforeAll(async () => {
    if (!enabled) return;
    fixture = await (dialect === 'sqlite' ? sqliteFixture() : postgresFixture());
    await run(SQL_ATOMIC_KV_DDL[dialect]);
  });
  beforeEach(async () => {
    if (enabled) await run('DELETE FROM sf_kv');
  });
  afterAll(async () => {
    await fixture?.close();
  });

  test('returns the new total, charges an exact fit and refuses one unit more', async () => {
    expect(await store().incrIfAtMost({ key, by: 7, max: 10, ttlSeconds: 60 })).toEqual({ applied: true, value: 7 });
    const before = await readRow();
    expect(await store().incrIfAtMost({ key, by: 4, max: 10, ttlSeconds: 600 })).toEqual({ applied: false, value: 7 });
    expect(await readRow()).toBe(before);
    expect(await store().incrIfAtMost({ key, by: 3, max: 10, ttlSeconds: 600 })).toEqual({ applied: true, value: 10 });
    expect(await readRow()).not.toBe(before);
    expect(await store().incrIfAtMost({ key, by: 1, max: 10 })).toEqual({ applied: false, value: 10 });
  });

  test('refuses an amount above the maximum without creating a row', async () => {
    expect(await store().incrIfAtMost({ key, by: 11, max: 10 })).toEqual({ applied: false, value: 0 });
    expect(await store().incrIfAtMost({ key, by: 1, max: 0 })).toEqual({ applied: false, value: 0 });
    expect(await readRow()).toBeUndefined();
    await store().set({ key, value: '4', ttlSeconds: 60 });
    const before = await readRow();
    expect(await store().incrIfAtMost({ key, by: 11, max: 10 })).toEqual({ applied: false, value: 4 });
    expect(await readRow()).toBe(before);
  });

  test('counts an expired row as empty', async () => {
    await store().set({ key, value: '10' });
    await run('UPDATE sf_kv SET expires_at = 0');
    expect(await store().incrIfAtMost({ key, by: 11, max: 10 })).toEqual({ applied: false, value: 0 });
    expect(await store().incrIfAtMost({ key, by: 6, max: 10, ttlSeconds: 60 })).toEqual({ applied: true, value: 6 });
    expect(await store().get(key)).toBe('6');
  });

  test('works on the counters of incr and stays exact up to the largest safe integer', async () => {
    const max = Number.MAX_SAFE_INTEGER;
    await store().incr({ key, by: max - 5 });
    expect(await store().incrIfAtMost({ key, by: 6, max })).toEqual({ applied: false, value: max - 5 });
    expect(await store().incrIfAtMost({ key, by: 5, max })).toEqual({ applied: true, value: max });
    expect(await store().incrIfAtMost({ key, by: max, max })).toEqual({ applied: false, value: max });
    await store().delete(key);
    expect(await store().incrIfAtMost({ key, by: max, max })).toEqual({ applied: true, value: max });
  });

  test('refuses invalid amounts and maximums before the database is asked', async () => {
    const unreachable = createSqlAtomicKVStore({ dialect, query: () => { throw new Error('unexpected query'); } });
    for (const invalid of [0, -1, 1.5, Number.NaN, Infinity, 2 ** 53, '2' as unknown as number]) {
      await expect(unreachable.incrIfAtMost({ key, by: invalid, max: 10 })).rejects.toBeInstanceOf(SqlAtomicKVIncrementError);
      if (invalid !== 0) {
        await expect(unreachable.incrIfAtMost({ key, by: 1, max: invalid })).rejects.toBeInstanceOf(SqlAtomicKVIncrementError);
      }
    }
  });

  test('refuses an unusable stored count and leaves it alone', async () => {
    for (const value of ['', '1.5', '42foo', '-1', '9007199254740992', '99999999999999999999999']) {
      await store().set({ key, value, ttlSeconds: 60 });
      const before = await readRow();
      for (const by of [1, 11]) {
        await expect(store().incrIfAtMost({ key, by, max: 10 })).rejects.toBeInstanceOf(SqlAtomicKVIncrementError);
      }
      expect(await readRow()).toBe(before);
    }
  });

  test('never exceeds the maximum when many workers charge one bucket', async () => {
    const workers = fixture!.queries.map((_, worker) => store(worker));
    const max = 100;
    const amounts = Array.from({ length: 200 }, (_, index) => (index % 7) + 1);
    const results = await Promise.all(amounts.map((by, index) =>
      workers[index % workers.length].incrIfAtMost({ key, by, max, ttlSeconds: 60 })));
    const granted = amounts.filter((_, index) => results[index].applied);
    const spent = granted.reduce((sum, by) => sum + by, 0);

    // Amounts of 1 keep arriving, so the bucket fills to the last unit.
    expect(spent).toBe(max);
    expect(await store().get(key)).toBe(String(spent));
    expect(results.every(({ value }) => value <= max)).toBe(true);
    // Each charge saw a total of its own: no two were counted from the same start.
    const totals = results.filter(({ applied }) => applied).map(({ value }) => value);
    expect(new Set(totals).size).toBe(granted.length);
  });
});
