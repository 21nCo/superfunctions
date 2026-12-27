import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlAtomicKVStore } from '../../index.js';
import { SQL_ATOMIC_KV_DDL, SqlAtomicKVIncrementError, type SqlAtomicKVQuery } from './index.js';

interface DatabaseFixture {
  query: [SqlAtomicKVQuery, SqlAtomicKVQuery];
  close: () => void | Promise<void>;
}

type QueryRows = Awaited<ReturnType<SqlAtomicKVQuery>>;
type QueryResult =
  | { id: number; rows: QueryRows }
  | { id: number; error: { message: string; code?: string } };

async function sqliteConnection(worker: Worker): Promise<SqlAtomicKVQuery> {
  await once(worker, 'message');

  const pending = new Map<number, {
    resolve: (rows: QueryRows) => void;
    reject: (error: Error) => void;
  }>();
  let nextId = 0;
  let workerFailure: Error | undefined;

  function fail(error: Error) {
    workerFailure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  worker.on('error', fail);
  worker.on('exit', (code) => fail(new Error(`SQLite worker exited with code ${code}`)));
  worker.on('message', (result: QueryResult) => {
    const request = pending.get(result.id);
    if (!request) return;
    pending.delete(result.id);
    if ('error' in result) {
      request.reject(Object.assign(new Error(result.error.message), { code: result.error.code }));
    } else {
      request.resolve(result.rows);
    }
  });

  return (sql, params) => new Promise((resolve, reject) => {
    if (workerFailure) {
      reject(workerFailure);
      return;
    }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, sql, params });
  });
}

