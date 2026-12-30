import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import {
  DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, PostgresDialect, SqliteDialect, sql,
  type RawBuilder,
} from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

const openPostgres = () => new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(new PGlite()) }) });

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

  it.each<[string, RawBuilder<boolean>]>([
    ['another escape character', sql`${sql.ref('label')} LIKE ${'%'} ESCAPE '#'`],
    ['another operator', sql`${sql.ref('label')} NOT LIKE ${'%'} ESCAPE '!'`],
    ['an expression instead of a column', sql`${sql`lower(label)`} LIKE ${'%'} ESCAPE '!'`],
    ['a column of another table', sql`${sql.ref('other.label')} LIKE ${'%'} ESCAPE '!'`],
    ['a literal instead of a bound value', sql`${sql.ref('label')} LIKE ${sql.lit('%')} ESCAPE '!'`],
    ['a column instead of a bound value', sql`${sql.ref('label')} LIKE ${sql.ref('id')} ESCAPE '!'`],
  ])('refuses %s', async (_name, predicate) => {
    const query = db.deleteFrom('items').where(predicate).returningAll();
    await expect(executeDeleteReturning(db, 'items', query, [])).rejects.toThrow(/cannot verify the predicate/);
    expect(await remaining()).toEqual(allIds);
  });
});
