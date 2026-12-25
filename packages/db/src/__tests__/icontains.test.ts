import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { integer as pgInteger, pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { customType, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  CamelCasePlugin, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, ParseJSONResultsPlugin,
  PostgresDialect, SqliteDialect, type KyselyPlugin,
} from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OperationNotSupportedError, SchemaValidationError } from '../adapter/errors.js';
import { wrapDeleteManyReturning } from '../adapter/factory.js';
import { wrapWithRowLevelNamespace } from '../adapter/row-level-namespace.js';
import { wrapWithSchema } from '../adapter/schema-codecs.js';
import type { Adapter, TableSchemaMap, WhereClause, WhereNode } from '../adapter/types.js';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { memoryAdapter } from '../adapters/memory/index.js';
import { prismaAdapter } from '../adapters/prisma/index.js';
import { pgliteAsPool } from '../testing/pglite-pool.mjs';

const model = 'books';
const icontains = (value: unknown, field = 'title', connector?: 'AND' | 'OR'): WhereClause =>
  ({ field, operator: 'icontains', value, ...(connector && { connector }) });

const rows = [
  { id: 'habits', title: 'Atomic Habits', pages: 1231 },
  { id: 'upper', title: 'ATOMIC', pages: 5 },
  { id: 'inner', title: 'subatomic', pages: 5 },
  { id: 'short', title: 'Atom', pages: 5 },
  { id: 'percent', title: 'Save 50% Now', pages: 5 },
  { id: 'percent-decoy', title: 'Save 50 Right Now', pages: 5 },
  { id: 'underscore', title: 'Snake_Case', pages: 5 },
  { id: 'underscore-decoy', title: 'SnakeXCase', pages: 5 },
  { id: 'bang', title: 'Oh!No', pages: 5 },
  { id: 'bang-decoy', title: 'OhNo', pages: 5 },
  { id: 'backslash', title: 'C:\\Path', pages: 5 },
  { id: 'backslash-decoy', title: 'C:Path', pages: 5 },
  { id: 'accent', title: 'Café', pages: 5 },
  { id: 'none', title: null, pages: null },
];
const stringRowIds = rows.filter(({ title }) => title !== null).map(({ id }) => id);

const matches: Array<[name: string, where: WhereClause[], ids: string[]]> = [
  ['a lowercase value', [icontains('atomic')], ['habits', 'upper', 'inner']],
  ['an uppercase value', [icontains('ATOMIC')], ['habits', 'upper', 'inner']],
  ['% literally', [icontains('50% n')], ['percent']],
  ['_ literally', [icontains('SNAKE_c')], ['underscore']],
  ['! literally', [icontains('H!n')], ['bang']],
  ['\\ literally', [icontains(':\\p')], ['backslash']],
  ['accents exactly', [icontains('cafe')], []],
  ['ASCII letters beside an accent', [icontains('CAF')], ['accent']],
  ['an empty value against every string', [icontains('')], stringRowIds],
  ['no integer column', [icontains('23', 'pages')], []],
  ['no column with an empty value unless it holds text', [icontains('', 'pages')], []],
  ['clauses joined by OR', [icontains('HABITS'), icontains('snake_', 'title', 'OR')], ['habits', 'underscore']],
];

interface Fixture { adapter: Adapter; close: () => Promise<void> }

const createTable = 'CREATE TABLE books (id TEXT PRIMARY KEY, __ns TEXT, title TEXT, pages INTEGER)';

function openSqlite(): Database.Database {
  const sqlite = new Database(':memory:');
  sqlite.exec(createTable);
  return sqlite;
}

async function openPglite(): Promise<PGlite> {
  const client = new PGlite();
  await client.exec(createTable);
  return client;
}

