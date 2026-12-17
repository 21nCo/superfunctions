import { randomUUID } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { sqliteTable, text as sqliteText } from 'drizzle-orm/sqlite-core';
import { Kysely, PostgresDialect, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OperationNotSupportedError, NotFoundError } from '../adapter/errors.js';
import { wrapWithRowLevelNamespace } from '../adapter/row-level-namespace.js';
import type { Adapter, TransactionAdapter, WhereClause } from '../adapter/types.js';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { memoryAdapter } from '../adapters/memory/index.js';
import { prismaAdapter } from '../adapters/prisma/index.js';
import { connectionString, createPool } from '../../test-support/postgres-fixture.js';

const model = 'records';
const original = 'Café';
const exact = (value: string): WhereClause => ({ field: 'id', operator: 'eq_exact', value });
const record = (id: string, __ns = 'workspace') => ({ id, __ns, label: 'original' });

interface Fixture {
  adapter: Adapter;
  close: () => void | Promise<void>;
}

function openSqlite(orm: 'Drizzle' | 'Kysely'): Fixture {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE records (id TEXT COLLATE NOCASE, __ns TEXT COLLATE NOCASE, label TEXT)');
  if (orm === 'Drizzle') {
    const records = sqliteTable(model, { id: sqliteText('id'), __ns: sqliteText('__ns'), label: sqliteText('label') });
    const db = drizzleSqlite(sqlite, { schema: { records } });
    return { adapter: drizzleAdapter({ db, dialect: 'sqlite' }), close: () => { sqlite.close(); } };
  }
  const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
  return { adapter: kyselyAdapter({ db, dialect: 'sqlite', schema: { records: model } }), close: () => db.destroy() };
}

