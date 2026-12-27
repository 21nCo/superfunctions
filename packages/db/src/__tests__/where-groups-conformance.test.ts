import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import type { Logger } from 'drizzle-orm';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { int, mysqlTable, timestamp, varchar } from 'drizzle-orm/mysql-core';
import { drizzle as drizzleMysqlProxy } from 'drizzle-orm/mysql-proxy';
import { integer as pgInteger, pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Adapter,
  type OrderBy,
  type WhereClause,
  type WhereGroup,
  WhereGroupLimitError,
  type WhereNode,
  wrapWithRowLevelNamespace,
} from '../index.js';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { memoryAdapter } from '../adapters/memory/index.js';

const model = 'items';
const clause = (field: string, operator: WhereClause['operator'], value: unknown): WhereClause => ({ field, operator, value });
const eq = (field: string, value: unknown) => clause(field, 'eq', value);
const orElse = (node: WhereClause): WhereClause => ({ ...node, connector: 'OR' });
const and = (...clauses: WhereNode[]): WhereGroup => ({ group: 'and', clauses });
const or = (...clauses: WhereNode[]): WhereGroup => ({ group: 'or', clauses });
const not = (...clauses: WhereNode[]): WhereGroup => ({ group: 'not', clauses });
/** `depth` groups around b = 1, alternating between a = 1 AND (...) and c = 1 OR (...). */
const nest = (depth: number): WhereNode => {
  if (depth === 0) return eq('b', 1);
  return depth % 2 ? or(eq('c', 1), nest(depth - 1)) : and(eq('a', 1), nest(depth - 1));
};

const rows = [
  { id: 'r1', a: 1, b: 1, c: 0 },
  { id: 'r2', a: 1, b: 0, c: 1 },
  { id: 'r3', a: 1, b: 0, c: 0 },
  { id: 'r4', a: 0, b: 1, c: 1 },
  { id: 'r5', a: 0, b: 0, c: 0 },
  { id: 'r6', a: 2, b: null, c: null },
];
const all = rows.map(({ id }) => id);

const byAThenIdDescending: OrderBy[] = [{ field: 'a', direction: 'asc' }, { field: 'id', direction: 'desc' }];

const vectors: Array<[name: string, where: WhereNode[], ids: string[], orderBy?: OrderBy[]]> = [
  ['a AND (b OR c)', [eq('a', 1), or(eq('b', 1), eq('c', 1))], ['r1', 'r2']],
  ['NOT (a OR b)', [not(or(eq('a', 1), eq('b', 1))), clause('b', 'ne', null)], ['r5']],
  ['NOT (a AND b)', [not(eq('a', 1), eq('b', 1)), clause('b', 'ne', null)], ['r2', 'r3', 'r4', 'r5']],
  ['a double negation', [not(not(eq('a', 1)))], ['r1', 'r2', 'r3']],
  ['(a AND b) OR (b AND c)', [or(and(eq('a', 1), eq('b', 1)), and(eq('b', 1), eq('c', 1)))], ['r1', 'r4']],
  ['a keyset with ascending and descending terms, after a = 1, id = r2',
    [or(clause('a', 'gt', 1), and(eq('a', 1), clause('id', 'lt', 'r2')))], ['r1', 'r6'], byAThenIdDescending],
  ['the same keyset from the start of the order',
    [or(clause('a', 'gt', 0), and(eq('a', 0), clause('id', 'lt', 'r5')))], ['r4', 'r3', 'r2', 'r1', 'r6'], byAThenIdDescending],
  ['depth 8', [nest(8)], ['r1', 'r2']],
  ['a group after a flat list', [eq('a', 1), orElse(eq('b', 1)), or(eq('c', 1), eq('id', 'r3'))], ['r2', 'r3', 'r4']],
  ['a flat OR after a group', [and(eq('a', 1), eq('b', 1)), orElse(eq('c', 1))], ['r1', 'r2', 'r4']],
  ['a group between flat clauses', [eq('b', 0), or(eq('a', 0), eq('c', 1)), orElse(eq('id', 'r1'))], ['r1', 'r2', 'r5']],
  ['connectors inside a group', [and(eq('a', 1), orElse(eq('b', 1)))], ['r1']],
  ['a connector on a group', [eq('a', 1), { ...or(eq('b', 1)), connector: 'OR' } as unknown as WhereNode], ['r1']],
  ['NULL in a comparison', [or(eq('b', 1), eq('c', 1))], ['r1', 'r2', 'r4']],
  ['NULL named beside a comparison', [or(eq('b', 1), eq('b', null))], ['r1', 'r4', 'r6']],
  ['NOT with an explicit NULL branch', [or(not(eq('b', 1)), eq('b', null))], ['r2', 'r3', 'r5', 'r6']],
  ['NOT (b IS NULL)', [not(eq('b', null))], ['r1', 'r2', 'r3', 'r4', 'r5']],
  ['NOT around icontains on NULL', [not(clause('__ns', 'icontains', 'x'))], all],
  ['NOT around LIKE and lists', [not(or(clause('id', 'ends_with', '1'), clause('id', 'in', ['r2', 'r3'])))], ['r4', 'r5', 'r6']],
  ['an empty and', [and()], all],
  ['an empty or', [or()], []],
  ['an empty not', [not()], []],
  ['empty groups inside groups', [or(and(eq('a', 0), and()), or())], ['r4', 'r5']],
  ['the flat fold (a OR b) AND c', [eq('a', 1), orElse(eq('b', 1)), eq('c', 1)], ['r2', 'r4']],
  ['the flat fold (a AND b) OR c', [eq('a', 1), eq('b', 1), orElse(eq('c', 1))], ['r1', 'r2', 'r4']],
];