const fixtures: Array<[name: string, open: () => Promise<Fixture>]> = [
  ['memory', async () => {
    const adapter = memoryAdapter();
    return { adapter, close: () => adapter.close() };
  }],
  ['Drizzle SQLite', async () => {
    const sqlite = openSqlite();
    const books = sqliteTable(model, {
      id: text('id').primaryKey(), __ns: text('__ns'), title: text('title'), pages: integer('pages'),
    });
    const db = drizzleSqlite(sqlite, { schema: { books } });
    return { adapter: drizzleAdapter({ db, dialect: 'sqlite' }), close: async () => { sqlite.close(); } };
  }],
  ['Kysely SQLite', async () => {
    const db = new Kysely<any>({ dialect: new SqliteDialect({ database: openSqlite() }) });
    return { adapter: kyselyAdapter({ db, dialect: 'sqlite', schema: { books: model } }), close: () => db.destroy() };
  }],
  ['Drizzle PostgreSQL', async () => {
    const client = await openPglite();
    const books = pgTable(model, {
      id: pgText('id').primaryKey(), __ns: pgText('__ns'), title: pgText('title'), pages: pgInteger('pages'),
    });
    const db = drizzlePglite(client, { schema: { books } });
    return { adapter: drizzleAdapter({ db, dialect: 'postgres' }), close: () => client.close() };
  }],
  ['Kysely PostgreSQL', async () => {
    const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(await openPglite()) as any }) });
    return { adapter: kyselyAdapter({ db, dialect: 'postgres', schema: { books: model } }), close: () => db.destroy() };
  }],
];

describe.each(fixtures)('icontains on %s', (_name, open) => {
  let fixture: Fixture;
  beforeAll(async () => {
    fixture = await open();
    await fixture.adapter.createMany({ model, data: rows });
  }, 30_000);
  afterAll(async () => { await fixture?.close(); });

  it('reports the capability', () => {
    expect(fixture.adapter.capabilities.operations.caseInsensitiveContains).toBe(true);
  });

  it.each(matches)('matches %s', async (_case, where, ids) => {
    const found = await fixture.adapter.findMany<{ id: string }>({ model, where });
    expect(found.map(({ id }) => id).sort()).toEqual([...ids].sort());
    expect(await fixture.adapter.count({ model, where })).toBe(ids.length);
  });

  it('rejects a value that is not a well-formed string, and upsert', async () => {
    for (const value of [null, 5, ['atomic'], 'a\0', '\uD800']) {
      await expect(fixture.adapter.findMany({ model, where: [icontains(value)] }))
        .rejects.toBeInstanceOf(SchemaValidationError);
    }
    await expect(fixture.adapter.upsert({
      model, where: [icontains('atomic')], create: { id: 'new' }, update: { title: 'changed' },
    })).rejects.toBeInstanceOf(OperationNotSupportedError);
  });

  it('stays inside the namespace', async () => {
    const adapter = wrapWithRowLevelNamespace(fixture.adapter, { enabled: true });
    await adapter.create({ model, data: { id: 'ns-alpha', title: 'Scoped Alpha' }, namespace: 'alpha' });
    await adapter.create({ model, data: { id: 'ns-beta', title: 'Scoped Beta' }, namespace: 'beta' });
    const search = (where: WhereClause[], namespace: string) => adapter.findMany({ model, where, namespace });

    expect(await search([icontains('SCOPED')], 'alpha')).toMatchObject([{ id: 'ns-alpha' }]);
    expect(await search([icontains('SCOPED'), icontains('beta', 'title', 'OR')], 'alpha'))
      .toMatchObject([{ id: 'ns-alpha' }]);
    expect(await search([icontains('beta')], 'alpha')).toEqual([]);

    // Dropping the clause would widen the delete to the whole namespace.
    await expect(adapter.deleteMany({ model, where: [icontains('nomatch', '__ns')], namespace: 'alpha' }))
      .rejects.toThrow('namespace column');
    for (const field of ['books.__ns', 'books . __ns', '__NS']) {
      await expect(adapter.findMany({ model, where: [icontains('alpha', field)], namespace: 'alpha' }))
        .rejects.toThrow('namespace column');
    }

    expect(await adapter.updateMany({
      model, where: [icontains('SCOPED')], data: { pages: 9 }, namespace: 'alpha',
    })).toBe(1);
    expect(await adapter.deleteMany({ model, where: [icontains('SCOPED')], namespace: 'beta' })).toBe(1);
    expect(await adapter.deleteMany({ model, where: [icontains('SCOPED')], namespace: 'alpha' })).toBe(1);
  });
});

