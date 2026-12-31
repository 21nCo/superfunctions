import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { int, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { drizzle as drizzleMysqlProxy } from 'drizzle-orm/mysql-proxy';
import { integer as pgInteger, pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Adapter, type OrderBy, wrapWithRowLevelNamespace, wrapWithSchema } from '../index.js';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { memoryAdapter } from '../adapters/memory/index.js';
import { prismaAdapter } from '../adapters/prisma/index.js';

const model = 'items';
const createTable = 'CREATE TABLE items (id TEXT PRIMARY KEY, __ns TEXT, a INTEGER, b TEXT)';
const by = (field: string, direction: OrderBy['direction'], nulls?: OrderBy['nulls']): OrderBy => ({ field, direction, nulls });
const byId = by('id', 'asc');

// Inserted out of order. Negative, zero and empty values catch a comparison that reads NULL as 0 or ''.
const rows = [
  { id: 'r4', a: 2, b: null },
  { id: 'r1', a: null, b: 'x' },
  { id: 'r6', a: -1, b: '' },
  { id: 'r3', a: 2, b: 'x' },
  { id: 'r7', a: 0, b: null },
  { id: 'r2', a: null, b: null },
  { id: 'r5', a: null, b: '' },
];

const vectors: Array<[name: string, orderBy: OrderBy[], ids: string[]]> = [
  ['number asc, nulls first', [by('a', 'asc', 'first'), byId], ['r1', 'r2', 'r5', 'r6', 'r7', 'r3', 'r4']],
  ['number asc, nulls last', [by('a', 'asc', 'last'), byId], ['r6', 'r7', 'r3', 'r4', 'r1', 'r2', 'r5']],
  ['number desc, nulls first', [by('a', 'desc', 'first'), byId], ['r1', 'r2', 'r5', 'r3', 'r4', 'r7', 'r6']],
  ['number desc, nulls last', [by('a', 'desc', 'last'), byId], ['r3', 'r4', 'r7', 'r6', 'r1', 'r2', 'r5']],
  ['text asc, nulls first', [by('b', 'asc', 'first'), byId], ['r2', 'r4', 'r7', 'r5', 'r6', 'r1', 'r3']],
  ['text asc, nulls last', [by('b', 'asc', 'last'), byId], ['r5', 'r6', 'r1', 'r3', 'r2', 'r4', 'r7']],
  ['text desc, nulls first', [by('b', 'desc', 'first'), byId], ['r2', 'r4', 'r7', 'r1', 'r3', 'r5', 'r6']],
  ['text desc, nulls last', [by('b', 'desc', 'last'), byId], ['r1', 'r3', 'r5', 'r6', 'r2', 'r4', 'r7']],
  ['a different placement on each term', [by('a', 'desc', 'last'), by('b', 'asc', 'first'), byId],
    ['r4', 'r3', 'r7', 'r6', 'r2', 'r5', 'r1']],
];

interface Fixture { adapter: Adapter; close: () => Promise<unknown> }

const sqliteItems = sqliteTable(model, {
  id: text('id').primaryKey(), __ns: text('__ns'), a: integer('a'), b: text('b'),
});

// `a` ascending without `nulls`. The memory adapter compares NULL as 0.
const nullsFirstIds = ['r1', 'r2', 'r5', 'r6', 'r7', 'r3', 'r4'];
const nullsLastIds = ['r6', 'r7', 'r3', 'r4', 'r1', 'r2', 'r5'];

const fixtures: Array<[name: string, open: () => Promise<Fixture>, unsetIds: string[]]> = [
  ['memory', async () => {
    const adapter = memoryAdapter();
    return { adapter, close: () => adapter.close() };
  }, ['r6', 'r1', 'r2', 'r5', 'r7', 'r3', 'r4']],
  ['Drizzle SQLite', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(createTable);
    const db = drizzleSqlite(sqlite, { schema: { items: sqliteItems } });
    return { adapter: drizzleAdapter({ db, dialect: 'sqlite' }), close: async () => sqlite.close() };
  }, nullsFirstIds],
  ['Drizzle D1', async () => {
    const mf = new Miniflare({
      cf: false, compatibilityDate: '2025-11-13', modules: true, script: 'export default {}', d1Databases: { DB: 'null-placement' },
    });
    const binding = await mf.getD1Database('DB');
    await binding.prepare(createTable).run();
    const db = drizzleD1(binding as unknown as Parameters<typeof drizzleD1>[0], { schema: { items: sqliteItems } });
    return { adapter: drizzleAdapter({ db, dialect: 'sqlite' }), close: () => mf.dispose() };
  }, nullsFirstIds],
  ['Drizzle PostgreSQL', async () => {
    const client = new PGlite();
    await client.exec(createTable);
    const items = pgTable(model, {
      id: pgText('id').primaryKey(), __ns: pgText('__ns'), a: pgInteger('a'), b: pgText('b'),
    });
    const db = drizzlePglite(client, { schema: { items } });
    return { adapter: drizzleAdapter({ db, dialect: 'postgres' }), close: () => client.close() };
  }, nullsLastIds],
];

async function findIds(db: Adapter, orderBy: OrderBy[], page: { limit?: number; offset?: number; namespace?: string } = {}) {
  return (await db.findMany<{ id: string }>({ model, where: [], orderBy, ...page })).map(({ id }) => id);
}