async function sqliteFixture(): Promise<DatabaseFixture> {
  const directory = mkdtempSync(join(tmpdir(), 'sf-db-sql-kv-'));
  const path = join(directory, 'kv.sqlite');
  const open = () => new Worker(new URL('./sqlite-worker.mjs', import.meta.url), { workerData: path });
  const workers = [open(), open()] as const;
  const close = async () => {
    await Promise.all(workers.map((worker) => worker.terminate()));
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    const query = await Promise.all([sqliteConnection(workers[0]), sqliteConnection(workers[1])]);
    return { query, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function postgresFixture(connectionString: string): Promise<DatabaseFixture> {
  const { Pool }: typeof import('pg') = createRequire(import.meta.url)(
    integrationModule('SUPERFUNCTIONS_SQL_KV_PG_MODULE'),
  );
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

function integrationModule(name: string): string {
  const filename = process.env[name];
  if (!filename) throw new Error(`${name} must point to the integration workspace's installed module`);
  return filename;
}

async function loadRateLimiter(): Promise<typeof import('@superfunctions/middleware/rate-limit')> {
  const moduleUrl = pathToFileURL(integrationModule('SUPERFUNCTIONS_SQL_KV_LIMITER_MODULE')).href;
  return import(/* @vite-ignore */ moduleUrl);
}

function synchronizeReadWaves(size: number) {
  let expected = size;
  let waiting: Array<() => void> = [];
  return () => new Promise<void>((resolve) => {
    waiting.push(resolve);
    if (waiting.length === expected) {
      const wave = waiting;
      waiting = [];
      // One CAS succeeds per wave, so one fewer reader reaches the next wave.
      expected -= 1;
      wave.forEach((release) => release());
    }
  });
}

describe.each(['sqlite', 'postgres'] as const)('SQL atomic KV on %s', (dialect) => {
  let database: DatabaseFixture | undefined;
  const stores = () => database!.query.map((query) => createSqlAtomicKVStore({ dialect, query }));
  const readExpiry = async (key: string) => {
    const param = dialect === 'postgres' ? '$1' : '?1';
    const [row] = await database!.query[0](
      `SELECT CAST(expires_at AS TEXT) AS value FROM sf_kv WHERE key = ${param}`,
      [key],
    );
    return row?.value ?? null;
  };

  beforeAll(async () => {
    if (dialect === 'postgres' && !postgresUrl) return;
    database = dialect === 'sqlite' ? await sqliteFixture() : await postgresFixture(postgresUrl!);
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

  it.skipIf(dialect !== 'sqlite')('can retry an increment after another connection releases the writer lock', async () => {
    const [first, second] = stores();
    const [lockHolder, contender] = database!.query;
    const key = 'busy-counter';
    await first.set({ key, value: '41' });
    await contender('PRAGMA busy_timeout = 0', []);
    await lockHolder('BEGIN IMMEDIATE', []);
    try {
      await expect(second.incr({ key })).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    } finally {
      await lockHolder('ROLLBACK', []);
      await contender('PRAGMA busy_timeout = 5000', []);
    }
    expect(await second.incr({ key })).toEqual({ value: 42 });
    expect(await first.get(key)).toBe('42');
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
    const initialExpiry = await readExpiry(key);
    expect(Number(initialExpiry)).toBeGreaterThan(Date.now());
    expect(await second.compareAndSet({ key, expected: 'stale', value: 'rejected', ttlSeconds: 0 }))
      .toEqual({ updated: false, existing: 'old' });
    expect(await readExpiry(key)).toBe(initialExpiry);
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
    expect(Number(await readExpiry(key))).toBeGreaterThan(Date.now());
    expect(await second.compareAndSet({ key, expected: '-2', value: 'persistent' }))
      .toEqual({ updated: true });
    expect(await readExpiry(key)).toBeNull();
  });

  test('rejects non-integers and overflow without changing the row', async () => {
    const [first, second] = stores();
    const key = 'invalid-counter';
    for (const value of ['', '1.5', ' 1', '42foo', '1e2', '99999999999999999999999', String(Number.MAX_SAFE_INTEGER)]) {
      await first.set({ key, value, ttlSeconds: 120 });
      const expiry = await readExpiry(key);
      expect(expiry).not.toBeNull();
      await expect(second.incr({ key, ttlSeconds: 60 })).rejects.toBeInstanceOf(SqlAtomicKVIncrementError);
      expect(await first.get(key)).toBe(value);
      expect(await readExpiry(key)).toBe(expiry);
    }
    await first.set({ key, value: '+0000000000000000000042' });
    expect(await second.incr({ key, by: -3 })).toEqual({ value: 39 });
    await expect(first.incr({ key, by: 1.5 })).rejects.toBeInstanceOf(SqlAtomicKVIncrementError);
    expect(await second.get(key)).toBe('39');
  });

  it.skipIf(!postgresUrl)('admits exactly 10 of 40 requests across two rate limiters', async () => {
    const { createRateLimiter } = await loadRateLimiter();
    const limiters = stores().map((atomicStore) =>
      createRateLimiter({ atomicStore, maxRequests: 10, windowMs: 60_000 }));
    const results = await Promise.all(Array.from({ length: 40 }, (_, index) =>
      limiters[index % 2].check({ key: 'shared-bucket' })));
    expect(results.filter(({ allowed }) => allowed)).toHaveLength(10);
    expect(results.filter(({ allowed }) => !allowed)).toHaveLength(30);
  });

  const postgresTest = it.skipIf(dialect !== 'postgres' || !postgresUrl);

  postgresTest('admits 20 checks below quota with atomic increments under synchronized contention', async () => {
    const { createRateLimiter } = await loadRateLimiter();
    const instances = 20;
    const maxRequests = 240;
    const windowMs = 60_000;
    const check = (fixedWindowAlignment: 'first-hit' | 'epoch') => {
      const waitForReadWave = synchronizeReadWaves(instances);
      return Array.from({ length: instances }, (_, index) => {
        const query = database!.query[index % 2];
        const store = createSqlAtomicKVStore({ dialect, query });
        const limiter = createRateLimiter({
          atomicStore: {
            ...store,
            async get(key) {
              const value = await store.get(key);
              await waitForReadWave();
              return value;
            },
          },
          fixedWindowAlignment,
          maxRequests,
          windowMs,
          now: () => 1000,
        });
        return limiter.check({ key: 'contended-quota' });
      });
    };

    // Synchronize the CAS reads. The epoch checks need no read before their writes.
    const legacy = await Promise.allSettled(check('first-hit'));
    const legacyErrors = legacy.filter((result) => result.status === 'rejected');
    expect(legacyErrors.map(({ reason }) => reason.message))
      .toEqual(Array.from({ length: 4 }, () => 'RATE_LIMIT_ATOMIC_CONTENTION'));

    const results = await Promise.all(check('epoch'));
    expect(results.every(({ allowed }) => allowed)).toBe(true);
    expect(results.map(({ remaining }) => remaining).sort((a, b) => a - b))
      .toEqual(Array.from({ length: instances }, (_, index) => maxRequests - instances + index));
  });

  postgresTest.each(['first-hit', 'epoch'] as const)('never overspends weighted checks across limiters with %s windows', async (fixedWindowAlignment) => {
    const { createRateLimiter } = await loadRateLimiter();
    const limiters = stores().map((atomicStore) => createRateLimiter({
      atomicStore, fixedWindowAlignment, maxRequests: 50, windowMs: 60_000, now: () => 1000,
    }));
    const input = { key: `weighted-${fixedWindowAlignment}` };
    const costs = Array.from({ length: 60 }, (_, index) => (index % 5) + 2);
    const results = await Promise.all(costs.map((cost, index) => limiters[index % 2].check({ ...input, cost })));
    const spent = costs.reduce((sum, cost, index) => sum + (results[index].allowed ? cost : 0), 0);
    expect(spent).toBeGreaterThan(44);
    expect(spent).toBeLessThanOrEqual(50);
    // The stored count holds the granted costs and nothing else.
    expect(await limiters[0].check({ ...input, cost: 51 })).toMatchObject({ allowed: false, remaining: 50 - spent });
  });

  postgresTest('shares an exact quota and keeps an in-flight check in its original epoch', async () => {
    const { createRateLimiter } = await loadRateLimiter();
    const windowMs = 60_000;
    let time = windowMs - 1;
    const key = 'epoch-boundary';
    const limiters = Array.from({ length: 20 }, (_, index) => createRateLimiter({
      atomicStore: createSqlAtomicKVStore({ dialect, query: database!.query[index % 2] }),
      fixedWindowAlignment: 'epoch',
      maxRequests: 5,
      windowMs,
      now: () => time,
    }));
    const results = await Promise.all(limiters.map((limiter) => limiter.check({ key })));
    expect(results.filter(({ allowed }) => allowed)).toHaveLength(5);
    expect(results.filter(({ allowed }) => !allowed)).toHaveLength(15);

    const query: SqlAtomicKVQuery = (sql, params) => {
      // Advance time at the store boundary before the increment is sent.
      time = windowMs;
      return database!.query[0](sql, params);
    };
    const crossing = createRateLimiter({
      atomicStore: createSqlAtomicKVStore({ dialect, query }),
      fixedWindowAlignment: 'epoch',
      maxRequests: 5,
      windowMs,
      now: () => time,
    });
    await expect(crossing.check({ key })).resolves.toMatchObject({
      allowed: false, remaining: 0, resetAt: new Date(windowMs).toISOString(),
    });
    await expect(limiters[0].check({ key })).resolves.toMatchObject({
      allowed: true, remaining: 4, resetAt: new Date(windowMs * 2).toISOString(),
    });
  });
});