it('matches PostgreSQL varchar, char, enum and text domain columns, but not uuid or jsonb', async () => {
  const client = new PGlite();
  await client.exec(`
    CREATE TYPE mood AS ENUM ('Atomic');
    CREATE DOMAIN label AS TEXT;
    CREATE TABLE kinds (v VARCHAR(20), c CHAR(20), e mood, d label, u UUID, j JSONB);
    INSERT INTO kinds VALUES ('Atomic', 'Atomic', 'Atomic', 'Atomic', '00000000-0000-4000-8000-00000000000a', '"Atomic"');
  `);
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(client) as any }) });
  try {
    const adapter = kyselyAdapter({ db, dialect: 'postgres', schema: { kinds: 'kinds' } });
    const counts: Record<string, number> = {};
    for (const field of ['v', 'c', 'e', 'd', 'u', 'j']) {
      counts[field] = await adapter.count({ model: 'kinds', where: [icontains('A', field)] });
    }
    expect(counts).toEqual({ v: 1, c: 1, e: 1, d: 1, u: 0, j: 0 });
    // Reading a CHAR(n) value returns its padding, so the search sees it too.
    expect(await adapter.findMany({ model: 'kinds', where: [icontains('atomic ', 'c')], select: ['c'] }))
      .toEqual([{ c: 'Atomic'.padEnd(20) }]);
    expect(await adapter.count({ model: 'kinds', where: [icontains('atomic ', 'v')] })).toBe(0);
    await client.exec('INSERT INTO kinds DEFAULT VALUES');
    expect(await adapter.count({ model: 'kinds', where: [icontains('', 'c')] })).toBe(1);
  } finally {
    await db.destroy();
  }
}, 30_000);

it('compiles the guarded lower() form on Kysely MySQL', async () => {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new MysqlIntrospector(instance),
      createQueryCompiler: () => new MysqlQueryCompiler(),
    },
    log: ({ query }) => { queries.push({ sql: query.sql.replace(/\s+/g, ' '), parameters: query.parameters }); },
  });
  const adapter = kyselyAdapter({ db, dialect: 'mysql', schema: { books: model } });
  expect(adapter.capabilities.operations.caseInsensitiveContains).toBe(true);
  await adapter.findMany({ model, where: [icontains('50%_!\\')] });
  expect(queries).toEqual([{
    sql: "select * from `books` where (charset(`title`) <> 'binary' "
      + 'AND lower(CONVERT(`title` USING utf8mb4) COLLATE utf8mb4_bin) '
      + "LIKE lower(CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin) ESCAPE '!')",
    parameters: ['%50!%!_!!!\\%'],
  }]);
});

it('is refused by Prisma before any query runs', async () => {
  const dispatched = vi.fn();
  const adapter = prismaAdapter({
    prisma: { books: { findMany: dispatched, count: dispatched, deleteMany: dispatched } },
    provider: 'postgresql',
    modelMap: { books: model },
  });
  expect(adapter.capabilities.operations.caseInsensitiveContains).toBeUndefined();
  const scope = { model, where: [icontains('atomic')] };
  await expect(adapter.findMany(scope)).rejects.toBeInstanceOf(OperationNotSupportedError);
  await expect(adapter.count(scope)).rejects.toBeInstanceOf(OperationNotSupportedError);
  await expect(adapter.deleteMany(scope)).rejects.toBeInstanceOf(OperationNotSupportedError);
  expect(dispatched).not.toHaveBeenCalled();
});

