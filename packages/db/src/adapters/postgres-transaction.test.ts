import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { getTableName, is, sql } from 'drizzle-orm';
import { drizzle, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { PgTransaction, pgTableCreator, text } from 'drizzle-orm/pg-core';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { ConstraintViolationError, SerializationFailureError, TransactionError } from '../adapter/errors.js';
import {
  CommitOutcomeUnknownError, drizzleAdapter, postgresTransaction, PostgresTransactionUnavailableError,
} from './drizzle/index.js';
import { memoryAdapter } from './memory/index.js';
import { runPostgresTransaction, type PostgresClient } from './postgres-transaction.js';

// Match the query wrapper even when a separate bundle renames its class.
class BundledQueryFailure extends Error {
  constructor(readonly query: string, readonly params: string[], cause: unknown) {
    super(`Failed query: ${query}\nparams: ${params}`, { cause });
  }
}

function uniqueViolation(field: 'constraint' | 'constraint_name') {
  return Object.assign(new Error('duplicate reservation'), {
    code: '23505',
    severity: 'ERROR',
    [field]: 'test_reservation_unique',
  });
}

it('preserves the node-postgres SQLSTATE in the native cause', async () => {
  const driverError = uniqueViolation('constraint');
  const result = runPostgresTransaction(() => Promise.reject(driverError));
  await expect(result).rejects.toBeInstanceOf(ConstraintViolationError);
  await expect(result).rejects.toMatchObject({ constraint: 'test_reservation_unique', cause: driverError });
});

it.each(['local realm', 'foreign realm'])('recognizes a bundled Drizzle conflict in a %s', async (realm) => {
  const cause = uniqueViolation('constraint_name');
  const local = new BundledQueryFailure('INSERT INTO reservations', ['test-reservation'], cause);
  const wrapped = realm === 'local realm' ? local : runInNewContext(
    'Object.assign(new Error(message, { cause }), { query, params })',
    { message: local.message, query: local.query, params: local.params, cause },
  );
  const adapter = drizzleAdapter({
    dialect: 'postgres',
    db: { transaction: () => Promise.reject(wrapped) },
  });
  const result = adapter.transaction(async () => {});
  await expect(result).rejects.toBeInstanceOf(ConstraintViolationError);
  await expect(result).rejects.toMatchObject({ constraint: 'test_reservation_unique', cause: wrapped });
});

const isolationLevel = 'read_committed';
const begin = 'BEGIN ISOLATION LEVEL read committed';
const insert = 'INSERT INTO records (id) VALUES ($1) RETURNING id';

it('runs a Pool transaction from a bundle without installed dependencies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-postgres-bundle-'));
  try {
    const outfile = join(dir, 'consumer.cjs');
    await build({
      stdin: {
        resolveDir: fileURLToPath(new URL('.', import.meta.url)),
        contents: `
          import assert from 'node:assert/strict';
          import { EventEmitter } from 'node:events';
          import { Pool } from 'pg';
          import { drizzle } from 'drizzle-orm/node-postgres';
          import { drizzleAdapter, postgresTransaction } from './drizzle/index.ts';
          const statements = [];
          const pool = new Pool();
          pool.connect = async () => Object.assign(new EventEmitter(), {
            async query(text) {
              statements.push(text);
              return { command: text, rows: [], rowCount: 0 };
            },
            release() {},
          });
          const adapter = drizzleAdapter({ dialect: 'postgres', db: drizzle(pool) });
          adapter.transaction(async (tx) => {
            await postgresTransaction(tx).query('SELECT 1');
          }).then(() => assert.deepEqual(statements, ['BEGIN', 'SELECT 1', 'COMMIT']));
        `,
      },
      bundle: true,
      platform: 'node',
      external: ['pg-native'],
      outfile,
    });
    execFileSync(process.execPath, [outfile], { cwd: dir, env: { ...process.env, NODE_PATH: '' }, timeout: 10_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

function fixture(
  onStatement?: (text: string) => void,
  cache?: { onMutate: (entry: { tables: string[] }) => void },
  writeStatement = insert,
) {
  const statements: string[] = [];
  const pending: unknown[] = [];
  const committed: unknown[] = [];
  const commit = vi.fn(async () => 'COMMIT');
  const release = vi.fn();
  const query = vi.fn<PostgresClient['query']>(async (input, params) => {
    const text = typeof input === 'string' ? input : input.text;
    const values = params ?? (typeof input === 'string' ? undefined : input.values);
    statements.push(text);
    onStatement?.(text);
    let command = text.split(' ')[0];
    if (text === writeStatement) pending.push(values![0]);
    if (text === 'COMMIT') {
      command = await commit();
      if (command === 'COMMIT') committed.push(...pending);
    }
    if (text === 'ROLLBACK' || text === 'COMMIT') pending.length = 0;
    const rows = text.includes('RETURNING') ? [{ id: values![0] }] : [];
    return { command, rows, rowCount: command === 'UPDATE' ? 3 : rows.length || null };
  });
  const client = Object.assign(new EventEmitter(), { query, release });
  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(() => { throw new Error('Unexpected pool query'); }),
    end: vi.fn(),
    totalCount: 1,
  };
  const db = drizzle(pool as unknown as Pool);
  // The pinned Drizzle 0.35 driver predates the cache option. Supply the session hook from 0.45.
  if (cache) Reflect.get(db, 'session').options.cache = cache;
  const adapter = drizzleAdapter({ dialect: 'postgres', db });
  return { adapter, client, pool, commit, statements, pending, committed, release };
}

it('shares one checkout across native SQL, Drizzle and rawSql, passing through pg values and counts', async () => {
  const { adapter, client, pool, statements, committed, release } = fixture();
  const values = [['first', 'second'], null, false, new Date(0), { field: 'value' }] as const;
  const update = 'UPDATE records SET note=$2, active=$3, created=$4, data=$5 WHERE id=ANY($1) OR parent=ANY($1)';
  expect(adapter.capabilities.transactions.postgresTransaction).toBe(true);
  const value = await adapter.transaction(async (tx) => {
    const native = postgresTransaction(tx);
    expect(native.drizzle).toBeInstanceOf(NodePgTransaction);
    expect(is(native.drizzle, PgTransaction)).toBe(true);
    expect(await native.query(update, values)).toEqual({ rows: [], rowCount: 3 });
    expect(client.query.mock.calls[1][1]).toBe(values);
    await tx.rawSql!.execute('SELECT ?', [1]);
    await native.drizzle.execute(sql`SELECT 2`);
    expect(await native.query('SET LOCAL statement_timeout = 500')).toEqual({ rows: [], rowCount: null });
    return native.query<{ id: string }>(insert, ['first']);
  }, { isolationLevel });
  expect(value).toEqual({ rows: [{ id: 'first' }], rowCount: 1 });
  expect(committed).toEqual(['first']);
  expect(statements).toEqual([begin, update, 'SELECT $1', 'SELECT 2', 'SET LOCAL statement_timeout = 500', insert, 'COMMIT']);
  expect(pool.connect).toHaveBeenCalledTimes(1);
  expect(release.mock.calls).toEqual([[false]]);
});

it.each(['commit', 'rollback', 'unknown'] as const)('clears a raw write from the cache after %s', async (outcome) => {
  const cached = new Map([['records', 'old']]);
  const cache = { onMutate: vi.fn(({ tables }: { tables: string[] }) => {
    for (const table of tables) cached.delete(table);
  }) };
  const { adapter, commit, committed } = fixture(undefined, cache);
  const failure = new Error('transaction interrupted');
  if (outcome === 'unknown') commit.mockRejectedValueOnce(failure);
  const result = adapter.transaction(async (tx) => {
    const pg = postgresTransaction(tx);
    await pg.query('SELECT 1', undefined, { tables: [] });
    await pg.query(insert, ['first'], { tables: ['records'] });
    expect(cached.get('records')).toBe('old');
    if (outcome === 'rollback') throw failure;
  });
  if (outcome === 'commit') await result;
  else if (outcome === 'rollback') await expect(result).rejects.toBe(failure);
  else await expect(result).rejects.toBeInstanceOf(CommitOutcomeUnknownError);
  expect(committed).toEqual(outcome === 'commit' ? ['first'] : []);
  expect(cached.get('records')).toBe(outcome === 'rollback' ? 'old' : undefined);
  expect(cache.onMutate.mock.calls).toEqual(outcome === 'rollback' ? [] : [[{ tables: ['records'] }]]);
});

it('refuses to send raw SQL without declared tables when a cache is configured', async () => {
  const { adapter, statements } = fixture(undefined, { onMutate: vi.fn() });
  await expect(adapter.transaction(async (tx) => postgresTransaction(tx).query(insert, ['first'])))
    .rejects.toThrow('Declare the tables affected by raw SQL');
  expect(statements).toEqual(['BEGIN', 'ROLLBACK']);
});

it.each([
  ['missing', undefined],
  ['sparse', { tables: new Array<string>(1) }],
] as const)('reports a non-retryable error for a %s table declaration', async (_label, options) => {
  const { adapter, statements } = fixture(undefined, { onMutate: vi.fn() });
  const result = adapter.transaction(async (tx) => postgresTransaction(tx).query(insert, ['first'], options));
  await expect(result).rejects.toMatchObject({ options: { retryable: false } });
  expect(statements).toEqual(['BEGIN', 'ROLLBACK']);
});

it.each(['records', ' '])('clears the cache key %j for a prefixed Drizzle table', async (name) => {
  const table = pgTableCreator((tableName) => `test_${tableName}`)(name, { id: text('id') });
  const cacheKey = Reflect.get(table, Symbol.for('drizzle:BaseName')) as string;
  const write = `INSERT INTO "${getTableName(table)}" (id) VALUES ($1) RETURNING id`;
  const cached = new Map([[cacheKey, 'old']]);
  const { adapter, committed } = fixture(undefined, {
    onMutate({ tables }) {
      for (const table of tables) cached.delete(table);
    },
  }, write);
  const read = () => cached.get(cacheKey) ?? committed.at(-1);
  expect(read()).toBe('old');
  await adapter.transaction(async (tx) => {
    await postgresTransaction(tx).query(write, ['new'], { tables: [name] });
    expect(read()).toBe('old');
  });
  expect(read()).toBe('new');
});

it('revokes access before COMMIT and guards even captured Drizzle queries on a reused client', async () => {
  const { adapter, statements, commit } = fixture();
  const escaped = await adapter.transaction(async (tx) => {
    const native = postgresTransaction(tx);
    const saved = native.drizzle;
    commit.mockImplementationOnce(async () => {
      expect(() => postgresTransaction(tx)).toThrow(PostgresTransactionUnavailableError);
      expect(() => native.drizzle).toThrow(PostgresTransactionUnavailableError);
      return 'COMMIT';
    });
    return { native, saved, prepared: saved.execute(sql`SELECT 1`) };
  });
  await adapter.transaction(async () => {
    await expect(escaped.native.query('SELECT 1')).rejects.toBeInstanceOf(PostgresTransactionUnavailableError);
    await expect(escaped.saved.execute(sql`SELECT 1`).execute()).rejects.toThrow();
    await expect(escaped.prepared.execute()).rejects.toThrow();
  });
  expect(statements).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
});

it('refuses other adapters and Drizzle without a node-postgres pool', async () => {
  const memory = memoryAdapter();
  expect(memory.capabilities.transactions.postgresTransaction).toBeFalsy();
  await memory.transaction(async (tx) => {
    expect(() => postgresTransaction(tx)).toThrow(PostgresTransactionUnavailableError);
  });
  const adapter = drizzleAdapter({ db: drizzle.mock(), dialect: 'postgres' });
  expect(adapter.capabilities.transactions.postgresTransaction).toBe(false);
  await expect(adapter.transaction(async () => {}, { isolationLevel, commitDeadlineMs: 1 }))
    .rejects.toThrow('commit control');
});

it.each(['callback', 'abort', 'deadline'])('rolls back and releases on a pre-dispatch %s failure', async (mode) => {
  const { adapter, statements, committed, pending, release } = fixture();
  const failure = new Error('cancel transaction');
  const controller = new AbortController();
  const result = adapter.transaction(async (tx) => {
    await postgresTransaction(tx).query(insert, ['first']);
    if (mode === 'callback') throw failure;
    if (mode === 'abort') controller.abort(failure);
  }, { isolationLevel, signal: controller.signal, commitDeadlineMs: mode === 'deadline' ? 0 : undefined });
  if (mode === 'deadline') await expect(result).rejects.toThrow('expired before dispatch');
  else await expect(result).rejects.toBe(failure);
  expect(statements).toEqual([begin, insert, 'ROLLBACK']);
  expect([committed, pending]).toEqual([[], []]);
  expect(release.mock.calls).toEqual([[false]]);
});

it.each([false, true])('preserves a query failure when rollback failure is %s', async (rollbackFails) => {
  const failure = new Error('statement failed');
  const { adapter, statements, release } = fixture((text) => {
    if (text === insert) throw failure;
    if (text === 'ROLLBACK' && rollbackFails) throw new Error('rollback failed');
  });
  const result = adapter.transaction(async (tx) => postgresTransaction(tx).query(insert, ['first']));
  await expect(result).rejects.toBe(failure);
  expect(statements).toEqual(['BEGIN', insert, 'ROLLBACK']);
  expect(release.mock.calls).toEqual([[rollbackFails]]);
});

it.each(['deadline', 'abort', 'disconnect', 'rejection'])('discards the checkout after COMMIT %s', async (mode) => {
  vi.useFakeTimers();
  try {
    const { adapter, client, statements, commit, release } = fixture();
    const controller = new AbortController();
    const failure = new Error('lost acknowledgement');
    let sent!: () => void;
    const dispatched = new Promise<void>((resolve) => { sent = resolve; });
    let rejectLate!: (error: Error) => void;
    commit.mockImplementation(() => new Promise<string>((_, reject) => {
      rejectLate = reject;
      sent();
    }));
    const result = adapter.transaction(async () => 'provisional', {
      isolationLevel, signal: controller.signal, commitDeadlineMs: Date.now() + 100,
    });
    const check = expect(result).rejects.toBeInstanceOf(CommitOutcomeUnknownError);
    await dispatched;
    if (mode === 'deadline') await vi.advanceTimersByTimeAsync(100);
    if (mode === 'abort') controller.abort(failure);
    if (mode === 'disconnect') client.emit('error', failure);
    if (mode === 'rejection') rejectLate(failure);
    await check;
    await expect(result).rejects.toMatchObject({ options: { retryable: false } });
    rejectLate(failure);
    expect(statements).toEqual([begin, 'COMMIT']);
    expect(release.mock.calls).toEqual([[true]]);
    expect(client.listenerCount('error')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [uniqueViolation('constraint'), ConstraintViolationError],
  [Object.assign(new Error('serialization'), { severity: 'ERROR', code: '40001' }), SerializationFailureError],
] as const)('normalizes a confirmed COMMIT rejection %s', async (error, expected) => {
  const { adapter, commit } = fixture();
  commit.mockRejectedValueOnce(error);
  const result = adapter.transaction(async () => {});
  await expect(result).rejects.toBeInstanceOf(expected);
  await expect(result).rejects.toMatchObject({ cause: error });
});

it('does not publish the result when the server answers COMMIT with ROLLBACK', async () => {
  const { adapter, commit } = fixture();
  commit.mockResolvedValueOnce('ROLLBACK');
  await expect(adapter.transaction(async () => 'provisional')).rejects.toThrow('rolled back at COMMIT');
});

it.each([true, false])('requires a savepoint producer to finish before commit (finished: %s)', async (finished) => {
  const { adapter, statements, committed } = fixture();
  const result = adapter.transaction(async (tx) => {
    const session = postgresTransaction(tx).drizzle._.session;
    const { client } = session as unknown as { client: Pick<PostgresClient, 'query'> };
    const send = client.query;
    client.query = async () => { throw new Error('session held'); };
    await send.call(client, { text: 'SAVEPOINT producer' });
    await send.call(client, { text: insert, values: ['job'] });
    if (finished) {
      await send.call(client, { text: 'RELEASE SAVEPOINT producer' });
      client.query = send;
    }
  });
  if (finished) await result;
  else await expect(result).rejects.toBeInstanceOf(TransactionError);
  expect(statements).toEqual(['BEGIN', 'SAVEPOINT producer', insert,
    ...(finished ? ['RELEASE SAVEPOINT producer', 'COMMIT'] : ['ROLLBACK'])]);
  expect(committed).toEqual(finished ? ['job'] : []);
});