interface Fixture { adapter: Adapter; close: () => Promise<unknown> }

const createTable = 'CREATE TABLE items (id TEXT PRIMARY KEY, __ns TEXT, a INTEGER, b INTEGER, c INTEGER)';

const openMemory = async (): Promise<Fixture> => {
  const adapter = memoryAdapter();
  return { adapter, close: () => adapter.close() };
};

const drizzleFixtures: Array<[name: string, open: (logger?: Logger) => Promise<Fixture>]> = [
  ['Drizzle SQLite', async (logger) => {
    const sqlite = new Database(':memory:');
    sqlite.exec(createTable);
    const items = sqliteTable(model, {
      id: text('id').primaryKey(), __ns: text('__ns'), a: integer('a'), b: integer('b'), c: integer('c'),
    });
    const db = drizzleSqlite(sqlite, { schema: { items }, logger });
    return { adapter: drizzleAdapter({ db, dialect: 'sqlite' }), close: async () => sqlite.close() };
  }],
  ['Drizzle PostgreSQL', async (logger) => {
    const client = new PGlite();
    await client.exec(createTable);
    const items = pgTable(model, {
      id: pgText('id').primaryKey(), __ns: pgText('__ns'), a: pgInteger('a'), b: pgInteger('b'), c: pgInteger('c'),
    });
    const db = drizzlePglite(client, { schema: { items }, logger });
    return { adapter: drizzleAdapter({ db, dialect: 'postgres' }), close: () => client.close() };
  }],
];

async function findIds(db: Adapter, where: WhereNode[], orderBy?: OrderBy[], namespace?: string): Promise<string[]> {
  const found = (await db.findMany<{ id: string }>({ model, where, orderBy, namespace })).map(({ id }) => id);
  return orderBy ? found : found.sort();
}

