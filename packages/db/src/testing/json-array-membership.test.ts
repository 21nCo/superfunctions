import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as postgresJsDrizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { jsonb, pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { sqliteTable, text as sqliteText } from 'drizzle-orm/sqlite-core';
import { Kysely, PostgresDialect, SqliteDialect } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OperationNotSupportedError, SchemaValidationError } from '../adapter/errors.js';
import { wrapDeleteManyReturning } from '../adapter/factory.js';
import { wrapWithRowLevelNamespace } from '../adapter/row-level-namespace.js';
import { wrapWithSchema } from '../adapter/schema-codecs.js';
import type { Adapter, TableSchemaMap, WhereClause } from '../adapter/types.js';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { memoryAdapter } from '../adapters/memory/index.js';
import { prismaAdapter } from '../adapters/prisma/index.js';
import { connectionString, createPool } from '../../test-support/postgres-fixture.js';
import {
  JSON_ARRAY_MEMBERSHIP_INJECTION_VALUE,
  JSON_ARRAY_MEMBERSHIP_INVALID_VALUES,
  JSON_ARRAY_MEMBERSHIP_QUERIES,
  JSON_ARRAY_MEMBERSHIP_ROWS,
  testAdapterContract,
  type JsonArrayMembershipTestConfig,
} from './contract-tests.js';

const model = 'json_array_members';
const membership = (value: unknown, connector?: 'AND' | 'OR', field = 'tags'): WhereClause =>
  ({ field, operator: 'json_array_contains_any', value, ...(connector ? { connector } : {}) });

interface Fixture {
  adapter: Adapter;
  options?: JsonArrayMembershipTestConfig;
  close: () => Promise<void>;
}

interface PostgresFixture extends Fixture {
  pool: ReturnType<typeof createPool>;
  table: string;
  queries: Array<{ sql: string; parameters: readonly unknown[] }>;
}

type Orm = 'Kysely' | 'Drizzle';

