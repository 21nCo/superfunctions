import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { int, mysqlTable, timestamp, varchar } from 'drizzle-orm/mysql-core';
import { drizzle as drizzleMysqlProxy } from 'drizzle-orm/mysql-proxy';
import { integer as pgInteger, pgTable, primaryKey as pgPrimaryKey, text as pgText, uniqueIndex as pgUniqueIndex } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

const drizzleFixtures: Array<[name: string, open: () => Promise<Fixture>]> = [
  ['Drizzle SQLite', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(createTable);
    const items = sqliteTable(model, {
      id: text('id').primaryKey(), __ns: text('__ns'), a: integer('a'), b: integer('b'), c: integer('c'),
    });
    const db = drizzleSqlite(sqlite, { schema: { items } });
    return { adapter: drizzleAdapter({ db, dialect: 'sqlite' }), close: async () => sqlite.close() };
  }],
  ['Drizzle PostgreSQL', async () => {
    const client = new PGlite();
    await client.exec(createTable);
    const items = pgTable(model, {
      id: pgText('id').primaryKey(), __ns: pgText('__ns'), a: pgInteger('a'), b: pgInteger('b'), c: pgInteger('c'),
    });
    const db = drizzlePglite(client, { schema: { items } });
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

  it('applies groups to single and bulk writes', async () => {
    const where = [eq('a', 1), or(eq('b', 1), eq('c', 1))];
    expect(await db.updateMany({ model, where, data: { a: 7 } })).toBe(2);
    expect(await findIds(db, [eq('a', 7)])).toEqual(['r1', 'r2']);
    expect(await db.update({ model, where: [and(eq('a', 7), not(eq('b', 0)))], data: { c: 9 } })).toMatchObject({ id: 'r1', c: 9 });
    await db.delete({ model, where: [or(eq('c', 9), eq('id', 'none'))] });
    expect(await db.deleteMany({ model, where: [not(or(eq('a', 7), eq('a', 2)))] })).toBe(3);
    expect(await findIds(db, [])).toEqual(['r2', 'r6']);
  });

  it('changes one row in a single write when a group matches several', async () => {
    const where = [or(eq('id', 'r1'), eq('id', 'r2'), eq('id', 'r3'))];
    const updated = await db.update<{ id: string }>({ model, where, data: { c: 9 } });
    expect(['r1', 'r2', 'r3']).toContain(updated.id);
    expect(await findIds(db, [eq('c', 9)])).toEqual([updated.id]);
    await db.delete({ model, where });
    expect(await db.count({ model, where })).toBe(2);
    expect(await db.count({ model, where: [] })).toBe(rows.length - 1);
    expect(await db.updateMany({ model, where, data: { c: 8 } })).toBe(2);
    expect(await db.deleteMany({ model, where })).toBe(2);
  });

  it('returns a row that its own update takes out of the filter, and reports a missing one', async () => {
    const where = [eq('id', 'r1'), or(eq('a', 1), eq('a', 3))];
    expect(await db.update({ model, where, data: { a: 4 }, select: ['id', 'a'] })).toEqual({ id: 'r1', a: 4 });
    await expect(db.update({ model, where, data: { a: 5 } })).rejects.toMatchObject({ name: 'NotFoundError' });
    await db.delete({ model, where });
    expect(await findIds(db, [])).toEqual(all);
  });

  it('refuses an unfiltered tree for a single update or delete', async () => {
    for (const where of [[and()], [and(and())], [not(or())]]) {
      await expect(db.update({ model, where, data: { a: 9 } })).rejects.toThrow('non-empty where');
      await expect(db.delete({ model, where })).rejects.toThrow('non-empty where');
    }
    await db.delete({ model, where: [or()] });
    expect(await findIds(db, [eq('a', 9)])).toEqual([]);
    expect(await findIds(db, [])).toEqual(all);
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
  let fixture: Fixture;
  beforeAll(async () => {
    fixture = await open();
    await fixture.adapter.createMany({ model, data: rows });
  }, 30_000);
  afterAll(async () => { await fixture?.close(); });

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

describe('which row a single write changes', () => {
  const tables = `CREATE TABLE pairs (x INTEGER, y INTEGER, v INTEGER, PRIMARY KEY (x, y));
    CREATE TABLE loose (x INTEGER, v INTEGER); CREATE TABLE coded (code INTEGER NOT NULL UNIQUE, x INTEGER, v INTEGER)`;

  it.each<[string, () => Promise<Fixture>]>([
    ['SQLite', async () => {
      const sqlite = new Database(':memory:');
      sqlite.exec(tables);
      const schema = {
        pairs: sqliteTable('pairs', { x: integer('x'), y: integer('y'), v: integer('v') }, (t) => ({ pk: primaryKey({ columns: [t.x, t.y] }) })),
        loose: sqliteTable('loose', { x: integer('x'), v: integer('v') }),
        coded: sqliteTable('coded', { code: integer('code').notNull().unique(), x: integer('x'), v: integer('v') }),
      };
      return { adapter: drizzleAdapter({ db: drizzleSqlite(sqlite, { schema }), dialect: 'sqlite' }), close: async () => sqlite.close() };
    }],
    ['PostgreSQL', async () => {
      const client = new PGlite();
      await client.exec(tables);
      const schema = {
        pairs: pgTable('pairs', { x: pgInteger('x'), y: pgInteger('y'), v: pgInteger('v') }, (t) => ({ pk: pgPrimaryKey({ columns: [t.x, t.y] }) })),
        loose: pgTable('loose', { x: pgInteger('x'), v: pgInteger('v') }),
        coded: pgTable('coded', { code: pgInteger('code').notNull(), x: pgInteger('x'), v: pgInteger('v') }, (t) => ({ code: pgUniqueIndex('code').on(t.code) })),
      };
      return { adapter: drizzleAdapter({ db: drizzlePglite(client, { schema }), dialect: 'postgres' }), close: () => client.close() };
    }],
  ])('changes one row with a composite key, a unique key or no key on %s', async (_name, open) => {
    const { adapter, close } = await open();
    try {
      for (const [table, data] of [
        ['pairs', [{ x: 1, y: 1, v: 0 }, { x: 1, y: 2, v: 0 }, { x: 2, y: 1, v: 0 }]],
        ['loose', [{ x: 1, v: 0 }, { x: 1, v: 0 }, { x: 2, v: 0 }]],
        ['coded', [{ code: 1, x: 1, v: 0 }, { code: 2, x: 1, v: 0 }, { code: 3, x: 2, v: 0 }]],
      ] as const) {
        await adapter.createMany({ model: table, data: [...data] });
        const where = [or(eq('x', 1), eq('x', 9))];
        expect(await adapter.update({ model: table, where, data: { v: 1 } }), table).toMatchObject({ x: 1, v: 1 });
        expect(await adapter.count({ model: table, where: [eq('v', 1)] }), table).toBe(1);
        await adapter.delete({ model: table, where });
        expect(await adapter.count({ model: table, where: [] }), table).toBe(2);
      }
    } finally {
      await close();
    }
  }, 30_000);

  it('finds SQLite rows with a NULL key, and rows of a table without row IDs', async () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(`CREATE TABLE nullable (id TEXT PRIMARY KEY, v INTEGER);
        CREATE TABLE compact (id TEXT PRIMARY KEY, v INTEGER) WITHOUT ROWID;
        CREATE TABLE shadowed (id TEXT PRIMARY KEY, v INTEGER, _rowid_ INTEGER)`);
      const columns = () => ({ id: text('id').primaryKey(), v: integer('v') });
      const schema = {
        nullable: sqliteTable('nullable', columns()),
        compact: sqliteTable('compact', columns()),
        shadowed: sqliteTable('shadowed', { ...columns(), hidden: integer('_rowid_') }),
      };
      const adapter = drizzleAdapter({ db: drizzleSqlite(sqlite, { schema }), dialect: 'sqlite' });
      sqlite.exec(`INSERT INTO nullable VALUES (NULL, 0), (NULL, 0);
        INSERT INTO compact VALUES ('a', 0), ('b', 0); INSERT INTO shadowed VALUES ('a', 0, 5), ('b', 0, 5)`);
      for (const table of Object.keys(schema)) {
        const where = [or(eq('v', 0), eq('v', 1))];
        expect(await adapter.update({ model: table, where, data: { v: 1 } }), table).toMatchObject({ v: 1 });
        expect(await adapter.count({ model: table, where: [eq('v', 1)] }), table).toBe(1);
        await adapter.delete({ model: table, where });
        expect(await adapter.count({ model: table, where: [] }), table).toBe(1);
      }
    } finally {
      sqlite.close();
    }
  });

  it('uses an unshadowed SQLite identity without replaying a write a trigger skips', async () => {
    const sqlite = new Database(':memory:');
    try {
      const columns = () => ({ id: text('id').primaryKey(), __ns: text('__ns'), v: integer('v') });
      const schema = {
        partly: sqliteTable('partly', columns()),
        fully: sqliteTable('fully', columns()),
        keyless: sqliteTable('keyless', { __ns: text('__ns'), v: integer('v') }),
      };
      const hidden = '_rowid_ INTEGER DEFAULT 5, rowid INTEGER DEFAULT 5, oid INTEGER DEFAULT 5';
      sqlite.exec(`CREATE TABLE partly (id TEXT PRIMARY KEY, __ns TEXT, v INTEGER, _rowid_ INTEGER DEFAULT 5);
        CREATE TABLE fully (id TEXT PRIMARY KEY, __ns TEXT, v INTEGER, ${hidden});
        CREATE TABLE keyless (__ns TEXT, v INTEGER, ${hidden})`);
      const scoped = wrapWithRowLevelNamespace(drizzleAdapter({ db: drizzleSqlite(sqlite, { schema }), dialect: 'sqlite' }), { enabled: true });
      const where = [or(eq('v', 0), eq('v', 1))];
      for (const table of ['partly', 'fully']) {
        sqlite.exec(`INSERT INTO ${table} (id, __ns, v) VALUES ('a', 'tenant-a', 0), ('b', 'tenant-a', 0), ('c', 'tenant-b', 0)`);
        const stored = (condition: string) => sqlite.prepare(`SELECT __ns FROM ${table} WHERE ${condition}`).pluck().all();
        expect(await scoped.update({ model: table, where, data: { v: 1 }, namespace: 'tenant-a' }), table).toMatchObject({ v: 1 });
        expect(stored('v = 1'), table).toEqual(['tenant-a']);
        await scoped.delete({ model: table, where, namespace: 'tenant-b' });
        expect(stored('1 = 1'), table).toEqual(['tenant-a', 'tenant-a']);
      }
      // Nothing identifies these rows, so the write is refused instead of reaching several.
      sqlite.exec("INSERT INTO keyless (__ns, v) VALUES ('tenant-a', 0), ('tenant-b', 0)");
      for (const run of [
        () => scoped.update({ model: 'keyless', where, data: { v: 1 }, namespace: 'tenant-a' }),
        () => scoped.delete({ model: 'keyless', where, namespace: 'tenant-a' }),
      ]) await expect(run()).rejects.toMatchObject({ name: 'OperationNotSupportedError' });
      expect(sqlite.prepare('SELECT v FROM keyless').pluck().all()).toEqual([0, 0]);

      let triggerCalls = 0;
      sqlite.function('record_attempt', () => ++triggerCalls);
      sqlite.exec('CREATE TRIGGER skip_update BEFORE UPDATE ON partly BEGIN SELECT record_attempt(); SELECT RAISE(IGNORE); END');
      await expect(scoped.update({ model: 'partly', where, data: { v: 2 }, namespace: 'tenant-a' }))
        .rejects.toMatchObject({ name: 'NotFoundError' });
      expect(triggerCalls).toBe(1);
      expect(sqlite.prepare('SELECT v FROM partly ORDER BY v').pluck().all()).toEqual([0, 1]);
    } finally {
      sqlite.close();
    }
  });

  it('changes one row when a PostgreSQL child table does not enforce the key of its parent', async () => {
    const client = new PGlite();
    try {
      await client.exec(`CREATE TABLE parent (id TEXT PRIMARY KEY, __ns TEXT, a INTEGER); CREATE TABLE child () INHERITS (parent);
        INSERT INTO child VALUES ('same', 'tenant-a', 1), ('same', 'tenant-b', 1), ('twice', 'tenant-a', 1), ('twice', 'tenant-a', 1)`);
      const parent = pgTable('parent', { id: pgText('id').primaryKey(), __ns: pgText('__ns'), a: pgInteger('a') });
      const scoped = wrapWithRowLevelNamespace(
        drizzleAdapter({ db: drizzlePglite(client, { schema: { parent } }), dialect: 'postgres' }), { enabled: true });
      const stored = async (id: string) => (await client.query<{ row: string }>(
        `SELECT __ns || ' ' || a AS row FROM parent WHERE id = '${id}' ORDER BY 1`)).rows.map(({ row }) => row);
      for (const id of ['same', 'twice']) {
        await scoped.update({ model: 'parent', where: [or(eq('id', id))], data: { a: 2 }, namespace: 'tenant-a' });
      }
      expect(await stored('same')).toEqual(['tenant-a 2', 'tenant-b 1']);
      expect(await stored('twice')).toEqual(['tenant-a 1', 'tenant-a 2']);
      for (const id of ['same', 'twice']) await scoped.delete({ model: 'parent', where: [or(eq('id', id))], namespace: 'tenant-a' });
      expect(await stored('same')).toEqual(['tenant-b 1']);
      expect(await stored('twice')).toHaveLength(1);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('keeps to one physical table when PostgreSQL tables inherit and repeat a key', async () => {
    const client = new PGlite();
    try {
      await client.exec(`CREATE TABLE parent (id TEXT PRIMARY KEY, __ns TEXT, a INTEGER);
        CREATE TABLE child (PRIMARY KEY (id)) INHERITS (parent);
        INSERT INTO parent VALUES ('same', 'tenant-a', 1); INSERT INTO child VALUES ('same', 'tenant-b', 1)`);
      const parent = pgTable('parent', { id: pgText('id').primaryKey(), __ns: pgText('__ns'), a: pgInteger('a') });
      const scoped = wrapWithRowLevelNamespace(
        drizzleAdapter({ db: drizzlePglite(client, { schema: { parent } }), dialect: 'postgres' }), { enabled: true });
      const stored = async () => (await client.query('SELECT __ns, a FROM parent ORDER BY __ns')).rows;
      const where = [or(eq('id', 'same'))];
      await scoped.update({ model: 'parent', where, data: { a: 2 }, namespace: 'tenant-b' });
      expect(await stored()).toEqual([{ __ns: 'tenant-a', a: 1 }, { __ns: 'tenant-b', a: 2 }]);
      await scoped.delete({ model: 'parent', where, namespace: 'tenant-a' });
      expect(await stored()).toEqual([{ __ns: 'tenant-b', a: 2 }]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('deletes on PostgreSQL without the UPDATE privilege', async () => {
    const client = new PGlite();
    try {
      await client.exec(`${createTable}; INSERT INTO items (id, a) VALUES ('r1', 1), ('r2', 1);
        CREATE ROLE cleaner; GRANT SELECT, DELETE ON items TO cleaner; SET ROLE cleaner`);
      const items = pgTable(model, { id: pgText('id').primaryKey(), a: pgInteger('a') });
      const adapter = drizzleAdapter({ db: drizzlePglite(client, { schema: { items } }), dialect: 'postgres' });
      await adapter.delete({ model, where: [or(eq('a', 1))] });
      expect(await adapter.count({ model, where: [] })).toBe(1);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('runs PostgreSQL write triggers once even when they suppress the row change', async () => {
    const client = new PGlite();
    try {
      await client.exec(`${createTable};
        INSERT INTO items (id, a) VALUES ('r1', 1);
        CREATE TABLE audit_log (operation TEXT);
        CREATE FUNCTION log_and_skip() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO audit_log VALUES (TG_OP);
          RETURN NULL;
        END;
        $$;
        CREATE TRIGGER log_write BEFORE UPDATE OR DELETE ON items
          FOR EACH ROW EXECUTE FUNCTION log_and_skip()`);
      const items = pgTable(model, { id: pgText('id').primaryKey(), a: pgInteger('a') });
      const adapter = drizzleAdapter({ db: drizzlePglite(client, { schema: { items } }), dialect: 'postgres' });
      const where = [or(eq('a', 1))];
      await expect(adapter.update({ model, where, data: { a: 2 } })).rejects.toMatchObject({ name: 'NotFoundError' });
      await adapter.delete({ model, where });
      expect((await client.query('SELECT operation FROM audit_log ORDER BY operation')).rows)
        .toEqual([{ operation: 'DELETE' }, { operation: 'UPDATE' }]);
      expect(await adapter.count({ model, where })).toBe(1);
    } finally {
      await client.close();
    }
  }, 30_000);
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
        // A single write puts the filter into a subquery, whose depth SQLite counts twice.
        expect(await db.update({ model, where: [deep(8, 31), eq('id', 'r3')], data: { a: null } }), `${field} at ${position}`)
          .toEqual({ id: 'r3', a: null });
        await db.delete({ model, where: [deep(8, 31), eq('id', 'none')] });
      }
    }
    await db.update({ model, where: [or(eq('a', 99), eq('a', 100))], data: { a: 5 } });
    await db.delete({ model, where: [or(eq('a', 99), eq('a', 100))] });
    expect(await db.count({ model, where: [or(eq('a', 5))] })).toBe(1);
    expect(await db.count({ model, where: [] })).toBe(2);
  } finally {
    await mf.dispose();
  }
}, 30_000);

it('refuses a grouped statement that binds more values than D1 allows, before it runs', async () => {
  const items = sqliteTable(model, { id: text('id').primaryKey(), a: integer('a') });
  const bound: unknown[][] = [];
  const statement = { raw: async () => [[1]], run: async () => ({ meta: { changes: 0 } }), all: async () => ({ results: [] }) };
  const binding = { prepare: () => ({ bind: (...params: unknown[]) => { bound.push(params); return statement; } }) };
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
    ['update', (where) => db.update({ model, where, data: { a: 1 } }).catch((error) => {
      if (error.name !== 'NotFoundError') throw error;
    }), 2],
    ['delete', (where) => db.delete({ model, where }), 1],
  ];
  for (const [name, run, extra] of operations) {
    for (const filter of [separate, listed]) {
      await expect(run(filter(101 - extra)), name).rejects.toMatchObject({
        name: 'SchemaValidationError', message: expect.stringContaining('binds 101 values, but D1 allows at most 100'),
      });
      expect(bound, name).toEqual([]);
      await run(filter(100 - extra));
      // Any identity probes precede the requested statement.
      const { length: written } = bound.pop()!;
      expect(written, name).toBe(100);
      expect(bound.splice(0).every(({ length }) => length <= 100), name).toBe(true);
    }
  }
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
  expect(queries.at(-1)?.sql).toBe('delete from `items` where (`items`.`a` = ? or `items`.`b` = ?) limit ?');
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
      message: expect.stringContaining('update with where groups on MySQL'),
    });
    expect(transactions).toBe(0);
    expect(statements).toEqual([]);
  });
});
