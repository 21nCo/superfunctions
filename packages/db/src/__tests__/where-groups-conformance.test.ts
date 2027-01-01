import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import { sql, type Logger } from 'drizzle-orm';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { int, mysqlTable, timestamp, varchar } from 'drizzle-orm/mysql-core';
import { drizzle as drizzleMysqlProxy } from 'drizzle-orm/mysql-proxy';
import { customType, integer as pgInteger, pgTable, text as pgText, timestamp as pgTimestamp } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { customType as sqliteCustomType, integer, sqliteTable, text, withReplicas } from 'drizzle-orm/sqlite-core';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Adapter,
  OperationNotSupportedError,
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
const mixedWhere = [eq('a', 1), or(eq('b', 1), eq('c', 1))];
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
  ['a AND (b OR c)', mixedWhere, ['r1', 'r2']],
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

  it.each(['update', 'delete', 'upsert'] as const)('refuses a single-row %s with a group after a plain clause before any SQL', async (operation) => {
    statements.length = 0;
    await expect(fixture.adapter[operation]({
      model, where: mixedWhere, data: { a: 9 }, conflictTarget: 'id', create: { id: 'r1' }, update: { a: 9 },
    })).rejects.toBeInstanceOf(OperationNotSupportedError);
    expect(statements).toEqual([]);
  });

  it('refuses a group added while a single-row update awaits input transformation', async () => {
    statements.length = 0;
    const where: WhereNode[] = [eq('id', 'missing')];
    const pending = fixture.adapter.update({ model, where, data: { a: 9 } });
    where.push(and(eq('a', 1)));

    await expect(pending).rejects.toBeInstanceOf(OperationNotSupportedError);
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

it.each([false, true])('refuses unsupported groups before any D1 statement (with replicas: %s)', async (replicated) => {
  const mf = new Miniflare({
    cf: false, compatibilityDate: '2025-11-13', modules: true, script: 'export default {}', d1Databases: { DB: 'where-groups' },
  });
  try {
    const binding = await mf.getD1Database('DB');
    await binding.prepare(createTable).run();
    const items = sqliteTable(model, {
      id: text('id').primaryKey(), a: integer('a'), b: integer('b'), c: integer('c'),
    });
    const prepare = vi.fn((query: string) => binding.prepare(query));
    const connect = () => drizzleD1({ prepare } as Parameters<typeof drizzleD1>[0], { schema: { items } });
    const primary = connect();
    const db = drizzleAdapter({ db: replicated ? withReplicas(primary, [connect()]) : primary, dialect: 'sqlite' });
    await db.createMany({ model, data: rows });
    prepare.mockClear();

    for (const operation of ['update', 'delete', 'upsert'] as const) {
      for (const where of [mixedWhere, [nest(9)]]) {
        await expect(db[operation]({ model, where, data: { a: 9 }, create: { id: 'r1' }, update: { a: 9 } }), operation)
          .rejects.toBeInstanceOf(OperationNotSupportedError);
      }
    }
    for (const operation of ['findOne', 'findMany', 'count', 'updateMany', 'deleteMany'] as const) {
      await expect(db[operation]({ model, where: [nest(9)], data: { a: 9 } }), operation).rejects.toBeInstanceOf(WhereGroupLimitError);
      await expect(db[operation]({ model, where: [or(clause('a', 'in', Array(101).fill(1)))], data: { a: 9 } }), operation)
        .rejects.toMatchObject({ name: 'SchemaValidationError' });
    }
    expect(prepare).not.toHaveBeenCalled();
    expect(db.capabilities.operations.whereGroups).toBe(true);

    expect(await findIds(db, mixedWhere)).toEqual(['r1', 'r2']);
    expect(prepare).toHaveBeenCalledTimes(1);
    prepare.mockClear();

    expect(await findIds(db, [eq('a', 1), orElse(eq('b', 1)), eq('c', 1)])).toEqual(['r2', 'r4']);
    expect(prepare).toHaveBeenCalledTimes(1);
  } finally {
    await mf.dispose();
  }
}, 30_000);

describe('where groups on Drizzle D1', () => {
  const longName = 'long_'.repeat(100);
  const items = sqliteTable(model, {
    id: text('id').primaryKey(), __ns: text('__ns'), a: integer('a'), b: integer('b'), c: integer('c'), long: integer(longName),
  });
  const isNull = (length: number, field = 'long') => Array.from({ length }, () => eq(field, null));
  const values = (length: number) => Array.from({ length }, (_, index) => index);
  const refusal = (message: string) => ({ name: 'SchemaValidationError', message: expect.stringContaining(message) });
  const prepare = vi.fn();
  let mf: Miniflare;
  let db: Adapter;
  let memory: Adapter;

  beforeAll(async () => {
    mf = new Miniflare({
      cf: false, compatibilityDate: '2025-11-13', modules: true, script: 'export default {}', d1Databases: { DB: 'where-groups' },
    });
    const binding = await mf.getD1Database('DB');
    await binding.prepare(createTable.replace(')', `, ${longName} INTEGER, revision INTEGER)`)).run();
    prepare.mockImplementation((query: string) => binding.prepare(query));
    db = drizzleAdapter({
      db: drizzleD1({ prepare } as unknown as Parameters<typeof drizzleD1>[0], { schema: { items } }), dialect: 'sqlite',
    });
    memory = memoryAdapter();
  }, 30_000);
  afterAll(async () => { await mf?.dispose(); });
  beforeEach(async () => {
    for (const adapter of [db, memory]) {
      await adapter.deleteMany({ model, where: [] });
      await adapter.createMany({ model, data: rows });
    }
    prepare.mockClear();
  });

  it.each(vectors)('selects the rows of the memory adapter for %s', async (_case, where, ids, orderBy) => {
    expect(await findIds(db, where, orderBy)).toEqual(ids);
    expect(await findIds(memory, where, orderBy)).toEqual(ids);
    expect(await db.count({ model, where })).toBe(ids.length);
  });

  it('writes the rows of the memory adapter, inside the namespace', async () => {
    expect(db.capabilities.operations.whereGroups).toBe(true);
    const outcomes = await Promise.all([db, memory].map(async (adapter) => {
      const scoped = wrapWithRowLevelNamespace(adapter, { enabled: true });
      await scoped.createMany({ model, data: [{ id: 'n1', a: 1, b: 1 }, { id: 'n2', a: 1, b: 2 }], namespace: 'tenant-a' });
      return [
        (await adapter.findOne<{ id: string }>({ model, where: [eq('a', 1), or(eq('c', 1), eq('id', 'none'))] }))?.id,
        await scoped.updateMany({ model, where: [or(eq('b', 1), eq('b', 7))], data: { a: 8 }, namespace: 'tenant-a' }),
        await findIds(adapter, [eq('a', 8)]),
        await adapter.deleteMany({ model, where: [not(or(eq('a', 1), eq('a', 8)))] }),
        await findIds(adapter, []),
      ];
    }));
    expect(outcomes[0]).toEqual(['r2', 1, ['n1'], 3, ['n1', 'n2', 'r1', 'r2', 'r3']]);
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it('runs 110 groups side by side and 256 conditions without values', async () => {
    const siblings = Array.from({ length: 110 }, () => or(eq('b', null)));
    expect(await findIds(db, siblings)).toEqual(['r6']);
    expect(await findIds(db, [...isNull(255, 'b'), and(eq('c', null))])).toEqual(['r6']);
    for (const join of [or, and]) expect(await findIds(db, [join(...isNull(256, 'b'))])).toEqual(['r6']);
    expect(await db.updateMany({ model, where: siblings, data: { a: 3 } })).toBe(1);
    expect(await db.deleteMany({ model, where: siblings })).toBe(1);
  });

  it('runs the deepest trees with their clauses spread over every level', async () => {
    for (const position of [0, 16, 31]) {
      for (const [join, field, ids] of [[or, 'b', ['r6']], [and, 'b', ['r6']], [not, 'id', all]] as const) {
        const deep = (level: number): WhereGroup => {
          const members: WhereNode[] = isNull(level === 1 ? 32 : 31, field);
          if (level > 1) members.splice(position, 0, deep(level - 1));
          return (level % 2 ? join : join === not ? not : or)(...members);
        };
        expect(await findIds(db, [deep(8)]), `${field} at ${position}`).toEqual(ids);
      }
    }
  });

  it.each([
    ['a plain clause', eq('b', null)],
    ['icontains', clause('id', 'icontains', 'r')],
    ['eq_exact', clause('id', 'eq_exact', 'r1')],
    ['not_in', clause('id', 'not_in', ['r1'])],
  ])('runs or refuses a list that keeps changing between AND and OR around %s', async (_case, first) => {
    const outcomes: Array<[length: number, outcome: string]> = [];
    for (let length = 90; length <= 101; length += 1) {
      const where = [first, or(eq('a', 1)), ...isNull(length - 2, 'c').map((node, index) => index % 2 ? node : orElse(node))];
      prepare.mockClear();
      const outcome = await db.findMany({ model, where }).then(() => 'runs', (error: Error) => error.name);
      outcomes.push([length, outcome]);
      expect(prepare).toHaveBeenCalledTimes(outcome === 'runs' ? 1 : 0);
      if (outcome === 'runs') expect(await findIds(db, where)).toEqual(await findIds(memory, where));
    }
    expect(outcomes).toEqual(outcomes.map(([length]) => [length, length <= 96 ? 'runs' : 'SchemaValidationError']));
  });

  it.each<[name: string, extra: number, run: (adapter: Adapter, where: WhereNode[], namespace?: string) => Promise<unknown>]>([
    ['findMany', 0, (adapter, where, namespace) => adapter.findMany({ model, where, namespace })],
    ['findMany with limit and offset', 2, (adapter, where, namespace) => adapter.findMany({ model, where, limit: 5, offset: 1, namespace })],
    ['findOne', 1, (adapter, where, namespace) => adapter.findOne({ model, where, namespace })],
    ['count', 0, (adapter, where, namespace) => adapter.count({ model, where, namespace })],
    ['updateMany', 1, (adapter, where, namespace) => adapter.updateMany({ model, where, data: { a: 1 }, namespace })],
    ['deleteMany', 0, (adapter, where, namespace) => adapter.deleteMany({ model, where, namespace })],
  ])('runs %s with 100 bound values and refuses 101 before a query', async (_name, extra, run) => {
    const scoped = wrapWithRowLevelNamespace(db, { enabled: true });
    for (const [adapter, bound, namespace] of [[db, extra, undefined], [scoped, extra + 1, 'tenant-a']] as const) {
      for (const filter of [
        (length: number) => [or(...values(length).map((value) => eq('a', value)))],
        (length: number) => [or(clause('a', 'in', values(length)))],
      ]) {
        prepare.mockClear();
        await expect(run(adapter, filter(101 - bound), namespace)).rejects.toMatchObject(refusal('binds 101 values'));
        expect(prepare).not.toHaveBeenCalled();
        await run(adapter, filter(100 - bound), namespace);
        expect(prepare).toHaveBeenCalledTimes(1);
      }
    }
  });

  it.each([['contains', 48], ['starts_with', 49], ['ends_with', 49], ['icontains', 48]] as const)(
    'refuses a %s value whose pattern is over 50 bytes', async (operator, longest) => {
      const where = (length: number) => [or(clause('id', operator, 'x'.repeat(length)))];
      expect(await findIds(db, where(longest))).toEqual([]);
      prepare.mockClear();
      await expect(findIds(db, where(longest + 1))).rejects.toMatchObject(refusal('LIKE pattern'));
      expect(prepare).not.toHaveBeenCalled();
    });

  it('refuses a statement over 100,000 bytes before a query', async () => {
    expect(await findIds(db, [or(...isNull(150))])).toEqual(all);
    prepare.mockClear();
    await expect(findIds(db, [or(...isNull(250))])).rejects.toMatchObject(refusal('bytes long'));
    expect(prepare).not.toHaveBeenCalled();
  });

  it('runs the update default and encodes its value once for a grouped update', async () => {
    const onUpdate = vi.fn(() => 1);
    const encode = vi.fn((value: number) => value);
    const revision = sqliteCustomType<{ data: number; driverData: number }>({ dataType: () => 'integer', toDriver: encode });
    const items = sqliteTable(model, { id: text('id').primaryKey(), a: integer('a'), revision: revision('revision').$onUpdate(onUpdate) });
    const adapter = drizzleAdapter({
      db: drizzleD1({ prepare } as unknown as Parameters<typeof drizzleD1>[0], { schema: { items } }), dialect: 'sqlite',
    });
    expect(await adapter.updateMany({ model, where: [or(eq('id', 'r1'))], data: { a: 9 } })).toBe(1);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(await adapter.findOne({ model, where: [eq('id', 'r1')] })).toMatchObject({ a: 9, revision: 1 });
  });

  it('refuses SQL expressions in grouped predicates and assignments before a query', async () => {
    const deep = sql.raw('abs('.repeat(101) + '0' + ')'.repeat(101));
    const where = [or(eq('id', 'r1'))];
    await expect(db.updateMany({ model, where, data: { a: deep } })).rejects.toMatchObject(refusal('requires a bound value'));
    await expect(findIds(db, [or(eq('a', deep))])).rejects.toMatchObject(refusal('requires a bound value'));
    await expect(findIds(db, [or(clause('a', 'in', [deep]))])).rejects.toMatchObject(refusal('requires a bound value'));
    for (const operator of ['contains', 'starts_with', 'ends_with'] as const) {
      await expect(findIds(db, [or(clause('id', operator, deep))]), operator).rejects.toMatchObject(refusal('requires a bound value'));
    }
    expect(prepare).not.toHaveBeenCalled();
  });

  it('sends the same SQL as before for a list without groups', async () => {
    await db.count({ model, where: [eq('a', 1), eq('b', 1), orElse(eq('c', 1)), eq('c', 0)] });
    expect(prepare.mock.calls[0][0]).toContain(
      'where ((("items"."a" = ? and "items"."b" = ?) or "items"."c" = ?) and "items"."c" = ?)');
    prepare.mockClear();
    await expect(db.findMany({ model, where: [clause('a', 'in', values(101))] })).rejects.not.toMatchObject({ name: 'SchemaValidationError' });
    expect(prepare).toHaveBeenCalledTimes(1);
  });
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
  await adapter.delete({ model, where: mixedWhere });
  expect(queries).toEqual([{
    sql: 'delete from `items` where (`items`.`a` = ? and (`items`.`b` = ? or `items`.`c` = ?)) limit ?', params: [1, 1, 1, 1],
  }]);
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
    ['a proxy connection with a group after a plain clause', false, model, mixedWhere],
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

describe('a filter the caller changes while a single-row write runs', () => {
  const items = mysqlTable(model, { id: varchar('id', { length: 20 }).primaryKey(), a: int('a'), b: int('b'), c: int('c') });
  /** A MySQL table with two rows; `duringWrite` runs while the UPDATE is unanswered. */
  const openMysql = (stored: string[], duringWrite: () => void) => {
    const statements: string[] = [];
    const readBack: unknown[] = [];
    const db = drizzleMysqlProxy(async (query, params) => {
      statements.push(query.split(' ')[0]);
      if (!query.startsWith('select')) {
        duringWrite();
        return { rows: [{ affectedRows: 1, insertId: 0 }] };
      }
      readBack.push(...params);
      return { rows: stored.filter((id) => params.includes(id)).map((id) => [id, 9, 0, 0]) };
    }, { schema: { items }, mode: 'default' });
    return { adapter: drizzleAdapter({ db, dialect: 'mysql' }), statements, readBack };
  };

  it.each<[name: string, where: WhereClause[], change: (where: WhereClause[]) => void]>([
    ['a clause', [eq('id', 'r1')], (where) => { where[0].value = 'r2'; }],
    ['the list', [eq('id', 'r1')], (where) => { where.splice(0, 1, eq('id', 'r2')); }],
    ['a list of values', [clause('id', 'in', ['r1'])], (where) => { (where[0].value as string[])[0] = 'r2'; }],
  ])('reads back the written row on MySQL after a change to %s', async (_name, where, change) => {
    const { adapter, statements } = openMysql(['r1', 'r2'], () => change(where));
    expect(await adapter.update({ model, where, data: { a: 9 } })).toMatchObject({ id: 'r1' });
    expect(statements).toEqual(['update', 'select']);
  });

  it('refuses a list with a group on MySQL before the write can start', async () => {
    const duringWrite = vi.fn();
    const { adapter, statements } = openMysql(['r1', 'r2'], duringWrite);
    const where: WhereNode[] = [eq('id', 'r1'), or(eq('a', 1), eq('b', 1))];
    const pending = adapter.update({ model, where, data: { a: 9 } });
    where.splice(0, 2, eq('id', 'r2'));
    await expect(pending).rejects.toBeInstanceOf(OperationNotSupportedError);
    expect(duringWrite).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });

  it.each<[name: string, create: () => unknown, change: (value: any) => void]>([
    ['a date', () => new Date(0), (value: Date) => value.setTime(1)],
    ['bytes', () => Buffer.from('r1'), (value: Buffer) => value.fill(0)],
    ['a list of dates', () => [new Date(0)], ([value]: Date[]) => value.setTime(1)],
  ])('keeps the filter of the write on MySQL after a change inside %s', async (_name, create, change) => {
    const value = create();
    const where = [clause('id', Array.isArray(value) ? 'in' : 'eq', value)];
    const { adapter, readBack } = openMysql([], () => change(value));
    await expect(adapter.update({ model, where, data: { a: 9 } })).rejects.toMatchObject({
      name: 'NotFoundError', options: { context: { where: [{ ...where[0], value: create() }] } },
    });
    expect(value).not.toEqual(create());
    expect(readBack[0]).toEqual([create()].flat()[0]);
  });

  it.each(drizzleFixtures)('names the filter of the write in NotFoundError on %s', async (_name, open) => {
    const where = [eq('id', 'missing')];
    const { adapter, close } = await open({ logQuery: () => { where[0].value = 'r2'; } });
    try {
      await expect(adapter.update({ model, where, data: { a: 9 } })).rejects.toMatchObject({
        name: 'NotFoundError', options: { context: { where: [eq('id', 'missing')] } },
      });
      expect(where).toEqual([eq('id', 'r2')]);
    } finally {
      await close();
    }
  }, 30_000);

  it('names the bytes of the write in NotFoundError after a change inside a DataView', async () => {
    const bytes = Uint8Array.of(0, 1, 2, 0);
    const { adapter } = openMysql([], () => bytes.fill(9));
    const error = await adapter.update({ model, where: [eq('id', new DataView(bytes.buffer, 1, 2))], data: { a: 9 } })
      .catch((caught) => caught);
    expect(error).toMatchObject({ name: 'NotFoundError' });
    const named = error.options.context.where[0].value;
    expect(named).toBeInstanceOf(DataView);
    expect(new Uint8Array(named.buffer, named.byteOffset, named.byteLength)).toEqual(Uint8Array.of(1, 2));
  });

  it.each(drizzleFixtures)('returns the conflicting row of the first filter from upsert on %s', async (_name, open) => {
    const where: WhereNode[] = [eq('id', 'r1')];
    const statements: string[] = [];
    let armed = false;
    const { adapter, close } = await open({
      logQuery: (query) => {
        if (!armed) return;
        statements.push(query.split(' ')[0]);
        where.splice(0, 1, or(eq('id', 'r2')));
      },
    });
    try {
      await adapter.createMany({ model, data: rows });
      armed = true;
      expect(await adapter.upsert({ model, where, create: { id: 'r1' }, update: {} })).toMatchObject({ id: 'r1' });
      expect(statements).toEqual(['insert', 'select']);
      expect(where).toEqual([or(eq('id', 'r2'))]);
    } finally {
      await close();
    }
  }, 30_000);

  it('reads back the row of the first filter from upsert on MySQL', async () => {
    const where: WhereNode[] = [eq('id', 'r1')];
    const { adapter, statements } = openMysql(['r1', 'r2'], () => { where.splice(0, 1, or(eq('id', 'r2'))); });
    // Neither `create` nor the filter holds the conflict target, so the read uses the filter.
    expect(await adapter.upsert({ model, where, create: { id: 'r1' }, update: {}, conflictTarget: 'b' }))
      .toMatchObject({ id: 'r1' });
    expect(statements).toEqual(['insert', 'select']);
  });
});

describe('a Date subclass in the filter of a single-row update', () => {
  class ZonedDate extends Date {
    override toISOString() { return '1970-01-01T08:00:00.000+08:00'; }
    toLocal() { return 'local 08:00'; }
  }
  const localText = customType<{ data: ZonedDate; driverData: string }>({
    dataType: () => 'text', toDriver: (value) => value.toLocal(), fromDriver: () => new ZonedDate(0),
  });
  const events = pgTable('events', { id: pgText('id').primaryKey(), at: pgTimestamp('at'), local: localText('local') });

  it.each<[name: string, where: WhereClause]>([
    ['its own toISOString', eq('at', new ZonedDate(0))],
    ['its own toISOString inside a list', clause('at', 'in', [new ZonedDate(0)])],
    ['a method that a custom column calls', eq('local', new ZonedDate(0))],
    ['a method that a custom column calls inside a list', clause('local', 'in', [new ZonedDate(0)])],
  ])('keeps %s', async (_name, where) => {
    const client = new PGlite();
    try {
      await client.exec(`create table events (id text primary key, at timestamp, local text);
        insert into events values ('r1', '1970-01-01 08:00:00', 'local 08:00')`);
      const adapter = drizzleAdapter({ db: drizzlePglite(client, { schema: { events } }), dialect: 'postgres' });
      expect(await adapter.update({ model: 'events', where: [where], data: { id: 'r2' }, select: ['id'] })).toEqual({ id: 'r2' });
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe('a single-row write whose filter is an empty group that selects every row', () => {
  const items = mysqlTable(model, { id: varchar('id', { length: 20 }).primaryKey(), __ns: varchar('__ns', { length: 20 }), a: int('a') });
  const openMysql: (typeof drizzleFixtures)[number] = ['Drizzle MySQL', async (logger) => ({
    adapter: drizzleAdapter({
      db: drizzleMysqlProxy(async () => ({ rows: [] }), { schema: { items }, mode: 'default', logger }), dialect: 'mysql',
    }),
    close: async () => undefined,
  })];

  it.each([...drizzleFixtures, openMysql])('is refused before any SQL on %s, with either error', async (name, open) => {
    const statements: string[] = [];
    const { adapter, close } = await open({ logQuery: (sql) => { statements.push(sql); } });
    const scoped = wrapWithRowLevelNamespace(adapter, { enabled: true });
    const refusal = (run: Promise<unknown>) => run.then(() => 'accepted', (error: Error) =>
      error instanceof OperationNotSupportedError ? 'unsupported' : error.message.replace(/;.*/, ''));
    try {
      for (const where of [[and()], [and(and())]]) {
        expect(await refusal(adapter.update({ model, where, data: { a: 9 } }))).toBe('unsupported');
        expect(await refusal(adapter.delete({ model, where })))
          .toBe(name === 'Drizzle MySQL' ? 'delete requires a non-empty where clause' : 'unsupported');
        expect(await refusal(scoped.update({ model, where, data: { a: 9 }, namespace: 'tenant-a' })))
          .toBe('update requires a non-empty where clause');
        expect(await refusal(scoped.delete({ model, where, namespace: 'tenant-a' })))
          .toBe('delete requires a non-empty where clause');
      }
      expect(statements).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);
});