it('folds ASCII letters in the "C" collation on PostgreSQL, whatever the locale', async () => {
  const queries: string[] = [];
  const client = await openPglite();
  const db = new Kysely<any>({
    dialect: new PostgresDialect({ pool: pgliteAsPool(client) as any }),
    log: ({ query }) => { queries.push(query.sql.replace(/\s+/g, ' ')); },
  });
  try {
    const adapter = kyselyAdapter({ db, dialect: 'postgres', schema: { books: model } });
    await adapter.findMany({ model, where: [icontains('atomic')] });
    expect(queries[0]).toContain('lower(lower(format(\'%s\', "title") COLLATE "C") COLLATE "default") '
      + 'LIKE lower(lower($1::text COLLATE "C") COLLATE "default") ESCAPE');
  } finally {
    await db.destroy();
  }
}, 30_000);

it('is refused by deleteManyReturning before the delete runs', async () => {
  const execute = vi.fn(async () => []);
  const context = { log: { debug() {} }, schema: {}, transformOutput: async (row: unknown) => row } as any;
  await expect(wrapDeleteManyReturning(context, execute)({ model, where: [icontains('atomic')] }))
    .rejects.toBeInstanceOf(OperationNotSupportedError);
  expect(execute).not.toHaveBeenCalled();
});

it('keeps the search text as given through the schema codecs', async () => {
  const schema: TableSchemaMap = {
    books: {
      modelName: model,
      fields: {
        id: { type: 'string' }, title: { type: 'string' }, addedAt: { type: 'date' },
      },
    },
  };
  const adapter = wrapWithSchema(memoryAdapter(), schema);
  await adapter.create({ model, data: { id: 'one', title: 'Atomic', addedAt: new Date(0) } });
  expect(await adapter.findMany({ model, where: [icontains('atomic')] })).toMatchObject([{ id: 'one' }]);
  expect(await adapter.findMany({ model, where: [icontains('atomic', 'addedAt')] })).toEqual([]);
});

it.each(fixtures)('adds no match for a JSON text field, and keeps the rest of the filter, on %s', async (_name, open) => {
  const { adapter: base, close } = await open();
  const adapter = wrapWithSchema(base, {
    books: {
      modelName: model,
      fields: { id: { type: 'string' }, title: { type: 'string' }, __ns: { type: 'json', jsonStorageType: 'json-text' } },
    },
  });
  try {
    await adapter.create({ model, data: { id: 'title', title: 'Atomic', __ns: { category: 'other' } } });
    await adapter.create({ model, data: { id: 'json', title: 'Other', __ns: { category: 'Atomic' } } });
    const either = [icontains('atomic'), icontains('atomic', '__ns', 'OR')];
    const filters: WhereNode[][] = [either];
    if (base.capabilities.operations.whereGroups) filters.push([{ group: 'or', clauses: either }]);
    for (const where of filters) {
      expect(await adapter.findMany({ model, where })).toMatchObject([{ id: 'title' }]);
      expect(await adapter.updateMany({ model, where, data: { pages: 9 } })).toBe(1);
    }
    expect(await adapter.deleteMany({ model, where: [icontains('', '__ns')] })).toBe(0);
  } finally {
    await close();
  }
}, 30_000);

it('never matches a declared non-string field that is stored as text', async () => {
  const sqlite = openSqlite();
  const db = new Kysely<any>({ dialect: new SqliteDialect({ database: sqlite }) });
  const schema: TableSchemaMap = {
    books: {
      modelName: model,
      fields: { id: { type: 'string' }, title: { type: 'date', dateStorageType: 'iso-text' } },
    },
  };
  try {
    for (const adapter of [
      wrapWithSchema(memoryAdapter(), schema),
      wrapWithSchema(kyselyAdapter({ db, dialect: 'sqlite', schema: { books: model } }), schema),
    ]) {
      await adapter.create({ model, data: { id: 'dated', title: new Date(0) } });
      for (const value of ['', '1970']) {
        expect(await adapter.count({ model, where: [icontains(value)] })).toBe(0);
        expect(await adapter.deleteMany({ model, where: [icontains(value)] })).toBe(0);
      }
      expect(await adapter.count({ model, where: [icontains(''), icontains('dat', 'id', 'OR')] })).toBe(1);
      // Another spelling of the column would skip the declared type.
      for (const field of ['books.title', 'TITLE', 'constructor']) {
        await expect(adapter.deleteMany({ model, where: [icontains('', field)] }))
          .rejects.toThrow('declared in the schema');
      }
      expect(await adapter.count({ model })).toBe(1);
    }
  } finally {
    await db.destroy();
  }
});