async function openPostgres(orm: 'Drizzle' | 'Kysely', { database, icu = true }: {
  database?: string;
  icu?: boolean;
} = {}) {
  const pool = createPool(database);
  const table = `sf_exact_${randomUUID().replaceAll('-', '')}`;
  const collation = `${table}_ci`;
  const collate = icu ? ` COLLATE ${collation}` : '';
  try {
    const createCollation = icu
      ? `CREATE COLLATION ${collation} (provider = icu, locale = 'und-u-ks-level1', deterministic = false);`
      : '';
    await pool.query(`${createCollation}
      CREATE TABLE ${table} (id TEXT${collate}, __ns TEXT${collate}, label TEXT)`);
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const db = drizzle(pool, { schema: {
      records: pgTable(table, { id: pgText('id'), __ns: pgText('__ns'), label: pgText('label') }),
    } });
    const adapter = orm === 'Drizzle' ? drizzleAdapter({ db, dialect: 'postgres' }) : kyselyAdapter({
      db: new Kysely({ dialect: new PostgresDialect({ pool }) }),
      dialect: 'postgres',
      schema: { records: table },
    });
    return {
      adapter, pool, table,
      async close() {
        try {
          const dropCollation = icu ? ` DROP COLLATION ${collation};` : '';
          await pool.query(`DROP TABLE ${table};${dropCollation}`);
        } finally {
          await pool.end();
        }
      },
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

const adapters = [
  { name: 'memory', open: (): Fixture => {
    const adapter = memoryAdapter();
    return { adapter, close: () => adapter.close() };
  }, collating: [], skip: false },
  ...(['Drizzle', 'Kysely'] as const).flatMap((orm) => [
    { name: `${orm} SQLite`, open: () => openSqlite(orm), collating: ['café'], skip: false },
    { name: `${orm} Postgres`, open: () => openPostgres(orm), collating: ['café', 'Cafe', 'Cafe\u0301'], skip: !connectionString },
  ]),
];

describe.each(adapters)('$name exact text contract', ({ open, collating, skip }) => {
  let fixture: Fixture;
  beforeEach(async () => { fixture = await open(); });
  afterEach(async () => { await fixture?.close(); });

  it.skipIf(skip)('uses one exact predicate for reads, counts and conditional writes', async () => {
    const { adapter } = fixture;
    expect(adapter.capabilities.operations.exactStringEquality).toBe(true);
    await adapter.create({ model, data: record(original) });

    for (const alias of ['café', 'Cafe', 'Cafe\u0301', original + ' ', original + '\u{1F680}']) {
      const where = [exact(alias)];
      expect(await adapter.count({ model, where: [{ ...where[0], operator: 'eq' }] }))
        .toBe(collating.includes(alias) ? 1 : 0);
      expect(await adapter.findOne({ model, where })).toBeNull();
      expect(await adapter.findMany({ model, where })).toEqual([]);
      expect(await adapter.updateMany({ model, where, data: { label: 'changed' } })).toBe(0);
      await expect(adapter.update({ model, where, data: { label: 'changed' } })).rejects.toBeInstanceOf(NotFoundError);
      expect(await adapter.deleteMany({ model, where })).toBe(0);
      await adapter.delete({ model, where });
    }

    expect(await adapter.findOne({ model, where: [exact(original)] })).toMatchObject({ label: 'original' });
    expect(await adapter.findOne({ model, where: [exact(original + '\0suffix')] })).toBeNull();
    await expect(adapter.findOne({ model, where: [exact('\ud800')] })).rejects.toThrow('well-formed string');
    await expect(adapter.upsert({
      model, where: [exact(original)], create: record(original), update: { label: 'changed' },
    })).rejects.toBeInstanceOf(OperationNotSupportedError);

    const change = async (db: Adapter | TransactionAdapter) => {
      const where = [exact(original)];
      expect(await db.update({ model, where, data: { label: 'updated' } })).toMatchObject({ label: 'updated' });
      expect(await db.count({ model, where })).toBe(1);
      await db.delete({ model, where });
    };
    if (adapter.capabilities.transactions.supported) await adapter.transaction(change);
    else await change(adapter);
    expect(await adapter.count({ model })).toBe(0);
  });

  it.skipIf(skip)('keeps exact matching and the namespace fence across mixed connectors', async () => {
    const { adapter } = fixture;
    const scoped = wrapWithRowLevelNamespace(adapter, { enabled: true });
    await adapter.create({ model, data: record(original) });
    await adapter.create({ model, data: record('outside', 'Workspace') });
    await adapter.create({ model, data: { ...record('ignored'), label: 'different' } });
    const scope = { model, namespace: 'workspace', where: [
      exact(original),
      { ...exact('outside'), connector: 'OR' as const },
      { ...exact('ignored'), connector: 'OR' as const },
      { field: 'label', operator: 'eq' as const, value: 'original' },
    ] };
    expect(await scoped.updateMany({ ...scope, data: { label: 'temporary' } })).toBe(1);
    expect(await scoped.deleteMany({
      ...scope, where: [exact(original), { ...exact('outside'), connector: 'OR' }],
    })).toBe(1);
    expect(await adapter.findMany({ model, orderBy: [{ field: 'id', direction: 'asc' }] }))
      .toEqual([{ ...record('ignored'), label: 'different' }, record('outside', 'Workspace')]);
  });
});

it.skipIf(!isBuiltin('node:sqlite'))('rejects an unknown exact column even with SQLite double-quoted literals enabled', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: true });
  const database = {
    close: () => sqlite.close(),
    prepare(query: string) {
      const statement = sqlite.prepare(query);
      const all = (params: ReadonlyArray<unknown>) => statement.all(...params as Parameters<typeof statement.all>);
      return {
        reader: false,
        all,
        run: (params: ReadonlyArray<unknown>) => statement.run(...params as Parameters<typeof statement.run>),
        iterate: (params: ReadonlyArray<unknown>) => all(params).values(),
      };
    },
  };
  const db = new Kysely({ dialect: new SqliteDialect({ database }) });
  try {
    expect(sqlite.prepare('SELECT "unresolved" AS result').get()).toMatchObject({ result: 'unresolved' });
    sqlite.exec('CREATE TABLE records (id TEXT)');
    sqlite.prepare('INSERT INTO records VALUES (?)').run(original);
    const adapter = kyselyAdapter({ db, dialect: 'sqlite', schema: { records: model } });
    await expect(adapter.deleteMany({
      model, where: [{ field: 'missing', operator: 'eq_exact', value: 'missing' }],
    })).rejects.toThrow('no such column');
    expect(sqlite.prepare('SELECT id FROM records').all()).toEqual([{ id: original }]);
  } finally {
    await db.destroy();
  }
});

it('preserves Kysely field resolution for bare and qualified exact SQLite identifiers', async () => {
  const { adapter, close } = openSqlite('Kysely');
  try {
    await adapter.rawSql!.execute('ALTER TABLE records ADD COLUMN "id " TEXT');
    await adapter.create({ model, data: { ...record(original), 'id ': 'different' } });
    const where: WhereClause[] = [{ field: 'id ', operator: 'eq_exact', value: original }];
    expect(await adapter.deleteMany({ model, where })).toBe(0);
    expect(await adapter.count({ model, where: [{ ...where[0], value: 'different' }] })).toBe(1);

    const qualified = { ...where[0], field: 'records.id ', value: original };
    expect(await adapter.count({ model, where: [{ ...qualified, operator: 'eq' }] })).toBe(1);
    expect(await adapter.deleteMany({ model, where: [qualified] })).toBe(1);
  } finally {
    await close();
  }
});

