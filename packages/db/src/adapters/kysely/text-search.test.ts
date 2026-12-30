import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import {
  DummyDriver, expressionBuilder, ExpressionWrapper, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler,
  PostgresDialect, SqliteDialect, sql, ValueNode, type RawBuilder,
} from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Adapter, WhereClause } from '../../adapter/types.js';
import { pgliteAsPool } from '../../testing/pglite-pool.mjs';
import { executeDeleteReturning } from './delete-returning.js';
import { kyselyAdapter } from './index.js';

type Operator = 'contains' | 'starts_with' | 'ends_with';

const labels = {
  percent: '% mid %',
  underscore: '_ mid _',
  backslash: '\\ mid \\',
  bang: '! mid !',
  mixed: '100%_!\\ mid 100%_!\\',
  plain: 'z mid z',
};
const allIds = Object.keys(labels).sort();
const rows = Object.entries(labels).map(([id, label]) => ({ id, label }));
const search = (operator: Operator, value: string, field = 'label'): WhereClause[] => [{ field, operator, value }];
const isolation = { isolationLevel: 'read_committed' } as const;

// Each search text is found in one row only. The other rows differ from it just in the special character.
const literalSearches = ([
  ['percent', '%'], ['underscore', '_'], ['backslash', '\\'], ['bang', '!'], ['mixed', '100%_!\\'],
] as const).flatMap(([id, text]) => [
  { operator: 'contains' as const, value: `${text} mid ${text}`, id },
  { operator: 'starts_with' as const, value: `${text} mid`, id },
  { operator: 'ends_with' as const, value: `mid ${text}`, id },
]);

const openPostgres = (pg = new PGlite()) => new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });

async function createItems(db: Kysely<any>) {
  await sql`CREATE TABLE items (id TEXT PRIMARY KEY, label TEXT)`.execute(db);
}

async function seed(db: Kysely<any>) {
  await db.deleteFrom('items').execute();
  await db.insertInto('items').values(rows).execute();
}

describe.each([
  { name: 'SQLite', dialect: 'sqlite' as const,
    open: () => new Kysely<any>({ dialect: new SqliteDialect({ database: new Database(':memory:') }) }) },
  { name: 'PostgreSQL', dialect: 'postgres' as const, open: openPostgres },
])('Kysely text search on $name', ({ dialect, open }) => {
  let db: Kysely<any>;
  let adapter: Adapter;

  const find = async (where: WhereClause[]) =>
    (await adapter.findMany<{ id: string }>({ model: 'item', where })).map(({ id }) => id).sort();

  beforeAll(async () => {
    db = open();
    await createItems(db);
    await seed(db);
    adapter = kyselyAdapter({ db, dialect, schema: { item: 'items', aliased: 'items as i' } });
  }, 30_000);
  afterAll(() => db?.destroy());

  it.each(literalSearches)('$operator finds only the row with $value', async ({ operator, value, id }) => {
    expect(await find(search(operator, value))).toEqual([id]);
  });

  it.each(['contains', 'starts_with', 'ends_with'] as const)('%s finds ordinary and empty text', async (operator) => {
    expect(await find(search(operator, 'z'))).toEqual(['plain']);
    expect(await find(search(operator, 'absent'))).toEqual([]);
    expect(await find(search(operator, ''))).toEqual(allIds);
  });

  it('combines with other clauses and accepts qualified and aliased columns', async () => {
    expect(await find([...search('contains', 'mid'), { field: 'id', operator: 'ne', value: 'plain' }]))
      .toEqual(allIds.filter((id) => id !== 'plain'));
    expect(await find(search('starts_with', '%', 'items.label'))).toEqual(['percent']);
    expect(await adapter.count({ model: 'aliased', where: search('ends_with', '%', 'label') })).toBe(1);
    expect(await adapter.count({ model: 'aliased', where: search('ends_with', '%', 'i.label') })).toBe(1);
  });

  it('rejects a column that does not exist', async () => {
    await expect(find(search('contains', 'missing', 'missing'))).rejects.toThrow(/missing/);
  });
});

