import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import BetterSqlite3 from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlAtomicKVStore } from '../../index.js';
import { SQL_ATOMIC_KV_DDL, SqlAtomicKVIncrementError, type SqlAtomicKVQuery } from './index.js';

interface DatabaseFixture {
  query: [SqlAtomicKVQuery, SqlAtomicKVQuery];
  close: () => void | Promise<void>;
}

function sqliteFixture(): DatabaseFixture {
  const directory = mkdtempSync(join(tmpdir(), 'sf-db-sql-kv-'));
  const path = join(directory, 'kv.sqlite');
  const first = new BetterSqlite3(path);
  const second = new BetterSqlite3(path);
  const bind = (db: BetterSqlite3.Database): SqlAtomicKVQuery => async (sql, params) => {
    const statement = db.prepare(sql);
    const named = Object.fromEntries(params.map((value, index) => [index + 1, value]));
    if (statement.reader) {
      return statement.all(named) as Awaited<ReturnType<SqlAtomicKVQuery>>;
    }
    statement.run(named);
    return [];
  };
  return {
    query: [bind(first), bind(second)],
    close() {
      first.close();
      second.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function postgresFixture(connectionString: string): Promise<DatabaseFixture> {
  // The Postgres CI job installs pg from the existing DataFn server workspace.
  const { Pool } = await import('pg');
  const schema = `sf_db_sql_kv_${randomUUID().replaceAll('-', '')}`;
  const first = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const second = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const bind = (pool: typeof first): SqlAtomicKVQuery => async (sql, params) =>
    (await pool.query(sql, params)).rows;
  try {
    await first.query(`CREATE SCHEMA ${schema}`);
  } catch (error) {
    await Promise.all([first.end(), second.end()]);
    throw error;
  }
  return {
    query: [bind(first), bind(second)],
    async close() {
      try {
        await first.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await Promise.all([first.end(), second.end()]);
      }
    },
  };
}

const postgresUrl = process.env.SUPERFUNCTIONS_SQL_KV_POSTGRES_URL;
if (process.env.SUPERFUNCTIONS_SQL_KV_POSTGRES_REQUIRED === '1' && !postgresUrl) {
  throw new Error('SUPERFUNCTIONS_SQL_KV_POSTGRES_URL is required for the Postgres conformance tests');
}

describe.each(['sqlite', 'postgres'] as const)('SQL atomic KV on %s', (dialect) => {
  let database: DatabaseFixture | undefined;
  const stores = () => database!.query.map((query) => createSqlAtomicKVStore({ dialect, query }));

  beforeAll(async () => {
    if (dialect === 'postgres' && !postgresUrl) return;
    database = dialect === 'sqlite' ? sqliteFixture() : await postgresFixture(postgresUrl!);
    await database.query[0](SQL_ATOMIC_KV_DDL[dialect], []);
  });

  afterAll(async () => {
    await database?.close();
  });

  const test = it.skipIf(dialect === 'postgres' && !postgresUrl);

  test('sets, reads, overwrites and deletes a bound text key', async () => {
    const [first, second] = stores();
    const key = "'quoted'";
    expect(await first.get(key)).toBeNull();
    await first.set({ key, value: '', ttlSeconds: 60 });
    expect(await second.get(key)).toBe('');
    await second.set({ key, value: "value's replacement" });
    expect(await first.get(key)).toBe("value's replacement");
    await first.delete(key);
    expect(await second.get(key)).toBeNull();
  });

  test('returns all 50 increments across separate store instances', async () => {
    const adapters = stores();
    const results = await Promise.all(Array.from({ length: 50 }, (_, index) =>
      adapters[index % 2].incr({ key: 'counter' })));
    expect(results.map(({ value }) => value).sort((a, b) => a - b))
      .toEqual(Array.from({ length: 50 }, (_, index) => index + 1));
    expect(await adapters[0].get('counter')).toBe('50');
  });

  test('has exactly one setIfAbsent winner and returns its value to the losers', async () => {
    const adapters = stores();
    const key = 'claim';
    const claims = Array.from({ length: 16 }, (_, index) => String(index));
    const results = await Promise.all(claims.map((value, index) =>
      adapters[index % 2].setIfAbsent({ key, value })));
    const winner = results.findIndex((result) => result.inserted);
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(results).toEqual(claims.map((_, index) =>
      index === winner ? { inserted: true } : { inserted: false, existing: claims[winner] }));
    expect(await adapters[0].get(key)).toBe(claims[winner]);
  });

  test('compares the current exact string and can create only when expected is null', async () => {
    const [first, second] = stores();
    const key = 'cas';
    expect(await first.compareAndSet({ key, expected: '', value: 'initial' }))
      .toEqual({ updated: false });
    expect(await first.get(key)).toBeNull();
    expect(await first.compareAndSet({ key, expected: null, value: 'initial' }))
      .toEqual({ updated: true });
    const results = await Promise.all([first, second].map((store) =>
      store.compareAndSet({ key, expected: 'initial', value: 'replacement' })));
    expect(results).toContainEqual({ updated: true });
    expect(results).toContainEqual({ updated: false, existing: 'replacement' });
    expect(await first.compareAndSet({ key, expected: null, value: 'replacement' }))
      .toEqual({ updated: false, existing: 'replacement' });
    expect(await second.get(key)).toBe('replacement');
  });

  test('treats an expired row as absent for reads and conditional writes', async () => {
    const [first, second] = stores();
    const key = 'expired';
    await first.set({ key, value: 'old', ttlSeconds: 60 });
    expect(await second.get(key)).toBe('old');
    const selectExpiry = "SELECT CAST(expires_at AS TEXT) AS value FROM sf_kv WHERE key = 'expired'";
    const [initialExpiry] = await database!.query[0](selectExpiry, []);
    expect(Number(initialExpiry.value)).toBeGreaterThan(Date.now());
    expect(await second.compareAndSet({ key, expected: 'stale', value: 'rejected', ttlSeconds: 0 }))
      .toEqual({ updated: false, existing: 'old' });
    expect(await database!.query[0](selectExpiry, [])).toEqual([initialExpiry]);
    await database!.query[0]("UPDATE sf_kv SET expires_at = 0 WHERE key = 'expired'", []);
    expect(await second.get(key)).toBeNull();
    expect(await second.compareAndSet({ key, expected: 'old', value: 'rejected' }))
      .toEqual({ updated: false });
    expect(await first.setIfAbsent({ key, value: 'new', ttlSeconds: 60 }))
      .toEqual({ inserted: true });
    expect(await second.get(key)).toBe('new');
    await database!.query[0]("UPDATE sf_kv SET expires_at = 0 WHERE key = 'expired'", []);
    expect(await second.incr({ key, by: -2, ttlSeconds: 60 })).toEqual({ value: -2 });
    expect(await first.get(key)).toBe('-2');
    const [counterExpiry] = await database!.query[0](selectExpiry, []);
    expect(Number(counterExpiry.value)).toBeGreaterThan(Date.now());
    expect(await second.compareAndSet({ key, expected: '-2', value: 'persistent' }))
      .toEqual({ updated: true });
    expect(await database!.query[0](selectExpiry, [])).toEqual([{ value: null }]);
  });

  test('rejects non-integers and overflow without changing the row', async () => {
    const [first, second] = stores();
    const key = 'invalid-counter';
    for (const value of ['', '1.5', ' 1', '42foo', '1e2', '99999999999999999999999', String(Number.MAX_SAFE_INTEGER)]) {
      await first.set({ key, value });
      await expect(second.incr({ key, ttlSeconds: 60 })).rejects.toBeInstanceOf(SqlAtomicKVIncrementError);
      expect(await first.get(key)).toBe(value);
    }
    await first.set({ key, value: '+0000000000000000000042' });
    expect(await second.incr({ key, by: -3 })).toEqual({ value: 39 });
    await expect(first.incr({ key, by: 1.5 })).rejects.toBeInstanceOf(SqlAtomicKVIncrementError);
    expect(await second.get(key)).toBe('39');
  });

  it.skipIf(!postgresUrl)('admits exactly 10 of 40 requests across two rate limiters', async () => {
    // The integration job builds the consumer from the current repository.
    const { createRateLimiter } = await import('@superfunctions/middleware/rate-limit');
    const limiters = stores().map((atomicStore) =>
      createRateLimiter({ atomicStore, maxRequests: 10, windowMs: 60_000 }));
    const results = await Promise.all(Array.from({ length: 40 }, (_, index) =>
      limiters[index % 2].check({ key: 'shared-bucket' })));
    expect(results.filter(({ allowed }) => allowed)).toHaveLength(10);
    expect(results.filter(({ allowed }) => !allowed)).toHaveLength(30);
  });
});