async function openPostgres(orm: Orm): Promise<PostgresFixture> {
  const pool = createPool();
  const table = `sf_json_members_${randomUUID().replaceAll('-', '')}`;
  const queries: PostgresFixture['queries'] = [];
  try {
    await pool.query(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, label TEXT, tags JSONB)`);
    let adapter: Adapter;
    let options: JsonArrayMembershipTestConfig | undefined;
    if (orm === 'Drizzle') {
      const { drizzle } = await import('drizzle-orm/node-postgres');
      const db = drizzle(pool, {
        schema: { [model]: pgTable(table, { id: pgText('id').primaryKey(), label: pgText('label'), tags: jsonb('tags') }) },
        logger: { logQuery: (sql, parameters) => { queries.push({ sql, parameters }); } },
      });
      adapter = drizzleAdapter({ db, dialect: 'postgres' });
    } else {
      const db = new Kysely<any>({
        dialect: new PostgresDialect({ pool }),
        log: (event) => {
          if (event.level === 'query') queries.push({ sql: event.query.sql, parameters: event.query.parameters });
        },
      });
      adapter = kyselyAdapter({ db, dialect: 'postgres', schema: { [model]: table } });
      // node-postgres writes a JavaScript array as a Postgres array literal, so send JSON text to the jsonb column.
      options = { encodeJson: (value) => JSON.stringify(value) };
    }
    return {
      adapter, options, pool, table, queries,
      async close() {
        try {
          await pool.query(`DROP TABLE IF EXISTS ${table}`);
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

function openMemory(): Fixture {
  const adapter = memoryAdapter();
  return { adapter, close: () => adapter.close() };
}

const contractAdapters: Array<{ name: string; open: () => Fixture | Promise<Fixture>; skip: boolean }> = [
  { name: 'memory', open: openMemory, skip: false },
  { name: 'Kysely Postgres', open: () => openPostgres('Kysely'), skip: !connectionString },
  { name: 'Drizzle Postgres', open: () => openPostgres('Drizzle'), skip: !connectionString },
];

const contractCases = testAdapterContract({
  adapter: memoryAdapter(),
  namespace: 'json-array-members',
  testSchema: {},
  jsonArrayMembership: {},
}).testJsonArrayMembership().map(({ name }) => name);

describe.each(contractAdapters)('$name json_array_contains_any contract', ({ open, skip }) => {
  let fixture: Fixture | undefined;
  beforeEach(async () => { if (!skip) fixture = await open(); });
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it.skipIf(skip)('reports the capability', () => {
    expect(fixture!.adapter.capabilities.operations.jsonArrayMembership).toBe(true);
  });

  it.skipIf(skip).each(contractCases)('%s', async (name) => {
    const tests = testAdapterContract({
      adapter: fixture!.adapter,
      namespace: 'json-array-members',
      testSchema: {},
      jsonArrayMembership: { model, ...fixture!.options },
    }).testJsonArrayMembership();
    const found = tests.find((test) => test.name === name);
    expect(found, name).toBeDefined();
    await found!.test();
  });
});

describe('json_array_contains_any contract wiring', () => {
  it('has a case for every query and invalid value', () => {
    expect(contractCases.length).toBe(JSON_ARRAY_MEMBERSHIP_QUERIES.length + 1 + JSON_ARRAY_MEMBERSHIP_INVALID_VALUES.length);
  });

  it('runs the cases from runAll only when asked to', async () => {
    const adapter = memoryAdapter();
    const without = testAdapterContract({ adapter, namespace: 'json-array-members', testSchema: {} });
    const withCases = testAdapterContract({
      adapter, namespace: 'json-array-members', testSchema: {}, jsonArrayMembership: {},
    });
    const [plain, full] = [await without.runAll(), await withCases.runAll()];
    expect(full.total - plain.total).toBe(contractCases.length);
    expect(full.errors.filter(({ name }) => name.startsWith('json_array_contains_any'))).toEqual([]);
  });

  it('returns no cases for an adapter without the capability', () => {
    const adapter = prismaAdapter({ prisma: { [model]: {} }, provider: 'postgresql', modelMap: { [model]: model } });
    expect(testAdapterContract({
      adapter, namespace: 'json-array-members', testSchema: {}, jsonArrayMembership: {},
    }).testJsonArrayMembership()).toEqual([]);
  });
});

describe('json_array_contains_any memory semantics', () => {
  it('does not parse a stored JSON string', async () => {
    const adapter = memoryAdapter();
    await adapter.create({ model, data: { id: 'json-text', label: 'text', tags: '["tag-a"]' } });
    expect(await adapter.findMany({ model, where: [membership(['tag-a'])] })).toEqual([]);
  });

  it('rejects an invalid value before reading', async () => {
    const adapter = memoryAdapter();
    await expect(adapter.findMany({ model, where: [membership([1])] })).rejects.toBeInstanceOf(SchemaValidationError);
    await expect(adapter.findMany({ model, where: [membership({ 0: 'tag-a', length: 1 })] }))
      .rejects.toBeInstanceOf(SchemaValidationError);
  });

  it('accepts a well-formed surrogate pair', async () => {
    const adapter = memoryAdapter();
    await adapter.create({ model, data: { id: 'emoji', label: 'emoji', tags: ['\u{1F680}'] } });
    expect(await adapter.findMany({ model, where: [membership(['\u{1F680}'])] })).toMatchObject([{ id: 'emoji' }]);
  });

  it('rejects the operator in upsert before writing', async () => {
    const adapter = memoryAdapter();
    const result = adapter.upsert({
      model,
      where: [{ field: 'id', operator: 'eq', value: 'x' }, membership(['tag-a'])],
      create: { id: 'x', label: 'created' },
      update: { label: 'updated' },
    });
    await expect(result).rejects.toBeInstanceOf(OperationNotSupportedError);
    await expect(result).rejects.toMatchObject({
      options: { context: { operation: 'upsert with json_array_contains_any', adapterName: 'memory' } },
    });
    expect(await adapter.count({ model })).toBe(0);
  });

  it('validates the value inside a transaction', async () => {
    const adapter = memoryAdapter();
    await expect(adapter.transaction((trx) => trx.findMany({ model, where: [membership(['tag-a', 2])] })))
      .rejects.toBeInstanceOf(SchemaValidationError);
  });
});

function sqliteFixture(orm: Orm): Fixture {
  const sqlite = new Database(':memory:');
  sqlite.exec(`CREATE TABLE ${model} (id TEXT PRIMARY KEY, label TEXT, tags TEXT)`);
  if (orm === 'Drizzle') {
    const table = sqliteTable(model, { id: sqliteText('id'), label: sqliteText('label'), tags: sqliteText('tags') });
    const db = drizzleSqlite(sqlite, { schema: { [model]: table } });
    return { adapter: drizzleAdapter({ db, dialect: 'sqlite' }), close: async () => { sqlite.close(); } };
  }
  const db = new Kysely<any>({ dialect: new SqliteDialect({ database: sqlite }) });
  return { adapter: kyselyAdapter({ db, dialect: 'sqlite', schema: { [model]: model } }), close: () => db.destroy() };
}

const jsonTextSchema: TableSchemaMap = {
  [model]: {
    modelName: model,
    fields: { id: { type: 'string' }, label: { type: 'string' }, tags: { type: 'json', jsonStorageType: 'json-text' } },
  },
};

describe('json_array_contains_any in deleteManyReturning', () => {
  it('is rejected before the delete runs', async () => {
    let executed = false;
    const context = { log: { debug() {} }, schema: {}, transformOutput: async (row: unknown) => row } as any;
    const deleteReturning = wrapDeleteManyReturning(context, async () => { executed = true; return []; });
    const result = deleteReturning({ model, where: [membership(['tag-a'])] });
    await expect(result).rejects.toBeInstanceOf(OperationNotSupportedError);
    await expect(result).rejects.toMatchObject({
      options: { context: { operation: 'json_array_contains_any', adapterName: 'deleteManyReturning' } },
    });
    expect(executed).toBe(false);
  });
});

describe('json_array_contains_any through wrapWithRowLevelNamespace', () => {
  it('rejects the operator on the managed namespace column instead of dropping it', async () => {
    const adapter = wrapWithRowLevelNamespace(memoryAdapter(), { enabled: true });
    await adapter.create({ model, data: { id: 'scoped', label: 'original', tags: ['tag-a'] }, namespace: 'alpha' });
    await expect(adapter.updateMany({
      model, where: [membership([], undefined, '__ns')], data: { label: 'changed' }, namespace: 'alpha',
    })).rejects.toThrow('namespace column');
    expect(await adapter.findOne({ model, where: [{ field: 'id', operator: 'eq', value: 'scoped' }], namespace: 'alpha' }))
      .toMatchObject({ label: 'original' });
    expect(await adapter.findMany({ model, where: [membership(['tag-a'])], namespace: 'alpha' }))
      .toMatchObject([{ id: 'scoped' }]);
  });
});

describe('json_array_contains_any through wrapWithSchema', () => {
  it('reports an unsupported adapter before checking the JSON text field', async () => {
    const fixture = sqliteFixture('Kysely');
    try {
      const adapter = wrapWithSchema(fixture.adapter, jsonTextSchema);
      await expect(adapter.findMany({ model, where: [membership(['tag-a'])] }))
        .rejects.toBeInstanceOf(OperationNotSupportedError);
      await expect(adapter.transaction((trx) => trx.count({ model, where: [membership(['tag-a'])] })))
        .rejects.toBeInstanceOf(OperationNotSupportedError);
    } finally {
      await fixture.close();
    }
  });

  it('rejects a JSON text field on a supporting adapter, and upsert on any adapter', async () => {
    const adapter = wrapWithSchema(memoryAdapter(), jsonTextSchema);
    await expect(adapter.findMany({ model, where: [membership(['tag-a'])] })).rejects.toThrow('for JSON text');
    await expect(adapter.upsert({
      model, where: [membership(['tag-a'])], create: { id: 'x', label: 'created' }, update: { label: 'updated' },
    })).rejects.toBeInstanceOf(OperationNotSupportedError);
  });

  it('rejects through a promise on every filtered operation', async () => {
    const fixture = sqliteFixture('Drizzle');
    try {
      const adapter = wrapWithSchema(fixture.adapter, jsonTextSchema);
      const where = [membership(['tag-a'])];
      const calls = [
        () => adapter.count({ model, where }),
        () => adapter.updateMany({ model, where, data: { label: 'changed' } }),
        () => adapter.delete({ model, where }),
        () => adapter.deleteMany({ model, where }),
      ];
      for (const call of calls) {
        let result: Promise<unknown> | undefined;
        expect(() => { result = call(); }).not.toThrow();
        await expect(result).rejects.toBeInstanceOf(OperationNotSupportedError);
      }
    } finally {
      await fixture.close();
    }
  });

  it('validates the value before the JSON text check, as the factory does', async () => {
    const adapter = wrapWithSchema(memoryAdapter(), jsonTextSchema);
    await expect(adapter.findMany({ model, where: [membership([1])] })).rejects.toBeInstanceOf(SchemaValidationError);
    const configured = memoryAdapter({ adapterSchema: jsonTextSchema });
    await expect(configured.findMany({ model, where: [membership([1])] })).rejects.toBeInstanceOf(SchemaValidationError);
  });

  it('passes the value through unchanged for a native JSON field', async () => {
    const adapter = wrapWithSchema(memoryAdapter(), {
      [model]: { modelName: model, fields: { id: { type: 'string' }, tags: { type: 'json' } } },
    });
    await adapter.create({ model, data: { id: 'native', tags: ['tag-a'] } });
    expect(await adapter.findMany({ model, where: [membership(['tag-a'])] })).toMatchObject([{ id: 'native' }]);
  });
});

const unusedMysqlDb = new Proxy({}, { get: () => { throw new Error('the MySQL test double must not be queried'); } });

const unsupportedAdapters: Array<{ name: string; adapterId: string; open: () => Fixture }> = [
  { name: 'Kysely SQLite', adapterId: 'kysely', open: () => sqliteFixture('Kysely') },
  { name: 'Drizzle SQLite', adapterId: 'drizzle', open: () => sqliteFixture('Drizzle') },
  {
    name: 'Kysely MySQL',
    adapterId: 'kysely',
    open: () => ({
      adapter: kyselyAdapter({ db: unusedMysqlDb, dialect: 'mysql', schema: { [model]: model } }),
      close: async () => {},
    }),
  },
  {
    name: 'Drizzle MySQL',
    adapterId: 'drizzle',
    open: () => ({ adapter: drizzleAdapter({ db: unusedMysqlDb, dialect: 'mysql' }), close: async () => {} }),
  },
  {
    name: 'Prisma',
    adapterId: 'prisma',
    open: () => ({
      adapter: prismaAdapter({ prisma: { [model]: unusedMysqlDb }, provider: 'postgresql', modelMap: { [model]: model } }),
      close: async () => {},
    }),
  },
];

describe.each(unsupportedAdapters)('$name without json_array_contains_any', ({ open, adapterId }) => {
  let fixture: Fixture;
  beforeEach(() => { fixture = open(); });
  afterEach(async () => { await fixture.close(); });

  it('reports the capability as false', () => {
    expect(fixture.adapter.capabilities.operations.jsonArrayMembership).toBe(false);
  });

  it('throws OperationNotSupportedError from every filtered operation', async () => {
    const where = [membership(['tag-a'])];
    const calls = [
      () => fixture.adapter.findMany({ model, where }),
      () => fixture.adapter.findOne({ model, where }),
      () => fixture.adapter.count({ model, where }),
      () => fixture.adapter.updateMany({ model, where, data: { label: 'changed' } }),
      () => fixture.adapter.deleteMany({ model, where }),
    ];
    for (const call of calls) {
      const result = call();
      await expect(result).rejects.toBeInstanceOf(OperationNotSupportedError);
      await expect(result).rejects.toMatchObject({
        options: { context: { operation: 'json_array_contains_any', adapterName: adapterId } },
      });
    }
  });
});

describe.skipIf(!connectionString)('json_array_contains_any on Postgres', () => {
  const fixtures = {} as Record<Orm, PostgresFixture>;
  let memory: Fixture;

  beforeAll(async () => {
    fixtures.Kysely = await openPostgres('Kysely');
    fixtures.Drizzle = await openPostgres('Drizzle');
    memory = openMemory();
    const encoded = (fixture: Fixture, tags: unknown) =>
      tags === null ? null : (fixture.options?.encodeJson ?? ((value: unknown) => value))(tags);
    for (const fixture of [memory, fixtures.Kysely, fixtures.Drizzle]) {
      for (const row of JSON_ARRAY_MEMBERSHIP_ROWS) {
        const data: Record<string, unknown> = { id: row.id, label: row.label };
        if ('tags' in row) data.tags = encoded(fixture, row.tags);
        await fixture.adapter.create({ model, data });
      }
    }
  });

  afterAll(async () => {
    await memory?.close();
    for (const fixture of Object.values(fixtures)) await fixture.close();
  });

  it('returns the same row IDs on memory, Kysely and Drizzle for every conformance query', async () => {
    for (const query of JSON_ARRAY_MEMBERSHIP_QUERIES) {
      const ids = async (fixture: Fixture) =>
        (await fixture.adapter.findMany({ model, where: query.where })).map((row) => String(row.id)).sort();
      const [fromMemory, fromKysely, fromDrizzle] = await Promise.all([
        ids(memory), ids(fixtures.Kysely), ids(fixtures.Drizzle),
      ]);
      expect(fromMemory, query.name).toEqual([...query.ids].sort());
      expect(fromKysely, query.name).toEqual(fromMemory);
      expect(fromDrizzle, query.name).toEqual(fromMemory);
    }
  });

  it.each(['Kysely', 'Drizzle'] as const)('%s binds the values as one text[] parameter', async (orm) => {
    const fixture = fixtures[orm];
    const values = ["x'); DROP TABLE users; --", 'tag-b'];
    fixture.queries.length = 0;
    await fixture.adapter.findMany({ model, where: [membership(values)] });
    const [query] = fixture.queries;
    expect(query.sql).toMatch(/jsonb_typeof\(.*\) = 'array' and .* \?\| \$1::text\[\]/i);
    expect(query.sql).not.toContain('DROP TABLE');
    expect(query.parameters).toContainEqual(`{"x'); DROP TABLE users; --","tag-b"}`);
  });

  it('matches on Drizzle with Postgres.js without fetched array types', async () => {
    const client = postgres(connectionString!, { max: 1, prepare: false, fetch_types: false, connect_timeout: 5 });
    try {
      const { table } = fixtures.Drizzle;
      const db = postgresJsDrizzle(client, {
        schema: { [model]: pgTable(table, { id: pgText('id').primaryKey(), label: pgText('label'), tags: jsonb('tags') }) },
      });
      const adapter = drizzleAdapter({ db, dialect: 'postgres' });
      for (const values of [['tag-c', 'tag-b'], [JSON_ARRAY_MEMBERSHIP_INJECTION_VALUE], []]) {
        const ids = (await adapter.findMany({ model, where: [membership(values)] })).map((row) => String(row.id)).sort();
        expect(ids).toEqual(
          (await memory.adapter.findMany({ model, where: [membership(values)] })).map((row) => String(row.id)).sort(),
        );
      }
    } finally {
      await client.end({ timeout: 1 });
    }
  });

  it.each(['Kysely', 'Drizzle'] as const)('%s rejects the operator in deleteManyReturning', async (orm) => {
    const { adapter } = fixtures[orm];
    for (const wrapped of [adapter, wrapWithSchema(adapter, { [model]: { modelName: model, fields: { tags: { type: 'json' } } } })]) {
      await expect(wrapped.transaction((trx) => trx.deleteManyReturning!({ model, where: [membership(['tag-c'])] })))
        .rejects.toBeInstanceOf(OperationNotSupportedError);
    }
    expect(await adapter.count({ model, where: [membership(['tag-c'])] })).toBe(1);
  });

  it.each(['Kysely', 'Drizzle'] as const)('%s emits SQL a GIN jsonb_ops index serves', async (orm) => {
    const { adapter, pool, table, queries } = fixtures[orm];
    const index = `${table}_tags_gin`;
    await pool.query(`CREATE INDEX ${index} ON ${table} USING gin (tags)`);
    await pool.query(`INSERT INTO ${table} (id, label, tags)
      SELECT 'bulk-' || g, 'bulk', jsonb_build_array('bulk-' || g, 'common') FROM generate_series(1, 5000) AS g`);
    await pool.query(`ANALYZE ${table}`);

    queries.length = 0;
    const rows = await adapter.findMany({ model, where: [membership(['bulk-42', 'tag-c'])] });
    expect(rows.map((row) => String(row.id)).sort()).toEqual(['bulk-42', 'jam-c']);
    const [query] = queries;

    const client = await pool.connect();
    try {
      await client.query('SET enable_seqscan = off');
      const result = await client.query(`EXPLAIN (FORMAT JSON) ${query.sql}`, [...query.parameters]);
      const plan = JSON.stringify(result.rows[0]['QUERY PLAN']);
      expect(plan).toContain('"Node Type":"Bitmap Index Scan"');
      expect(plan).toContain(`"Index Name":"${index}"`);
    } finally {
      await client.query('RESET enable_seqscan').catch(() => {});
      client.release();
    }
  });
});