describe('Kysely text search on PostgreSQL bytea columns', () => {
  let db: Kysely<any>;
  let adapter: Adapter;

  beforeAll(async () => {
    // node-postgres sends a string for a bytea parameter as text. PGlite's own bytea serializer (type 17) refuses one.
    db = openPostgres(new PGlite({ serializers: { 17: (value: string) => value } }));
    await sql`CREATE TABLE files (id TEXT PRIMARY KEY, body BYTEA)`.execute(db);
    adapter = kyselyAdapter({ db, dialect: 'postgres', schema: { file: 'files' } });
  }, 30_000);
  beforeEach(async () => {
    await db.deleteFrom('files').execute();
    await sql`INSERT INTO files VALUES ('match', 'head! mid é tail'), ('other', 'A 50% tai')`.execute(db);
  });
  afterAll(() => db?.destroy());

  const bodySearches = [['contains', ' mid é'], ['starts_with', 'head!'], ['ends_with', 'tail']] as const;

  it.each(bodySearches)('%s finds rows by their bytes', async (operator, value) => {
    const found = await adapter.findMany({ model: 'file', where: search(operator, value, 'body'), select: ['id'] });
    expect(found).toEqual([{ id: 'match' }]);
  });

  it.each(bodySearches)('%s selects rows for a delete that returns them', async (operator, value) => {
    const deleted = await adapter.transaction((trx) => trx.deleteManyReturning!<{ id: string }>(
      { model: 'file', where: search(operator, value, 'body') }), isolation);
    expect(deleted.map(({ id }) => id)).toEqual(['match']);
  });

  // PostgreSQL would read \101 in a bytea parameter as the letter A.
  it.each(['50%', '_', '\\101'])('refuses %s instead of finding other rows', async (value) => {
    await expect(adapter.findMany({ model: 'file', where: search('contains', value, 'body') }))
      .rejects.toMatchObject({ code: '42883' });
  });
});

describe('Kysely text search on SQLite', () => {
  let database: Database.Database;
  let adapter: Adapter;
  let queries: Array<{ sql: string; parameters: readonly unknown[] }>;

  beforeEach(() => {
    database = new Database(':memory:');
    queries = [];
    const db = new Kysely<any>({
      dialect: new SqliteDialect({ database }),
      log: ({ query }) => { queries.push({ sql: query.sql, parameters: query.parameters }); },
    });
    adapter = kyselyAdapter({ db, dialect: 'sqlite', schema: { item: 'items' } });
  });
  afterEach(() => { database.close(); });

  it.each(['contains', 'starts_with', 'ends_with'] as const)('%s calls a replaced two-argument like', async (operator) => {
    // LIKE that ignores case in every language; SQLite's own does so for ASCII only.
    database.function('like', { deterministic: true }, (pattern, value) => {
      const source = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
      return new RegExp(`^${source}$`, 'isu').test(String(value)) ? 1 : 0;
    });
    database.exec("CREATE TABLE items (id TEXT, label TEXT); INSERT INTO items VALUES ('word', 'ÄPFEL!'), ('percent', '5%'), ('digits', '55')");
    expect(await adapter.findMany({ model: 'item', where: search(operator, 'äpfel!'), select: ['id'] })).toEqual([{ id: 'word' }]);
    expect(await adapter.findMany({ model: 'item', where: search(operator, '5%'), select: ['id'] })).toEqual([{ id: 'percent' }]);
  });

  it('finds long text whose characters need no escape', async () => {
    const label = '!'.repeat(30_000);
    database.exec('CREATE TABLE items (id TEXT, label TEXT)');
    database.prepare('INSERT INTO items VALUES (?, ?)').run('long', label);
    expect(await adapter.count({ model: 'item', where: search('contains', label) })).toBe(1);
  });

  it('uses the index of a trigram full-text table', async () => {
    database.exec("CREATE VIRTUAL TABLE items USING fts5(label, tokenize = 'trigram'); INSERT INTO items VALUES ('one mid'), ('two')");
    expect(await adapter.findMany({ model: 'item', where: search('contains', 'mid') })).toEqual([{ label: 'one mid' }]);
    const plan = database.prepare(`EXPLAIN QUERY PLAN ${queries[0].sql}`).all(...queries[0].parameters);
    // FTS5 names the constraint it took from LIKE on column 0. A full scan ends with "INDEX 0:".
    expect(plan).toMatchObject([{ detail: expect.stringMatching(/VIRTUAL TABLE INDEX 0:L0$/) }]);
  });
});