describe.skipIf(!connectionString)('Postgres replacement race', () => {
  it.each(['Drizzle', 'Kysely'] as const)('%s rechecks the actual ID after a concurrent update', async (orm) => {
    const { adapter, pool, table, close } = await openPostgres(orm);
    try {
      await adapter.create({ model, data: record(original) });
      const writer = await pool.connect();
      let pending: Promise<number> | undefined;
      try {
        await writer.query('BEGIN');
        await writer.query(`UPDATE ${table} SET id = $1`, ['cafe']);
        pending = adapter.updateMany({ model, where: [exact(original)], data: { label: 'changed' } });
        void pending.catch(() => {});
        // Wait until the guarded update is blocked by the transaction replacing the ID.
        const deadline = Date.now() + 2_000;
        let blocked = false;
        while (!blocked && Date.now() < deadline) {
          const result = await writer.query(`SELECT EXISTS (
            SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          ) AS blocked`);
          blocked = result.rows[0].blocked;
          if (!blocked) await delay(10);
        }
        expect(blocked).toBe(true);
        await writer.query('COMMIT');
        expect(await pending).toBe(0);
        expect(await adapter.findOne({ model, where: [exact('cafe')] })).toMatchObject({ label: 'original' });
      } finally {
        await writer.query('ROLLBACK').finally(() => writer.release());
        await Promise.allSettled([pending]);
      }
    } finally {
      await close();
    }
  }, 12_000);
});

it.skipIf(!connectionString)('compares SQL_ASCII text in the presence of non-UTF-8 stored bytes', async () => {
  const admin = createPool();
  const database = `sf_exact_ascii_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  try {
    await admin.query(`CREATE DATABASE ${database} TEMPLATE template0
      ENCODING 'SQL_ASCII' LOCALE_PROVIDER libc LC_COLLATE 'C' LC_CTYPE 'C'`);
    created = true;
    for (const orm of ['Drizzle', 'Kysely'] as const) {
      const { adapter, pool, table, close } = await openPostgres(orm, { database, icu: false });
      try {
        await pool.query(`INSERT INTO ${table} (id) VALUES
          ('valid'), (convert_from(decode('e9', 'hex'), 'SQL_ASCII'))`);
        const scope = { model, where: [exact('valid')] };
        expect(await adapter.count(scope)).toBe(1);
        expect(await adapter.updateMany({ ...scope, data: { label: 'updated' } })).toBe(1);
        expect(await adapter.deleteMany(scope)).toBe(1);
        expect(await adapter.count({ model })).toBe(1);
      } finally {
        await close();
      }
    }
  } finally {
    try {
      if (created) await admin.query(`DROP DATABASE ${database}`);
    } finally {
      await admin.end();
    }
  }
}, 15_000);

it.each([
  ['Prisma', (delegate: object) => prismaAdapter({ prisma: { records: delegate }, provider: 'postgresql', modelMap: { records: model } })],
  ['Drizzle MySQL', (db: object) => drizzleAdapter({ db, dialect: 'mysql' })],
  ['Kysely MySQL', (db: object) => kyselyAdapter({ db, dialect: 'mysql', schema: { records: model } })],
] as const)('%s refuses exact predicates before dispatch', async (_name, open) => {
  const dispatched = vi.fn(() => { throw new Error('Unexpected query'); });
  const adapter = open({
    findFirst: dispatched, select: dispatched, selectFrom: dispatched,
    update: dispatched, updateMany: dispatched, updateTable: dispatched,
    delete: dispatched, deleteMany: dispatched, deleteFrom: dispatched,
    insert: dispatched, insertInto: dispatched, upsert: dispatched,
  });
  expect(adapter.capabilities.operations.exactStringEquality).toBeFalsy();
  const scope = { model, where: [exact(original)] };
  await expect(adapter.findOne(scope)).rejects.toBeInstanceOf(OperationNotSupportedError);
  await expect(adapter.update({ ...scope, data: { label: 'changed' } })).rejects.toBeInstanceOf(OperationNotSupportedError);
  await expect(adapter.updateMany({ ...scope, data: { label: 'changed' } })).rejects.toBeInstanceOf(OperationNotSupportedError);
  await expect(adapter.delete(scope)).rejects.toBeInstanceOf(OperationNotSupportedError);
  await expect(adapter.deleteMany(scope)).rejects.toBeInstanceOf(OperationNotSupportedError);
  await expect(adapter.upsert({ ...scope, create: record(original), update: {} })).rejects.toBeInstanceOf(OperationNotSupportedError);
  expect(dispatched).not.toHaveBeenCalled();
});