it.each(fixtures)('compiles a declared non-string field to a false predicate on %s', async (_name, open) => {
  const { adapter: base, close } = await open();
  // Both wrappers convert the clause, so the second one receives the first one's result.
  const schema: TableSchemaMap = {
    books: { modelName: model, fields: { id: { type: 'string' }, title: { type: 'json' } } },
  };
  const adapter = wrapWithSchema(wrapWithSchema(base, schema), schema);
  try {
    await base.create({ model, data: { id: 'control', title: 'a\u0001b' } });
    for (const value of ['', 'a', '\u0001']) {
      expect(await adapter.count({ model, where: [icontains(value)] })).toBe(0);
      expect(await adapter.deleteMany({ model, where: [icontains(value)] })).toBe(0);
    }
    expect(await adapter.count({ model, where: [icontains('a'), icontains('CONTROL', 'id', 'OR')] })).toBe(1);
  } finally {
    await close();
  }
}, 30_000);

it('reports an unsupported operation before the schema checks a JSON text field', async () => {
  const schema: TableSchemaMap = {
    books: { modelName: model, fields: { extra: { type: 'json', jsonStorageType: 'json-text' } } },
  };
  const where = [icontains('atomic', 'extra')];
  const prisma = wrapWithSchema(prismaAdapter({ prisma: { books: {} }, provider: 'postgresql', modelMap: { books: model } }), schema);
  await expect(prisma.findMany({ model, where })).rejects.toBeInstanceOf(OperationNotSupportedError);
  await expect(wrapWithSchema(memoryAdapter(), schema).upsert({ model, where, create: {}, update: {} }))
    .rejects.toBeInstanceOf(OperationNotSupportedError);
});

it('never matches a Drizzle SQLite JSON column stored as text, without an adapter schema', async () => {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE books (id TEXT PRIMARY KEY, extra TEXT, code TEXT)');
  const books = sqliteTable(model, {
    id: text('id').primaryKey(), extra: text('extra', { mode: 'json' }), code: text('code'),
  });
  const adapter = drizzleAdapter({ db: drizzleSqlite(sqlite, { schema: { books } }), dialect: 'sqlite' });
  try {
    await adapter.create({ model, data: { id: 'one', extra: { category: 'Atomic' }, code: 'Atomic' } });
    for (const value of ['atomic', '']) {
      const where = [icontains(value, 'extra')];
      expect(await adapter.findMany({ model, where })).toEqual([]);
      expect(await adapter.updateMany({ model, where, data: { code: 'changed' } })).toBe(0);
      expect(await adapter.deleteMany({ model, where })).toBe(0);
    }
    expect(await adapter.findMany({ model, where: [icontains('atomic', 'code')] }))
      .toEqual([{ id: 'one', extra: { category: 'Atomic' }, code: 'Atomic' }]);
  } finally {
    sqlite.close();
  }
});