it.each([
  ['contains', '%50!%!_!!!\\%'],
  ['starts_with', '50!%!_!!!\\%'],
  ['ends_with', '%50!%!_!!!\\'],
] as const)('compiles %s with an escape character on Kysely MySQL', async (operator, pattern) => {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new MysqlIntrospector(instance),
      createQueryCompiler: () => new MysqlQueryCompiler(),
    },
    log: ({ query }) => { queries.push({ sql: query.sql, parameters: query.parameters }); },
  });
  const adapter = kyselyAdapter({ db, dialect: 'mysql', schema: { item: 'items' } });
  await adapter.findMany({ model: 'item', where: search(operator, '50%_!\\') });
  expect(queries).toEqual([{ sql: "select * from `items` where `label` LIKE ? ESCAPE '!'", parameters: [pattern] }]);
});

describe('Kysely deletes that return rows found by text search', () => {
  let db: Kysely<any>;

  beforeAll(async () => {
    db = openPostgres();
    await createItems(db);
  }, 30_000);
  beforeEach(() => seed(db));
  afterAll(() => db?.destroy());

  const remaining = async () => (await db.selectFrom('items').select('id').orderBy('id').execute()).map(({ id }) => id);

  it.each(literalSearches)('$operator deletes only the row with $value', async ({ operator, value, id }) => {
    const adapter = kyselyAdapter({ db, dialect: 'postgres', schema: { item: 'items' } });
    const deleted = await adapter.transaction(
      (trx) => trx.deleteManyReturning!({ model: 'item', where: search(operator, value) }), isolation);
    expect(deleted).toEqual([{ id, label: labels[id] }]);
    expect(await remaining()).toEqual(allIds.filter((other) => other !== id));
  });

  // References like the adapter's own, so that only the named part differs from an accepted predicate.
  const { ref, val } = expressionBuilder<any, any>();
  const literal = new ExpressionWrapper(ValueNode.createImmediate('%'));

  it('accepts a plain column and a bound value', async () => {
    const query = db.deleteFrom('items').where(sql<boolean>`${ref('label')} LIKE ${val('!%%')} ESCAPE '!'`).returningAll();
    expect(await executeDeleteReturning(db, 'items', query, [])).toEqual([{ id: 'percent', label: labels.percent }]);
  });

  it.each<[string, RawBuilder<boolean>]>([
    ['another escape character', sql`${ref('label')} LIKE ${val('%')} ESCAPE '#'`],
    ['another operator', sql`${ref('label')} NOT LIKE ${val('%')} ESCAPE '!'`],
    ['an expression instead of a column', sql`${sql`lower(label)`} LIKE ${val('%')} ESCAPE '!'`],
    ['a column of another table', sql`${ref('other.label')} LIKE ${val('%')} ESCAPE '!'`],
    ['a literal instead of a bound value', sql`${ref('label')} LIKE ${literal} ESCAPE '!'`],
    ['a column instead of a bound value', sql`${ref('label')} LIKE ${ref('id')} ESCAPE '!'`],
  ])('refuses %s', async (_name, predicate) => {
    const query = db.deleteFrom('items').where(predicate).returningAll();
    await expect(executeDeleteReturning(db, 'items', query, [])).rejects.toThrow(/cannot verify the predicate/);
    expect(await remaining()).toEqual(allIds);
  });
});