describe.each([['memory', openMemory] as (typeof drizzleFixtures)[number], ...drizzleFixtures])('where groups on %s', (_name, open) => {
  let fixture: Fixture;
  let db: Adapter;
  beforeAll(async () => { fixture = await open(); db = fixture.adapter; }, 30_000);
  afterAll(async () => { await fixture?.close(); });
  beforeEach(async () => {
    await db.deleteMany({ model, where: [] });
    await db.createMany({ model, data: rows });
  });

  it('reports the capability', () => {
    expect(db.capabilities.operations.whereGroups).toBe(true);
  });

  it.each(vectors)('selects the same rows for %s', async (_case, where, ids, orderBy) => {
    expect(await findIds(db, where, orderBy)).toEqual(ids);
    expect(await db.count({ model, where })).toBe(ids.length);
  });

  it('finds one row with a group', async () => {
    expect(await db.findOne({ model, where: [eq('a', 1), or(eq('c', 1), eq('id', 'none'))] })).toMatchObject({ id: 'r2' });
    expect(await db.findOne({ model, where: [and(eq('a', 0), eq('c', 9))] })).toBeNull();
  });

  it('applies groups to all matching rows in bulk writes', async () => {
    const where = [eq('a', 1), or(eq('b', 1), eq('c', 1))];
    expect(await db.updateMany({ model, where, data: { a: 7 } })).toBe(2);
    expect(await findIds(db, [eq('a', 7)])).toEqual(['r1', 'r2']);
    expect(await db.deleteMany({ model, where: [not(or(eq('a', 7), eq('a', 2)))] })).toBe(3);
    expect(await findIds(db, [])).toEqual(['r1', 'r2', 'r6']);
  });

  it('keeps groups inside the namespace', async () => {
    const scoped = wrapWithRowLevelNamespace(db, { enabled: true });
    for (const namespace of ['tenant-a', 'tenant-b']) {
      await scoped.createMany({ model, data: [{ id: `${namespace}-1`, a: 5 }, { id: `${namespace}-2`, a: 6 }], namespace });
    }
    const where = [eq('a', 5), orElse(eq('a', 6)), or(eq('a', 6), not(eq('id', 'none')))];
    expect(await findIds(scoped, where, undefined, 'tenant-a')).toEqual(['tenant-a-1', 'tenant-a-2']);
    expect(await scoped.deleteMany({ model, where, namespace: 'tenant-a' })).toBe(2);
    expect(await findIds(db, [clause('a', 'gte', 5)])).toEqual(['tenant-b-1', 'tenant-b-2']);
  });

  it('accepts 256 clauses and throws beyond either limit before any read or write', async () => {
    const repeat = (length: number) => Array.from({ length }, () => eq('a', 1));
    expect(await db.count({ model, where: [or(...repeat(256))] })).toBe(3);
    for (const [where, limit] of [[[nest(9)], 'depth'], [[or(...repeat(257))], 'clauses'], [[...repeat(100), or(...repeat(157))], 'clauses']] as const) {
      for (const run of [
        () => db.findMany({ model, where: [...where] }), () => db.count({ model, where: [...where] }),
        () => db.updateMany({ model, where: [...where], data: { a: 8 } }), () => db.deleteMany({ model, where: [...where] }),
      ]) {
        const error = await run().then(() => undefined, (reason: unknown) => reason);
        expect(error).toBeInstanceOf(WhereGroupLimitError);
        expect(error).toMatchObject({ limit });
      }
    }
    expect(await findIds(db, [])).toEqual(all);
    expect(await db.count({ model, where: [eq('a', 8)] })).toBe(0);
  });
});