describe.each(fixtures)('NULL placement on %s', (_name, open, unsetIds) => {
  let fixture: Fixture;
  let db: Adapter;
  beforeAll(async () => {
    fixture = await open();
    db = fixture.adapter;
    await db.createMany({ model, data: rows });
  }, 30_000);
  afterAll(async () => { await fixture?.close(); });

  it('reports the capability', () => {
    expect(db.capabilities.operations.orderNullPlacement).toBe(true);
  });

  it.each(vectors)('orders %s', async (_case, orderBy, ids) => {
    expect(await findIds(db, orderBy)).toEqual(ids);
    expect(await findIds(db, orderBy, { limit: 3, offset: 2 })).toEqual(ids.slice(2, 5));
  });

  it('keeps its default order when nulls is unset', async () => {
    expect(await findIds(db, [by('a', 'asc'), byId])).toEqual(unsetIds);
    expect(await findIds(db, [{ field: 'a', direction: 'asc' }, byId])).toEqual(unsetIds);
  });

  it('rejects any other value', async () => {
    for (const nulls of ['FIRST', '', null]) {
      await expect(findIds(db, [{ ...by('a', 'asc'), nulls } as unknown as OrderBy])).rejects.toThrow(TypeError);
    }
  });

  it('keeps the placement through the namespace and schema wrappers', async () => {
    const namespace = 'tenant-a';
    const scoped = wrapWithSchema(wrapWithRowLevelNamespace(db, { enabled: true }), {
      items: {
        modelName: model,
        fields: { id: { type: 'string', required: true }, a: { type: 'number' }, b: { type: 'string' } },
      },
    });
    await scoped.createMany({ model, namespace, data: [{ id: 't1', a: 1 }, { id: 't2', a: null }, { id: 't3', a: 3 }] });
    try {
      expect(await findIds(scoped, [by('a', 'asc', 'last')], { namespace })).toEqual(['t1', 't3', 't2']);
      expect(await findIds(scoped, [by('a', 'desc', 'first')], { namespace })).toEqual(['t2', 't3', 't1']);
    } finally {
      await scoped.deleteMany({ model, where: [], namespace });
    }
  });
});

it('treats a missing field as NULL in the memory adapter', async () => {
  const db = memoryAdapter();
  await db.createMany({ model, data: [{ id: 'r1', a: 1 }, { id: 'r2' }, { id: 'r3', a: null }] });
  expect(await findIds(db, [by('a', 'asc', 'last'), by('id', 'desc')])).toEqual(['r1', 'r3', 'r2']);
});

it('treats a missing field named like an Object property as NULL in the memory adapter', async () => {
  const db = memoryAdapter();
  await db.createMany({ model, data: [{ id: 'r1', toString: 'x' }, { id: 'r2' }, { id: 'r3', toString: null }] });
  expect(await findIds(db, [by('toString', 'asc', 'last'), by('id', 'desc')])).toEqual(['r1', 'r3', 'r2']);
  expect(await findIds(db, [by('toString', 'asc', 'first'), by('id', 'desc')])).toEqual(['r3', 'r2', 'r1']);
});

it('compiles to an ISNULL prefix on Drizzle MySQL', async () => {
  const items = mysqlTable(model, { id: varchar('id', { length: 20 }).primaryKey(), a: int('a'), b: int('b') });
  const statements: string[] = [];
  const db = drizzleMysqlProxy(async (sql) => {
    statements.push(sql);
    return { rows: [] };
  }, { schema: { items }, mode: 'default' });
  const adapter = drizzleAdapter({ db, dialect: 'mysql' });
  expect(adapter.capabilities.operations.orderNullPlacement).toBe(true);

  const compiled = async (...orderBy: OrderBy[]) => {
    await adapter.findMany({ model, where: [], orderBy });
    return statements.pop()!.replace(/^.* order by /, '');
  };
  expect(await compiled(by('a', 'asc', 'first'))).toBe('isnull(`items`.`a`) desc, `items`.`a` asc');
  expect(await compiled(by('a', 'asc', 'last'))).toBe('isnull(`items`.`a`) asc, `items`.`a` asc');
  expect(await compiled(by('a', 'desc', 'first'))).toBe('isnull(`items`.`a`) desc, `items`.`a` desc');
  expect(await compiled(by('a', 'desc', 'last'), by('b', 'asc'))).toBe('isnull(`items`.`a`) asc, `items`.`a` desc, `items`.`b` asc');
});

describe('adapters without the capability', () => {
  const connection = vi.fn(() => { throw new Error('The adapter used its connection'); });

  it.each<[string, Adapter]>([
    ['prisma', prismaAdapter({ provider: 'postgresql', prisma: { items: { findMany: connection } }, modelMap: { items: 'items' } })],
    ['kysely', kyselyAdapter({ db: { selectFrom: connection } as never, dialect: 'postgres', schema: { items: 'items' } })],
  ])('%s throws before any query', async (id, db) => {
    expect(db.capabilities.operations.orderNullPlacement).toBeUndefined();
    for (const nulls of ['first', 'last'] as const) {
      await expect(findIds(db, [byId, by('a', 'asc', nulls)])).rejects.toMatchObject({
        name: 'OperationNotSupportedError', message: expect.stringContaining(id),
      });
    }
    expect(connection).not.toHaveBeenCalled();
  });
});
