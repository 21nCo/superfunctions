import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql-proxy';
import { char, integer as pgInteger, pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { customType, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { DummyDriver, Kysely, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OperationNotSupportedError, SchemaValidationError } from '../adapter/errors.js';
import { wrapDeleteManyReturning } from '../adapter/factory.js';
import { wrapWithRowLevelNamespace } from '../adapter/row-level-namespace.js';
import { wrapWithSchema } from '../adapter/schema-codecs.js';
import type { Adapter, WhereClause, WhereNode } from '../adapter/types.js';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { memoryAdapter } from '../adapters/memory/index.js';
import { prismaAdapter } from '../adapters/prisma/index.js';

type LikeOperator = 'like' | 'ilike' | 'not_like' | 'not_ilike';
const operators: LikeOperator[] = ['like', 'ilike', 'not_like', 'not_ilike'];
const model = 'notes';
const match = (operator: LikeOperator, value: unknown, field = 'title'): WhereClause => ({ field, operator, value });

const titles: Record<string, string | null> = {
  lower: 'alpha', upper: 'ALPHA', mixed: 'Alphabet', gap: 'al-pha', empty: '',
  percent: '50% off', underscore: 'a_c', letter: 'abc',
  backslash: 'a\\c', backslashPercent: 'a\\%', star: 'a*c', question: 'a?c', bracket: 'a[b]c', bang: 'a!c',
  accent: 'aéc', lines: 'a\nc', none: null,
};
const rows = Object.entries(titles).map(([id, title]) => ({ id, title, size: title === null ? null : 5 }));
const texts = Object.keys(titles).filter((id) => titles[id] !== null);
const oneBetween = ['underscore', 'letter', 'backslash', 'star', 'question', 'bang', 'accent', 'lines'];

/** The rows `like` and `ilike` find. Their negations find every other row that holds text. */
const vectors: Array<[pattern: string, like: string[], ilike?: string[]]> = [
  ['alpha', ['lower'], ['lower', 'upper']],
  ['ALPHA', ['upper'], ['lower', 'upper']],
  ['alpha%', ['lower'], ['lower', 'upper', 'mixed']],
  ['%PHA%', ['upper'], ['lower', 'upper', 'mixed', 'gap']],
  ['al%pha', ['lower', 'gap'], ['lower', 'upper', 'gap']],
  ['a%b%c', ['letter', 'bracket']],
  ['%', texts],
  ['%%', texts],
  ['', ['empty']],
  ['_%', texts.filter((id) => id !== 'empty')],
  ['a_c', oneBetween],
  ['A_C', [], oneBetween],
  ['___', [...oneBetween, 'backslashPercent']],
  ['50% off', ['percent']],
  ['a\\c', ['backslash']],
  ['a\\%', ['backslash', 'backslashPercent']],
  ['a\\_', ['backslash', 'backslashPercent']],
  ['a*c', ['star']],
  ['*', []],
  ['a?c', ['question']],
  ['a[b]c', ['bracket']],
  ['a[%', ['bracket']],
  ['a[bc]c', []],
  ['a!c', ['bang']],
  ['%!%', ['bang']],
];

interface Fixture { adapter: Adapter; close: () => Promise<void> }
const ddl = 'CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT, size INTEGER, __ns TEXT)';

const fixtures: Array<[name: string, open: () => Promise<Fixture>]> = [
  ['memory', async () => {
    const adapter = memoryAdapter();
    return { adapter, close: () => adapter.close() };
  }],
  ['Drizzle SQLite', async () => {
    const client = new Database(':memory:');
    client.exec(ddl);
    const notes = sqliteTable(model, { id: text('id').primaryKey(), title: text('title'), size: integer('size'), __ns: text('__ns') });
    const adapter = drizzleAdapter({ db: drizzleSqlite(client, { schema: { notes } }), dialect: 'sqlite' });
    return { adapter, close: async () => { client.close(); } };
  }],
  ['Drizzle PostgreSQL', async () => {
    const client = new PGlite();
    await client.exec(ddl);
    const notes = pgTable(model, { id: pgText('id').primaryKey(), title: pgText('title'), size: pgInteger('size'), __ns: pgText('__ns') });
    const adapter = drizzleAdapter({ db: drizzlePglite(client, { schema: { notes } }), dialect: 'postgres' });
    return { adapter, close: () => client.close() };
  }],
];

describe.each(fixtures)('LIKE patterns on %s', (_name, open) => {
  let fixture: Fixture;
  beforeAll(async () => {
    fixture = await open();
    await fixture.adapter.createMany({ model, data: rows });
  }, 30_000);
  afterAll(async () => { await fixture?.close(); });

  const find = async (where: WhereNode[]): Promise<string[]> =>
    (await fixture.adapter.findMany<{ id: string }>({ model, where })).map(({ id }) => id).sort();

  it('reports the capability', () => {
    expect(fixture.adapter.capabilities.operations.likePatterns).toBe(true);
  });

  it.each(vectors)('matches %j', async (pattern, like, ilike = like) => {
    const others = (ids: string[]) => texts.filter((id) => !ids.includes(id)).sort();
    expect(await find([match('like', pattern)])).toEqual([...like].sort());
    expect(await find([match('ilike', pattern)])).toEqual([...ilike].sort());
    expect(await find([match('not_like', pattern)])).toEqual(others(like));
    expect(await find([match('not_ilike', pattern)])).toEqual(others(ilike));
    expect(await fixture.adapter.count({ model, where: [match('not_ilike', pattern)] })).toBe(others(ilike).length);
  });

  it('matches no field that holds no text, negated or not', async () => {
    for (const operator of operators) {
      expect(await find([match(operator, '%', 'size')])).toEqual([]);
      expect(await find([match(operator, 'x', 'size')])).toEqual([]);
    }
  });

  it('combines with groups and connectors', async () => {
    expect(await find([{ group: 'not', clauses: [match('ilike', '_%')] }])).toEqual(['empty', 'none']);
    expect(await find([{ group: 'or', clauses: [match('like', 'ALPHA'), match('like', 'a[%')] }])).toEqual(['bracket', 'upper']);
    expect(await find([match('not_like', '%'), { field: 'title', operator: 'eq', value: null, connector: 'OR' }])).toEqual(['none']);
  });

  it('binds a pattern as a value', async () => {
    expect(await find([match('like', "' OR 1=1 --")])).toEqual([]);
    expect(await find([match('ilike', "%' OR '1'='1")])).toEqual([]);
  });

  it('rejects an invalid value, and upsert', async () => {
    for (const operator of operators) {
      for (const value of [null, 5, ['a'], 'a\0', '\uD800']) {
        await expect(find([match(operator, value)])).rejects.toBeInstanceOf(SchemaValidationError);
      }
      await expect(fixture.adapter.upsert({ model, where: [match(operator, 'a%')], create: { id: 'new' }, update: { size: 1 } }))
        .rejects.toBeInstanceOf(OperationNotSupportedError);
    }
  });

  it('stays inside the namespace for reads and writes', async () => {
    const adapter = wrapWithRowLevelNamespace(fixture.adapter, { enabled: true });
    await adapter.create({ model, data: { id: 'ns-a', title: 'Scoped A' }, namespace: 'a' });
    await adapter.create({ model, data: { id: 'ns-b', title: 'Scoped B' }, namespace: 'b' });
    const where = [match('ilike', 'scoped%')];
    expect(await adapter.findMany({ model, where, namespace: 'a' })).toMatchObject([{ id: 'ns-a' }]);
    for (const operator of operators) {
      // Dropping the clause would widen the delete to the whole namespace.
      for (const field of ['__ns', 'notes.__ns', '__NS']) {
        await expect(adapter.deleteMany({ model, where: [match(operator, 'x', field)], namespace: 'a' }))
          .rejects.toThrow('namespace column');
      }
    }
    expect(await adapter.updateMany({ model, where, data: { size: 9 }, namespace: 'a' })).toBe(1);
    expect(await adapter.deleteMany({ model, where: [match('not_like', 'x')], namespace: 'a' })).toBe(1);
    expect(await adapter.deleteMany({ model, where, namespace: 'b' })).toBe(1);
  });

  it('matches no field a schema declares as another type, and needs the declared name', async () => {
    const adapter = wrapWithSchema(fixture.adapter, {
      notes: { modelName: model, fields: { id: { type: 'string' }, title: { type: 'json', jsonStorageType: 'json-text' } } },
    });
    for (const operator of operators) {
      expect(await adapter.count({ model, where: [match(operator, 'alpha')] })).toBe(0);
      await expect(adapter.count({ model, where: [match(operator, 'alpha', 'notes.title')] })).rejects.toThrow('declared in the schema');
    }
    expect(await adapter.count({ model, where: [match('like', 'low_r', 'id')] })).toBe(1);
  });
});

it('sees the padding of a PostgreSQL CHAR(n) value, as a read does', async () => {
  const client = new PGlite();
  await client.exec("CREATE TABLE notes (code CHAR(5)); INSERT INTO notes VALUES ('Ab')");
  const adapter = drizzleAdapter({
    db: drizzlePglite(client, { schema: { notes: pgTable(model, { code: char('code', { length: 5 }) }) } }), dialect: 'postgres',
  });
  try {
    expect(await adapter.count({ model, where: [match('like', 'Ab', 'code')] })).toBe(0);
    expect(await adapter.count({ model, where: [match('like', 'Ab   ', 'code')] })).toBe(1);
    expect(await adapter.count({ model, where: [match('ilike', 'aB___', 'code')] })).toBe(1);
  } finally {
    await client.close();
  }
}, 30_000);

it('compiles to character-wise LIKE without a backslash escape on MySQL', async () => {
  const query = vi.fn(async (_sql: string, _params: unknown[]) => ({ rows: [] }));
  const notes = mysqlTable(model, { title: varchar('title', { length: 255 }) });
  const adapter = drizzleAdapter({ db: drizzleMysql(query, { schema: { notes } }), dialect: 'mysql' });
  for (const operator of operators) await adapter.findMany({ model, where: [match(operator, 'a\\!_%')] });

  const column = 'CONVERT(`notes`.`title` USING utf8mb4) COLLATE utf8mb4_bin';
  const value = 'CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin';
  const like = `${column} LIKE ${value} ESCAPE '!'`;
  const ilike = `lower(${column}) LIKE lower(${value}) ESCAPE '!'`;
  expect(query.mock.calls.map(([sql, params]) => [sql, params])).toEqual(
    [like, ilike, `NOT (${like})`, `NOT (${ilike})`].map((condition) => [
      `select \`title\` from \`notes\` where (charset(\`notes\`.\`title\`) <> 'binary' AND ${condition})`, ['a\\!!_%'],
    ]),
  );
});

it('rejects a pattern D1 would refuse, before the query runs', async () => {
  const bound = vi.fn((..._params: unknown[]) => ({ raw: async () => [] }));
  const binding = { prepare: () => ({ bind: bound }) } as unknown as Parameters<typeof drizzleD1>[0];
  const notes = sqliteTable(model, { title: text('title') });
  const adapter = drizzleAdapter({ db: drizzleD1(binding, { schema: { notes } }), dialect: 'sqlite' });
  const search = (operator: LikeOperator, value: string) => adapter.findMany({ model, where: [match(operator, value)] });

  await expect(search('ilike', 'a'.repeat(51))).rejects.toBeInstanceOf(SchemaValidationError);
  // GLOB needs brackets around its own wildcards.
  await expect(search('not_like', '*'.repeat(17))).rejects.toBeInstanceOf(SchemaValidationError);
  expect(bound).not.toHaveBeenCalled();
  await search('ilike', '*'.repeat(50));
  await search('like', '*?[%_');
  expect(bound.mock.calls).toEqual([['*'.repeat(50)], ['[*][?][[]*?']]);
});

it('goes by the Drizzle column type when stored text can differ from the value read', async () => {
  const client = new Database(':memory:');
  client.exec('CREATE TABLE notes (id TEXT, extra TEXT, code TEXT)');
  const json = customType<{ data: unknown; driverData: string }>({ dataType: () => 'text', toDriver: (value) => JSON.stringify(value) });
  const notes = sqliteTable(model, { id: text('id'), extra: text('extra', { mode: 'json' }), code: json('code') });
  const adapter = drizzleAdapter({ db: drizzleSqlite(client, { schema: { notes } }), dialect: 'sqlite' });
  try {
    await adapter.create({ model, data: { id: 'one', extra: { a: 1 }, code: 'x' } });
    for (const operator of operators) {
      expect(await adapter.deleteMany({ model, where: [match(operator, '%a%', 'extra')] })).toBe(0);
      expect(await adapter.deleteMany({ model, where: [match(operator, 'z', 'extra')] })).toBe(0);
      await expect(adapter.deleteMany({ model, where: [match(operator, 'z', 'code')] })).rejects.toThrow(`${operator} cannot search code`);
    }
    expect(await adapter.count({ model })).toBe(1);
  } finally {
    client.close();
  }
});

it('is refused without the capability and by deleteManyReturning, before any query runs', async () => {
  const dispatched = vi.fn(async () => []);
  const kysely = new Kysely<any>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new SqliteIntrospector(db),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
    log: dispatched,
  });
  const adapters = [
    kyselyAdapter({ db: kysely, dialect: 'sqlite', schema: { notes: model } }),
    prismaAdapter({
      prisma: { notes: { findMany: dispatched, count: dispatched, deleteMany: dispatched } },
      provider: 'postgresql', modelMap: { notes: model },
    }),
  ];
  const context = { log: { debug() {} }, schema: {}, transformOutput: async (row: unknown) => row } as any;
  for (const operator of operators) {
    const scope = { model, where: [match(operator, 'a%')] };
    for (const base of adapters) {
      expect(base.capabilities.operations.likePatterns).toBeUndefined();
      const declared = wrapWithSchema(base, { notes: { modelName: model, fields: { title: { type: 'string' } } } });
      for (const adapter of [base, declared, wrapWithRowLevelNamespace(base, { enabled: true })]) {
        await expect(adapter.findMany({ ...scope, namespace: 'a' })).rejects.toBeInstanceOf(OperationNotSupportedError);
        await expect(adapter.count({ ...scope, namespace: 'a' })).rejects.toBeInstanceOf(OperationNotSupportedError);
        await expect(adapter.deleteMany({ ...scope, namespace: 'a' })).rejects.toBeInstanceOf(OperationNotSupportedError);
      }
    }
    await expect(wrapDeleteManyReturning(context, dispatched)(scope)).rejects.toBeInstanceOf(OperationNotSupportedError);
  }
  expect(dispatched).not.toHaveBeenCalled();
});