describe.each(drizzleFixtures)('SQL-only behaviour on %s', (_name, open) => {
  const statements: string[] = [];
  let fixture: Fixture;
  beforeAll(async () => {
    fixture = await open({ logQuery: (sql) => { statements.push(sql); } });
    await fixture.adapter.createMany({ model, data: rows });
  }, 30_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(['update', 'delete'] as const)('refuses a grouped single-row %s before any SQL', async (operation) => {
    const { adapter } = fixture;
    statements.length = 0;
    for (const where of [[or(eq('a', 1), eq('b', 1))], [and()], [nest(9)]]) {
      await expect(adapter[operation]({ model, where, data: { a: 9 } })).rejects.toMatchObject({
        name: 'OperationNotSupportedError', message: expect.stringContaining('drizzle'),
      });
    }
    expect(statements).toEqual([]);
  });

  it('leaves NULL rows out of a negated comparison, as SQL does', async () => {
    // The memory adapter has no unknown value, so callers name the NULL case themselves.
    expect(await findIds(fixture.adapter, [not(eq('b', 1))])).toEqual(['r2', 'r3', 'r5']);
  });

  it('refuses groups in upsert, which cannot apply a filter', async () => {
    // A group beyond the limits gets the same error, not a limit error.
    for (const where of [[or(eq('id', 'r1'))], [nest(9)], [or(...Array.from({ length: 257 }, () => eq('id', 'r1')))]]) {
      await expect(fixture.adapter.upsert({ model, where, create: { id: 'r1' }, update: { a: 9 } }))
        .rejects.toMatchObject({ name: 'OperationNotSupportedError', message: expect.stringContaining('drizzle') });
    }
    expect(await findIds(fixture.adapter, [eq('a', 9)])).toEqual([]);
  });
});

it('runs long groups on D1, which limits how deep a condition can be', async () => {
  const mf = new Miniflare({
    cf: false, compatibilityDate: '2025-11-13', modules: true, script: 'export default {}', d1Databases: { DB: 'where-groups' },
  });
  try {
    const binding = await mf.getD1Database('DB');
    await binding.prepare('CREATE TABLE items (id TEXT PRIMARY KEY, a INTEGER)').run();
    const items = sqliteTable(model, { id: text('id').primaryKey(), a: integer('a') });
    const db = drizzleAdapter({ db: drizzleD1(binding as Parameters<typeof drizzleD1>[0], { schema: { items } }), dialect: 'sqlite' });
    await db.createMany({ model, data: [{ id: 'r1', a: 99 }, { id: 'r2', a: 100 }, { id: 'r3', a: null }] });
    const values = Array.from({ length: 100 }, (_, index) => index);
    expect(await findIds(db, [or(...values.map((value) => eq('a', value)))])).toEqual(['r1']);
    expect(await findIds(db, [and(...values.map((value) => clause('a', 'ne', value)))])).toEqual(['r2']);
    expect(await findIds(db, [or(...Array.from({ length: 256 }, () => eq('a', null)))])).toEqual(['r3']);
    // The deepest trees allowed, with the clauses spread over the levels and the nested group last, first or in the middle.
    for (const position of [32, 0, 16]) {
      for (const [join, field, ids] of [[or, 'a', ['r3']], [and, 'a', ['r3']], [not, 'id', all.slice(0, 3)]] as const) {
        const deep = (level: number, width = 32): WhereGroup => {
          const members: WhereNode[] = Array.from({ length: width }, () => eq(field, null));
          if (level > 1) members.splice(position, 0, deep(level - 1, width));
          return (level % 2 ? join : join === not ? not : or)(...members);
        };
        expect(await findIds(db, [deep(8)]), `${field} at ${position}`).toEqual(ids);
        expect(await db.updateMany({ model, where: [deep(8, 31), eq('id', 'r3')], data: { a: null } })).toBe(1);
        expect(await db.deleteMany({ model, where: [deep(8, 31), eq('id', 'none')] })).toBe(0);
      }
    }
    expect(await db.updateMany({ model, where: [or(eq('a', 99), eq('a', 100))], data: { a: 5 } })).toBe(2);
    expect(await db.deleteMany({ model, where: [or(eq('a', 5))] })).toBe(2);
    expect(await findIds(db, [])).toEqual(['r3']);
  } finally {
    await mf.dispose();
  }
}, 30_000);

it('refuses a grouped statement that binds more values than D1 allows, before it runs', async () => {
  const items = sqliteTable(model, { id: text('id').primaryKey(), a: integer('a') });
  const bound: unknown[][] = [];
  const statement = { raw: async () => [[1]], run: async () => ({ meta: { changes: 0 } }), all: async () => ({ results: [] }) };
  const prepare = vi.fn(() => ({ bind: (...params: unknown[]) => { bound.push(params); return statement; } }));
  const binding = { prepare };
  const db = drizzleAdapter({
    db: drizzleD1(binding as unknown as Parameters<typeof drizzleD1>[0], { schema: { items } }), dialect: 'sqlite',
  });
  const values = (length: number) => Array.from({ length }, (_, index) => index);
  const separate = (length: number) => [or(...values(length).map((value) => eq('a', value)))];
  const listed = (length: number) => [or(clause('a', 'in', values(length)))];
  // The last column is how many values the statement binds besides the filter.
  const operations: Array<[name: string, run: (where: WhereNode[]) => Promise<unknown>, extra: number]> = [
    ['findMany', (where) => db.findMany({ model, where }), 0],
    ['findMany with a limit and offset', (where) => db.findMany({ model, where, limit: 5, offset: 5 }), 2],
    ['findOne', (where) => db.findOne({ model, where }), 1],
    ['count', (where) => db.count({ model, where }), 0],
    ['updateMany', (where) => db.updateMany({ model, where, data: { a: 1 } }), 1],
    ['deleteMany', (where) => db.deleteMany({ model, where }), 0],
  ];
  for (const [name, run, extra] of operations) {
    for (const filter of [separate, listed]) {
      await expect(run(filter(101 - extra)), name).rejects.toMatchObject({
        name: 'SchemaValidationError', message: expect.stringContaining('binds 101 values, but D1 allows at most 100'),
      });
      expect(bound, name).toEqual([]);
      await run(filter(100 - extra));
      expect(bound.splice(0).map(({ length }) => length), name).toEqual([100]);
    }
  }
  prepare.mockClear();
  for (const where of [separate(2), separate(101), [nest(9)]]) {
    await expect(db.update({ model, where, data: { a: 1 } })).rejects.toMatchObject({ name: 'OperationNotSupportedError' });
    await expect(db.delete({ model, where })).rejects.toMatchObject({ name: 'OperationNotSupportedError' });
  }
  expect(prepare).not.toHaveBeenCalled();
  // A flat list has no limit of its own.
  await db.findMany({ model, where: [clause('a', 'in', values(101))] });
  expect(bound).toHaveLength(1);
});

it('evaluates groups inside a Drizzle PostgreSQL transaction', async () => {
  const { adapter, close } = await drizzleFixtures[1][1]();
  try {
    await adapter.createMany({ model, data: rows });
    const removed = await adapter.transaction((trx) => trx.deleteMany({ model, where: [or(eq('b', 1), eq('c', 1))] }));
    expect(removed).toBe(3);
    expect(await findIds(adapter, [])).toEqual(['r3', 'r5', 'r6']);
  } finally {
    await close();
  }
}, 30_000);

it('compiles groups to parenthesised SQL on MySQL', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const items = mysqlTable(model, { id: varchar('id', { length: 20 }).primaryKey(), a: int('a'), b: int('b'), c: int('c') });
  const db = drizzleMysqlProxy(async (sql, params) => {
    queries.push({ sql, params });
    return { rows: sql.startsWith('select') ? [] : [{ affectedRows: 0, insertId: 0 }] };
  }, { schema: { items }, mode: 'default' });
  const adapter = drizzleAdapter({ db, dialect: 'mysql' });
  expect(adapter.capabilities.operations.whereGroups).toBe(true);
  const compiled = async (where: WhereNode[]) => {
    await adapter.findMany({ model, where, select: ['id'] });
    const { sql, params } = queries.pop()!;
    return [sql.replace(/^.* where /, ''), params];
  };
  expect(await compiled([eq('a', 1), or(eq('b', 2), and(eq('c', 3), eq('a', 4)))])).toEqual([
    '(`items`.`a` = ? and (`items`.`b` = ? or (`items`.`c` = ? and `items`.`a` = ?)))', [1, 2, 3, 4],
  ]);
  expect(await compiled([not(or(eq('a', 1), eq('b', 2)))])).toEqual(['not ((`items`.`a` = ? or `items`.`b` = ?))', [1, 2]]);
  expect(await compiled([not(eq('a', 1))])).toEqual(['not (`items`.`a` = ?)', [1]]);
  expect(await compiled([or(and(), or())])).toEqual(['(1 = 1 or 1 = 0)', []]);
  await adapter.delete({ model, where: [or(eq('a', 1), eq('b', 1))] });
  expect(queries).toEqual([{ sql: 'delete from `items` where (`items`.`a` = ? or `items`.`b` = ?) limit ?', params: [1, 1, 1] }]);
});