// Each connection stores values as JSON text and parses them again when it reads a row.
const decodingFixtures: Array<[name: string, open: () => Fixture]> = [
  ['a Drizzle custom type', () => {
    const sqlite = openSqlite();
    const json = customType<{ data: unknown; driverData: string }>({
      dataType: () => 'text',
      toDriver: (value) => JSON.stringify(value),
      fromDriver: (value) => JSON.parse(value),
    });
    const books = sqliteTable(model, { id: text('id').primaryKey(), title: json('title'), pages: integer('pages') });
    const db = drizzleSqlite(sqlite, { schema: { books } });
    return { adapter: drizzleAdapter({ db, dialect: 'sqlite' }), close: async () => { sqlite.close(); } };
  }],
  ...([
    ['the Kysely JSON results plugin', new ParseJSONResultsPlugin()],
    ['a custom Kysely result plugin', {
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => ({
        ...result,
        rows: result.rows.map((row) => ({
          ...row, ...(typeof row.title === 'string' && /^[{"]/.test(row.title) && { title: JSON.parse(row.title) }),
        })),
      }),
    }],
  ] satisfies Array<[string, KyselyPlugin]>).map(([name, plugin]): [string, () => Fixture] => [name, () => {
    const db = new Kysely<any>({ dialect: new SqliteDialect({ database: openSqlite() }), plugins: [plugin] });
    return { adapter: kyselyAdapter({ db, dialect: 'sqlite', schema: { books: model } }), close: () => db.destroy() };
  }]),
];

describe.each(decodingFixtures)('icontains with %s', (name, open) => {
  const declareTitle = (type: 'string' | 'json'): TableSchemaMap => ({
    books: { modelName: model, fields: { id: { type: 'string' }, title: { type } } },
  });
  // The custom type encodes values itself; the plugins only decode them.
  const stored = (value: unknown) => name.startsWith('a Drizzle') ? value : JSON.stringify(value);
  const everyCall = (adapter: Adapter, where: WhereClause[]) => [
    () => adapter.findOne({ model, where }),
    () => adapter.findMany({ model, where }),
    () => adapter.count({ model, where }),
    () => adapter.update({ model, where, data: { pages: 9 } }),
    () => adapter.updateMany({ model, where, data: { pages: 9 } }),
    () => adapter.delete({ model, where }),
    () => adapter.deleteMany({ model, where }),
  ];

  it.each([
    ['no schema declares', { category: 'Atomic' }, (adapter: Adapter) => adapter],
    ['a schema declares as a string', 'Atomic', (adapter: Adapter) =>
      wrapWithRowLevelNamespace(wrapWithSchema(adapter, declareTitle('string')), { enabled: false })],
  ])('refuses a field that %s, before any row changes', async (_case, title, wrap) => {
    const { adapter: base, close } = open();
    const adapter = wrap(base);
    try {
      await base.create({ model, data: { id: 'one', title: stored(title), pages: 1 } });
      const before = await base.findMany({ model });
      expect(before).toHaveLength(1);
      // A quotation mark is only in the stored form of the string.
      for (const where of [
        [icontains('atomic')], [icontains('"')], [icontains('')], [icontains('one', 'id'), icontains('atomic', 'title', 'OR')],
      ]) {
        const calls = everyCall(adapter, where);
        // Drizzle has no asynchronous SQLite transactions.
        if (!name.startsWith('a Drizzle')) {
          calls.push(() => adapter.transaction((trx) => trx.deleteMany({ model, where })));
        }
        for (const call of calls) {
          const error = await call().then(() => undefined, (reason: unknown) => reason);
          expect(error).toBeInstanceOf(TypeError);
          expect((error as TypeError).message).toContain('icontains cannot search');
        }
      }
      expect(await base.findMany({ model })).toEqual(before);
    } finally {
      await close();
    }
  });

  it('never matches a field that a schema declares as another type', async () => {
    const { adapter, close } = open();
    try {
      await adapter.create({ model, data: { id: 'one', title: stored({ category: 'Atomic' }), pages: 1 } });
      const other = wrapWithSchema(adapter, declareTitle('json'));
      expect(await other.updateMany({ model, where: [icontains('atomic')], data: { pages: 9 } })).toBe(0);
      expect(await other.deleteMany({ model, where: [icontains('atomic')] })).toBe(0);
    } finally {
      await close();
    }
  });
});

// Memory queues each operation and reads the filter when its turn comes.
it.each(fixtures.slice(1))('uses the filter as it was when the call was made, on %s', async (_name, open) => {
  const { adapter, close } = await open();
  try {
    await adapter.createMany({ model, data: [{ id: 'one', title: 'Atomic', pages: 1 }, { id: 'two', title: 'Other', pages: 1 }] });
    // A caller that empties its array after the call must not widen the statement to the whole table.
    const run = async <T>(call: (where: WhereClause[]) => Promise<T>, clause = icontains('atomic')): Promise<T> => {
      const where = [clause];
      const pending = call(where);
      where.length = 0;
      return pending;
    };
    expect(await run((where) => adapter.findMany({ model, where }))).toHaveLength(1);
    expect(await run((where) => adapter.count({ model, where }))).toBe(1);
    expect(await run((where) => adapter.deleteMany({ model, where }), { field: 'id', operator: 'eq', value: 'none' })).toBe(0);
    expect(await run((where) => adapter.deleteMany({ model, where }))).toBe(1);
    expect(await adapter.findMany({ model })).toMatchObject([{ id: 'two' }]);
  } finally {
    await close();
  }
}, 30_000);

it('works behind Kysely plugins that keep stored values', async () => {
  const db = new Kysely<any>({ dialect: new SqliteDialect({ database: openSqlite() }), plugins: [new CamelCasePlugin()] });
  const adapter = kyselyAdapter({ db: db.withSchema('main'), dialect: 'sqlite', schema: { books: model } });
  try {
    await adapter.create({ model, data: { id: 'one', title: 'Atomic' } });
    expect(await adapter.count({ model, where: [icontains('atomic')] })).toBe(1);
  } finally {
    await db.destroy();
  }
});

describe('icontains inside where groups', () => {
  const schema: TableSchemaMap = {
    books: { modelName: model, fields: { id: { type: 'string' }, title: { type: 'string' }, addedAt: { type: 'date' } } },
  };
  const anyOf = (...clauses: WhereNode[]): WhereNode[] => [{ group: 'or', clauses }];

  it('matches and checks nested clauses like top-level ones', async () => {
    const base = memoryAdapter();
    const adapter = wrapWithSchema(base, schema);
    await adapter.create({ model, data: { id: 'one', title: 'Atomic', addedAt: new Date(0) } });
    expect(await adapter.count({ model, where: anyOf(icontains('nomatch'), icontains('ATOM')) })).toBe(1);
    expect(await adapter.count({ model, where: anyOf(icontains('', 'addedAt')) })).toBe(0);
    await expect(adapter.count({ model, where: anyOf(icontains('', 'books.addedAt')) }))
      .rejects.toThrow('declared in the schema');
    for (const target of [base, adapter]) {
      await expect(target.deleteMany({ model, where: anyOf(icontains('atomic'), icontains('a\0')) }))
        .rejects.toBeInstanceOf(SchemaValidationError);
    }
  });

  it('is refused by an adapter that supports groups but not icontains', async () => {
    const base = memoryAdapter();
    const { caseInsensitiveContains: _, ...operations } = base.capabilities.operations;
    const findMany = vi.fn(async () => []);
    const adapter = wrapWithSchema(
      { ...base, findMany, capabilities: { ...base.capabilities, operations } } as Adapter, schema,
    );
    await expect(adapter.findMany({ model, where: anyOf(icontains('atomic')) }))
      .rejects.toBeInstanceOf(OperationNotSupportedError);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('cannot search the namespace column', async () => {
    const adapter = wrapWithRowLevelNamespace(memoryAdapter(), { enabled: true });
    for (const field of ['__ns', 'books.__ns', '__NS']) {
      await expect(adapter.deleteMany({ model, where: anyOf(icontains('nomatch', field)), namespace: 'alpha' }))
        .rejects.toThrow('namespace column');
    }
  });
});
