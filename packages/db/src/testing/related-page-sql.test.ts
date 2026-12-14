import { PGlite } from '@electric-sql/pglite';
import { drizzle as d1Drizzle } from 'drizzle-orm/d1';
import { drizzle as nodePostgresDrizzle } from 'drizzle-orm/node-postgres';
import { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite';
import { drizzle as postgresJsDrizzle } from 'drizzle-orm/postgres-js';
import * as pg from 'drizzle-orm/pg-core';
import { Pool, types as pgTypes } from 'pg';
import postgres from 'postgres';
import { afterEach, expect, test, vi } from 'vitest';
import { wrapWithRowLevelNamespace } from '../adapter/row-level-namespace.js';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { prismaAdapter } from '../adapters/prisma/index.js';
import { fixture, malformed, malformedPageError, request, schema, scope, verifyRelatedPages } from './related-page-fixture.mjs';

const cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const tables = { records: 'sf_records', permissions: 'sf_permissions' };
const postgresUrl = process.env.SUPERFUNCTIONS_DB_TEST_POSTGRES_URL;
const physical = logical => logical.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

function drizzleSchema(columnOverrides = {}) {
  return Object.fromEntries(Object.entries(schema).map(([model, definition]) => {
    const fields = Object.entries(definition.fields).map(([field, metadata]) => {
      const create = { boolean: pg.boolean, number: pg.integer, string: pg.text }[metadata.type];
      return [field, (columnOverrides[field] ?? create)(physical(field))];
    });
    return [model, pg.pgTable(tables[model], Object.fromEntries(fields))];
  }));
}

const valueSql = value => value == null ? 'NULL' : typeof value === 'boolean'
  ? (value ? 'TRUE' : 'FALSE')
  : typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : String(value);

async function createTables(db, adapterSchema = schema) {
  for (const [model, definition] of Object.entries(adapterSchema)) {
    const table = tables[model];
    const columns = Object.entries(definition.fields).map(([field, metadata]) => {
      const type = metadata.booleanStorageType === 'integer'
        ? 'INTEGER' : { boolean: 'BOOLEAN', number: 'INTEGER', string: 'TEXT COLLATE "C"' }[metadata.type];
      return `${physical(field)} ${type}${field === 'id' ? ' PRIMARY KEY' : metadata.required ? ' NOT NULL' : ''}`;
    });
    await db.run(`CREATE TABLE ${table} (${columns.join(', ')})`);
    cleanup.push(() => db.run(`DROP TABLE ${table}`));
    for (const [position, index] of definition.relatedPageIndexes.entries()) {
      const columns = index.fields.map(({ field, direction }) => `${physical(field)} ${direction}`);
      const indexName = position === 0 ? `${table}_page` : `${table}_page_${position + 1}`;
      await db.run(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${indexName} ON ${table} (${columns.join(', ')})`);
    }
  }
}

async function seed(db, data, previous) {
  for (const [model, definition] of Object.entries(schema)) {
    const fields = Object.keys(definition.fields);
    const names = fields.map(physical);
    const rows = data[model].slice(previous?.[model].length ?? 0);
    for (let start = 0; start < rows.length; start += 250) {
      const values = rows.slice(start, start + 250).map(row => `(${fields.map(field => valueSql(row[field])).join(', ')})`);
      await db.run(`INSERT INTO ${tables[model]} (${names.join(', ')}) VALUES ${values.join(', ')}`);
    }
    await db.run(`ANALYZE ${tables[model]}`);
  }
}

function openPglite() {
  const client = new PGlite();
  cleanup.push(() => client.close());
  return {
    run: sql => client.exec(sql),
    query: async (sql, params) => (await client.query(sql, params)).rows,
    drizzle: options => pgliteDrizzle(client, options),
  };
}

function openPostgres(driver) {
  const pool = new Pool({ connectionString: postgresUrl, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
  cleanup.push(() => pool.end());
  let drizzle = options => nodePostgresDrizzle(pool, options);
  if (driver === 'postgres-js') {
    const client = postgres(postgresUrl, {
      max: 1, prepare: false, connect_timeout: 5,
      transform: { column: { from: name => name.toUpperCase() } },
    });
    cleanup.push(() => client.end({ timeout: 1 }));
    drizzle = options => postgresJsDrizzle(client, options);
  }
  return {
    run: sql => pool.query(sql),
    query: async (sql, params) => (await pool.query(sql, params)).rows,
    drizzle,
  };
}

function pagingAdapter(engine, mappedSchema, captured = [], adapterSchema = schema) {
  const db = engine.drizzle({
    schema: mappedSchema, logger: { logQuery(sql, params) { captured.push({ sql, params }); } },
  });
  return wrapWithRowLevelNamespace(drizzleAdapter({ db, dialect: 'postgres', adapterSchema }), scope);
}

function postgresScans(node) {
  const own = node['Relation Name']?.startsWith('sf_') ? [node] : [];
  return [...own, ...(node.Plans ?? []).flatMap(postgresScans)];
}

async function checkPlan(engine, { sql, params }, budget, large) {
  const [result] = await engine.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
  const scans = postgresScans(result['QUERY PLAN'][0].Plan);
  const visits = scans.reduce((sum, node) => {
    const filtered = node['Rows Removed by Filter'] ?? 0;
    return sum + (node['Actual Rows'] + filtered) * node['Actual Loops'];
  }, 0);
  // PostgreSQL may choose sequential scans for the small fixture.
  // Cap those by the known small-table cardinality per bounded probe.
  expect(visits).toBeLessThanOrEqual(budget * (large ? 10 : 250) + 150);
  if (large) {
    expect(scans.some(node => node['Index Name'] === 'sf_records_page')).toBe(true);
    expect(scans.some(node => node['Index Name'] === 'sf_permissions_page')).toBe(true);
    expect(scans.some(node => node['Node Type'] === 'Seq Scan')).toBe(false);
  }
}

async function checkAdapter(adapter, engine, captured) {
  const small = fixture();
  const large = fixture(10_000);
  const limits = [1, 20, 100];
  await createTables(engine);
  await seed(engine, small);
  for (const data of [small, large]) {
    if (data === large) await seed(engine, large, small);
    for (const limit of limits) {
      for (const after of [undefined, [7, 'A']]) {
        captured.length = 0;
        await adapter.findRelatedPage({ ...request, limit, after });
        expect(captured).toHaveLength(1);
        expect(captured[0].params.length).toBeLessThanOrEqual(100);
        await checkPlan(engine, captured[0], limit * 10 + 1, data === large);
      }
    }
  }
  captured.length = 0;
  await verifyRelatedPages(adapter, large, () => {
    expect(captured, captured.map(({ sql }) => sql.slice(0, 80)).join('\n')).toHaveLength(1);
    expect(captured.pop().params.length).toBeLessThanOrEqual(100);
  }, limits);
  for (const invalid of malformed) {
    captured.length = 0;
    await expect(adapter.findRelatedPage({ ...request, ...invalid })).rejects.toThrow(malformedPageError);
    expect(captured).toHaveLength(0);
  }

  const anchor = await adapter.findRelatedPage({ ...request, limit: 1 });
  const { id } = anchor.rows[0];
  await engine.run(`DELETE FROM sf_records WHERE id = ${valueSql(id)}`);
  await engine.run("DELETE FROM sf_permissions WHERE target = 'last'");
  const resumed = await adapter.findRelatedPage({ ...request, limit: 100, after: anchor.next });
  expect(resumed.rows[0].id).toBe('B');
  expect(resumed.rows.map(row => row.id)).not.toContain('last');
}

test('Drizzle with PGlite executes indexed related pages', async () => {
  const engine = openPglite();
  const captured = [];
  await checkAdapter(pagingAdapter(engine, drizzleSchema(), captured), engine, captured);
}, 90000);

test.skipIf(!postgresUrl).each(['node-postgres', 'postgres-js'])(
  'Drizzle with %s executes indexed related pages on PostgreSQL', async driver => {
    const engine = openPostgres(driver);
    const captured = [];
    await checkAdapter(pagingAdapter(engine, drizzleSchema(), captured), engine, captured);
  }, 90000,
);

test.each(['records', 'permissions'])('Drizzle rejects an aliased %s table before reading', async model => {
  const engine = openPglite();
  const mappings = drizzleSchema();
  // A registered alias must never be interpreted as a physical table name.
  mappings[model] = pg.alias(mappings[model], 'test_alias');
  const captured = [];
  const adapter = pagingAdapter(engine, mappings, captured);
  await expect(adapter.findRelatedPage(request)).rejects.toMatchObject({
    code: 'ADAPTER_OPERATION_NOT_SUPPORTED',
    message: expect.stringContaining('requires a physical PostgreSQL table mapping'),
  });
  expect(captured).toEqual([]);
});

test.each(['records', 'permissions'])('Malformed storage text for the %s namespace fails before binding', async model => {
  const engine = openPglite();
  const malformedScope = pg.customType({
    dataType: () => 'text',
    toDriver: value => String.fromCharCode(0xd800) + value,
    fromDriver: value => value.slice(1),
  });
  const mappings = drizzleSchema();
  mappings[model] = drizzleSchema({ scopeId: malformedScope })[model];
  const captured = [];
  const adapter = pagingAdapter(engine, mappings, captured);
  await expect(adapter.findRelatedPage(request)).rejects.toMatchObject({ code: 'ADAPTER_OPERATION_NOT_SUPPORTED' });
  expect(captured).toEqual([]);
});

test('A lossy Drizzle order decoder cannot emit a repeating cursor', async () => {
  const engine = openPglite();
  await createTables(engine);
  await engine.run(`INSERT INTO sf_records VALUES
    ('A', 'test-scope', 1, 'A ', 'A', 'visible'),
    ('B', 'test-scope', 1, 'B', 'B', 'visible');`);
  const trimKey = pg.customType({ dataType: () => 'text', fromDriver: value => value.trim() });
  const adapter = pagingAdapter(engine, drizzleSchema({ sortKey: trimKey }));
  await expect(adapter.findRelatedPage({ ...request, related: undefined, limit: 1 }))
    .rejects.toMatchObject({ code: 'ADAPTER_OPERATION_NOT_SUPPORTED' });
});

test('PostgreSQL applies integer boolean codecs and accepts bounds beyond int4', async () => {
  const engine = openPglite();
  const integerBoolean = { type: 'boolean', booleanStorageType: 'integer' };
  const storageSchema = {
    records: { ...schema.records, fields: { ...schema.records.fields, audience: integerBoolean } },
    permissions: { ...schema.permissions, fields: { ...schema.permissions.fields, visible: integerBoolean } },
  };
  await createTables(engine, storageSchema);
  await engine.run(`
    INSERT INTO sf_records VALUES
      ('direct', 'test-scope', 7, 'direct', 'direct', 1),
      ('related', 'test-scope', 7, 'related', 'related', 0);
    INSERT INTO sf_permissions VALUES ('test-grant', 'test-scope', 'related', 'test-reader', 1, NULL);
  `);
  const adapter = pagingAdapter(engine, drizzleSchema({ audience: pg.integer, visible: pg.integer }), [], storageSchema);
  const beyondInt4 = 2147483648;
  const page = await adapter.findRelatedPage({
    ...request,
    after: [beyondInt4, 'before-records'],
    primary: [[{ field: 'audience', operator: 'eq', value: true },
      { field: 'revision', operator: 'lt', value: beyondInt4 }]],
  });
  expect(page.rows.map(({ id, audience }) => [id, audience])).toEqual([
    ['direct', true], ['related', false],
  ]);
});

test('PostgreSQL decodes payloads only for eligible rows returned by the page', async () => {
  const engine = openPglite();
  await createTables(engine);
  await engine.run(`
    INSERT INTO sf_records VALUES ('first', 'test-scope', 1, 'first', 'first', 'visible');
    INSERT INTO sf_records
      SELECT 'test-row-' || i, 'test-scope', 1, 'test-row-' || i, NULL, 'old-format'
      FROM generate_series(10, 20) AS i;
  `);
  const audience = pg.customType({
    dataType: () => 'text',
    fromDriver: value => {
      if (value === 'old-format') throw new Error('Unexpected payload decode');
      return value;
    },
  });
  const adapter = pagingAdapter(engine, drizzleSchema({ audience }));
  const params = { ...request, related: undefined, limit: 1 };
  const first = await adapter.findRelatedPage(params);
  expect(first.rows.map(row => row.id)).toEqual(['first']);
  expect(first.next).toEqual([1, 'first']);
  expect(await adapter.findRelatedPage({ ...params, after: first.next })).toEqual({
    rows: [], next: [1, 'test-row-19'],
  });
});

test.skipIf(!postgresUrl).each([
  { type: 'BIGINT', column: pg.bigint, parser: 'default' },
  { type: 'BIGSERIAL', column: pg.bigserial, parser: 'default' },
  { type: 'BIGINT', column: pg.bigint, parser: 'bigint', parseInt4: BigInt },
  { type: 'BIGINT', column: pg.bigint, parser: 'boolean', parseInt4: value => value === '1' },
])('Drizzle resumes a PostgreSQL $type key with the $parser int4 parser', async ({ type, column, parseInt4 }) => {
  const engine = openPostgres('node-postgres');
  await engine.run(`CREATE TABLE sf_bigint_page (id TEXT PRIMARY KEY, revision ${type} NOT NULL, UNIQUE (revision, id))`);
  cleanup.push(() => engine.run('DROP TABLE sf_bigint_page'));
  await engine.run("INSERT INTO sf_bigint_page VALUES ('excluded', 0), ('second', 7), ('first', 5)");
  const orderBy = [{ field: 'revision', direction: 'asc' }, { field: 'id', direction: 'asc' }];
  const db = engine.drizzle({ schema: { records: pg.pgTable('sf_bigint_page', {
    id: pg.text('id'), revision: column('revision', { mode: 'number' }),
  }) } });
  const adapter = drizzleAdapter({
    db, dialect: 'postgres',
    adapterSchema: { records: {
      modelName: 'records',
      fields: { id: { type: 'string', required: true }, revision: { type: 'number', required: true } },
      relatedPageIndexes: [{ fields: orderBy, unique: true }],
    } },
  });
  const query = {
    model: 'records', orderBy, limit: 1,
    primary: [[{ field: 'revision', operator: 'gt', value: 0 }]],
  };
  const int4 = pgTypes.builtins.INT4;
  const originalParser = pgTypes.getTypeParser(int4, 'text');
  if (parseInt4) pgTypes.setTypeParser(int4, 'text', parseInt4);
  try {
    const page = await adapter.findRelatedPage(query);
    expect(page).toEqual({ rows: [{ id: 'first', revision: 5 }], next: [5, 'first'] });
    expect(await adapter.findRelatedPage({ ...query, after: page.next }))
      .toEqual({ rows: [{ id: 'second', revision: 7 }] });
  } finally {
    if (parseInt4) pgTypes.setTypeParser(int4, 'text', originalParser);
  }
});

const unsupportedDialects = [
  ['Drizzle SQLite', sql => drizzleAdapter({ db: { all: sql }, dialect: 'sqlite', adapterSchema: schema })],
  ['Drizzle D1', sql => drizzleAdapter({ db: d1Drizzle({ prepare: sql }), dialect: 'sqlite', adapterSchema: schema })],
  ['Drizzle MySQL', sql => drizzleAdapter({ db: { execute: sql }, dialect: 'mysql', adapterSchema: schema })],
  ['Drizzle CockroachDB', sql => drizzleAdapter({
    db: { execute: sql }, dialect: 'postgres', relatedPageDialect: 'cockroachdb', adapterSchema: schema,
  })],
  ...['postgres', 'sqlite', 'mysql'].map(dialect => [`Kysely ${dialect}`, sql => kyselyAdapter({
    db: { executeQuery: sql }, dialect, schema: tables, adapterSchema: schema,
  })]),
  ...['postgresql', 'sqlite', 'mysql', 'cockroachdb'].map(provider => [`Prisma ${provider}`, sql => prismaAdapter({
    prisma: { $queryRawUnsafe: sql }, provider, modelMap: tables, adapterSchema: schema,
  })]),
];

test.each(unsupportedDialects)('%s refuses paging without issuing a query', async (_name, adapterFor) => {
  const sql = vi.fn();
  const adapter = adapterFor(sql);
  const wrapped = wrapWithRowLevelNamespace(adapter, scope);
  const error = { code: 'ADAPTER_OPERATION_NOT_SUPPORTED', message: expect.stringContaining('findRelatedPage') };
  await expect(adapter.findRelatedPage(request)).rejects.toMatchObject(error);
  await expect(wrapped.findRelatedPage(request)).rejects.toMatchObject(error);
  expect(sql).not.toHaveBeenCalled();
});