describe('single writes with groups on MySQL', () => {
  const items = mysqlTable(model, {
    id: varchar('id', { length: 20 }).primaryKey(), __ns: varchar('__ns', { length: 20 }), a: int('a'), b: int('b'), c: int('c'),
  });
  const timed = mysqlTable('timed', { id: timestamp('id', { fsp: 6 }).primaryKey(), a: int('a') });
  const where = [or(eq('a', 1), eq('b', 1))];
  let statements: string[];
  let connection: ReturnType<typeof drizzleMysqlProxy>;

  beforeEach(() => {
    statements = [];
    connection = drizzleMysqlProxy(async (query) => {
      statements.push(query);
      return { rows: [] };
    }, { schema: { items, timed }, mode: 'default' });
  });

  it.each([
    ['a proxy connection', false, model, where],
    ['a transaction-capable connection with a declared key', true, model, where],
    ['a transaction-capable connection with a microsecond timestamp key', true, 'timed', [or(eq('a', 1))]],
    ['a transaction-capable connection with an oversized group', true, model, [nest(9)]],
  ] as const)('refuses a single-row grouped update on %s before any SQL', async (_name, transactional, table, filter) => {
    let transactions = 0;
    const db = transactional ? {
      _: connection._,
      async transaction() {
        transactions++;
        throw new Error('Unexpected MySQL transaction');
      },
    } : connection;
    const adapter = drizzleAdapter({ db, dialect: 'mysql' });
    await expect(adapter.update({ model: table, where: [...filter], data: { a: 4 } })).rejects.toMatchObject({
      name: 'OperationNotSupportedError',
      message: expect.stringContaining('update with where groups'),
    });
    expect(transactions).toBe(0);
    expect(statements).toEqual([]);
  });
});
