import Database from 'better-sqlite3';
import { drizzle as drizzleLocal } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { integer, sqliteTable, SQLiteTable, withReplicas } from 'drizzle-orm/sqlite-core';
import {
  CamelCasePlugin, ColumnNode, CommonTableExpressionNameNode, CommonTableExpressionNode, Kysely,
  ParseJSONResultsPlugin, ReferenceNode, SelectModifierNode, SetOperationNode, SqliteDialect, TableNode, WithNode, sql,
  type KyselyPlugin,
} from 'kysely';
import { Miniflare } from 'miniflare';
import { expect, it, onTestFinished } from 'vitest';
import { AdapterErrorCode, wrapWithRowLevelNamespace, type Adapter, type InspectSqliteModelParams, type SqliteModelInspection } from '../index.js';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { memoryAdapter } from '../adapters/memory/index.js';
import {
  expectedKeys, fieldColumns, model, readStoredRows, seedStatements, table, virtualTableStatement,
} from './sqlite-inspection-fixture.mjs';

const drizzleSchema = {
  default_entry: sqliteTable(table, {
    id: integer('entry_id').primaryKey(),
    restrictParent: integer(),
    passiveParent: integer(),
    left: integer('left_ref'),
    right: integer('right_ref'),
    implicitParent: integer(),
  }),
  default_empty: sqliteTable('no_references', { id: integer('entry_id').primaryKey() }),
  default_search: sqliteTable('entry_search', {}),
  default_missing: sqliteTable('missing_table', { id: integer('entry_id').primaryKey() }),
  default_quotedTable: sqliteTable('x"."entry', { id: integer('entry_id').primaryKey() }),
  default_quotedColumn: sqliteTable(table, { id: integer('entry"id').primaryKey() }),
  default_nulColumn: sqliteTable(table, { id: integer('entry_id').primaryKey(), invalid: integer('bad\0name') }),
};
const namespacedSqlite = { dialect: 'sqlite', namespace: { enabled: true } } as const;
const driverSeedStatements = [...seedStatements, virtualTableStatement];

type Statement = { sql: string; params: readonly unknown[] };
type Query = (sql: string) => Promise<unknown[]>;

function expectInspectionRejects(
  adapter: Adapter,
  params: InspectSqliteModelParams,
  code: AdapterErrorCode,
  details = {},
) {
  return expect(adapter.inspectSqliteModel!(params)).rejects.toMatchObject({ code, ...details });
}

interface Driver {
  adapter: Adapter;
  query: Query;
  statements: Statement[];
  fields: Record<string, string>;
  idField: string;
  parentField: string;
}

function openLocalSqlite(seed = driverSeedStatements) {
  const database = new Database(':memory:');
  onTestFinished(() => { database.close(); });
  for (const sql of seed) database.exec(sql);
  const query: Query = async (sql) => database.prepare(sql).all();
  return { database, query };
}

const drizzleFields = { fields: fieldColumns, idField: 'id', parentField: 'restrictParent' };

function drizzleOptions(statements: Statement[]) {
  return {
    schema: drizzleSchema,
    casing: 'snake_case' as const,
    logger: { logQuery(sql: string, params: unknown[]) { statements.push({ sql, params }); } },
  };
}

async function openDrizzleD1(): Promise<Driver> {
  const mf = new Miniflare({
    cf: false,
    compatibilityDate: '2025-11-13',
    modules: true,
    script: 'export default {}',
    d1Databases: { DB: 'sqlite-inspection' },
  });
  onTestFinished(() => mf.dispose());
  const binding = await mf.getD1Database('DB');
  await binding.batch(driverSeedStatements.map((sql: string) => binding.prepare(sql)));
  const statements: Statement[] = [];
  const db = drizzleD1(binding as Parameters<typeof drizzleD1>[0], drizzleOptions(statements));
  const adapter = drizzleAdapter({ db, ...namespacedSqlite });
  const query: Query = async (sql) => (await binding.prepare(sql).all()).results;
  return { adapter, query, statements, ...drizzleFields };
}

async function openDrizzleLocal() {
  const { database, query } = openLocalSqlite();
  const statements: Statement[] = [];
  const db = drizzleLocal(database, drizzleOptions(statements));
  const adapter = drizzleAdapter({ db, ...namespacedSqlite });
  return { adapter, query, statements, ...drizzleFields, db };
}

async function openKysely(plugins: KyselyPlugin[] = []): Promise<Driver> {
  const { database, query } = openLocalSqlite();
  const statements: Statement[] = [];
  const db = new Kysely({
    dialect: new SqliteDialect({ database }),
    plugins: [new CamelCasePlugin(), new ParseJSONResultsPlugin(), {
      transformQuery({ node }) {
        if (node.kind === 'SelectQueryNode' && node.selections) {
          return { ...node, selections: [...node.selections].reverse() };
        }
        return node;
      },
      async transformResult({ result }) { return result; },
    }, ...plugins],
    log(event) {
      if (event.level === 'query') statements.push({ sql: event.query.sql, params: event.query.parameters });
    },
  });
  const adapter = kyselyAdapter({
    db,
    dialect: 'sqlite',
    schema: {
      entry: 'storedEntries',
      empty: 'main.noReferences',
      search: 'entrySearch',
      missing: 'missingTable',
      invalid: 'storedEntries\0other',
      attached: 'attached"?.noReferences',
    },
  });
  return {
    adapter, query, statements,
    fields: { entryId: 'entry_id', restrictParent: 'restrict_parent', passiveParent: 'passive_parent', '[]': '[]' },
    idField: 'entryId',
    parentField: 'restrictParent',
  };
}

const drivers = [
  ['Drizzle local SQLite', openDrizzleLocal],
  ['Drizzle D1 (Miniflare/workerd)', openDrizzleD1],
  ['Kysely SQLite', openKysely],
] as const;

it.each(drivers)('inspects the CRUD mapping on %s', async (_name, open) => {
  const { adapter, query, statements, fields, idField, parentField } = await open();
  const data = { [idField]: 2, [parentField]: 1 };
  await adapter.create({ model, data });
  const where = [{ field: idField, operator: 'eq' as const, value: 2 }];
  expect(await adapter.findOne({ model, where, select: Object.keys(data) })).toEqual(data);
  const before = await readStoredRows(query);
  expect(before[0][0]).toMatchObject({ entry_id: 1, restrict_parent: null });
  expect(before[0][1]).toMatchObject({ entry_id: 2, restrict_parent: 1 });
  expect(before[1]).toEqual([{ entry_id: 50, restrict_parent: null }]);

  const firstStatement = statements.length;
  const params: InspectSqliteModelParams = { model, fields: Object.keys(fields) };
  const result: SqliteModelInspection = await adapter.inspectSqliteModel!(params);
  expect(result).toEqual({
    table, schema: 'main', columns: fields, foreignKeys: expect.arrayContaining(expectedKeys),
  });
  expect(result.foreignKeys).toHaveLength(expectedKeys.length);
  expect(statements.slice(firstStatement)).toEqual([
    {
      sql: expect.stringContaining('pragma_table_list(r.name)'),
      params: [table],
    },
    {
      sql: expect.stringContaining('pragma_foreign_key_list(s.name, s.schema)'),
      params: [table, table, 'main'],
    },
  ]);
  for (const { sql } of statements.slice(firstStatement)) expect(sql).not.toContain(table);
  expect(await readStoredRows(query)).toEqual(before);

  for (const [emptyModel, emptyTable] of [['empty', 'no_references'], ['search', 'entry_search']]) {
    await expect(adapter.inspectSqliteModel!({ model: emptyModel, fields: [] })).resolves.toMatchObject({
      table: emptyTable, columns: {}, foreignKeys: [],
    });
  }
  await expectInspectionRejects(adapter, { model, fields: ['itemDoesNotExist'] }, AdapterErrorCode.SCHEMA_INVALID);
  await expectInspectionRejects(adapter, { model: 'unknown', fields: [] }, AdapterErrorCode.SCHEMA_INVALID);
  await expectInspectionRejects(adapter, { model: 'missing', fields: [] }, AdapterErrorCode.NOT_FOUND);
}, 30_000);

it('uses the registered Drizzle schema for a qualified SQLite table', async () => {
  const { database } = openLocalSqlite([...seedStatements, `
    ATTACH ':memory:' AS aux;
    CREATE TABLE aux.${table} (entry_id INTEGER PRIMARY KEY, parent INTEGER REFERENCES ${table}(entry_id) ON DELETE CASCADE);
    INSERT INTO aux.${table}(entry_id) VALUES (7);
  `]);
  const qualified = new SQLiteTable(table, 'aux', table);
  const id = integer('entry_id').build(qualified);
  Reflect.set(qualified, Symbol.for('drizzle:Columns'), { id });
  const db = drizzleLocal(database, { schema: { default_entry: Object.assign(qualified, { id }) } });
  const adapter = drizzleAdapter({ db, ...namespacedSqlite });
  expect(await adapter.findMany({ model, select: ['id'] })).toEqual([{ id: 7 }]);
  await expect(adapter.inspectSqliteModel!({ model, fields: ['id'] })).resolves.toMatchObject({
    schema: 'aux', columns: { id: 'entry_id' }, foreignKeys: [expect.objectContaining({ onDelete: 'CASCADE' })],
  });
});

it('leaves inspection unavailable on Drizzle read replicas with a different FK action', async () => {
  const { db: primary } = await openDrizzleLocal();
  const { database, query } = openLocalSqlite(driverSeedStatements.map((statement) =>
    statement.replace('ON DELETE RESTRICT', 'ON DELETE CASCADE')));
  const replica = drizzleLocal(database, drizzleOptions([]));
  await query(`UPDATE ${table} SET restrict_parent = 1 RETURNING entry_id`);
  const adapter = drizzleAdapter({ db: withReplicas(primary, [replica]), ...namespacedSqlite });

  expect(await query(`PRAGMA foreign_key_list(${table})`)).toContainEqual(expect.objectContaining({
    from: 'restrict_parent', on_delete: 'CASCADE',
  }));
  expect(await adapter.findMany({ model, select: ['restrictParent'] })).toEqual([{ restrictParent: 1 }]);
  expect(adapter.inspectSqliteModel).toBeUndefined();
});

const decoyRows = sql`SELECT entry_id, restrict_parent FROM ${sql.table(model)}`;
const compoundRows = [{ entryId: 1, restrictParent: null }, { entryId: 50, restrictParent: null }];

it.each<{
  scenario: string;
  transformQuery: KyselyPlugin['transformQuery'];
  expectedRows: Record<string, unknown>[];
}>([
  {
    scenario: 'rewrites the combined CRUD projection',
    transformQuery({ node }) {
      if (node.kind !== 'SelectQueryNode' || node.selections?.length !== 2) return node;
      return {
        ...node,
        selections: node.selections.map((selection) => {
          const ref = selection.selection;
          if (ref.kind !== 'ReferenceNode' || ref.column.kind !== 'ColumnNode' ||
            ref.column.column.name !== 'restrict_parent') return selection;
          return { ...selection, selection: ReferenceNode.create(ColumnNode.create('passive_parent')) };
        }),
      };
    },
    expectedRows: [{ entryId: 1, passiveParent: null }],
  },
  {
    scenario: 'shadows the table with a CTE',
    transformQuery({ node }) {
      if (node.kind !== 'SelectQueryNode') return node;
      const selection = sql`(SELECT 1 AS entry_id, entry_id AS restrict_parent FROM ${sql.table(model)})`;
      const cte = CommonTableExpressionNode.create(CommonTableExpressionNameNode.create(table), selection.toOperationNode());
      return { ...node, with: WithNode.create(cte) };
    },
    expectedRows: [{ entryId: 1, restrictParent: 50 }],
  },
  {
    scenario: 'unions rows from another table',
    transformQuery({ node }) {
      if (node.kind !== 'SelectQueryNode') return node;
      return { ...node, setOperations: [SetOperationNode.create('union', decoyRows.toOperationNode(), true)] };
    },
    expectedRows: compoundRows,
  },
  {
    scenario: 'adds a compound query through a raw modifier',
    transformQuery({ node }) {
      if (node.kind !== 'SelectQueryNode') return node;
      const modifier = SelectModifierNode.createWithExpression(sql`UNION ALL ${decoyRows}`.toOperationNode());
      return { ...node, endModifiers: [modifier] };
    },
    expectedRows: compoundRows,
  },
])('rejects inspection when a Kysely plugin $scenario', async ({ transformQuery, expectedRows }) => {
  const { adapter, statements } = await openKysely([{
    transformQuery,
    async transformResult({ result }) { return result; },
  }]);
  const fields = ['restrictParent', 'entryId'];
  const rows = await adapter.findMany({ model, where: [{ field: 'entryId', operator: 'eq', value: 1 }], select: fields });
  expect(rows).toHaveLength(expectedRows.length);
  expect(rows).toEqual(expect.arrayContaining(expectedRows));

  const statementCount = statements.length;
  await expectInspectionRejects(adapter, { model, fields }, AdapterErrorCode.SCHEMA_INVALID);
  expect(statements).toHaveLength(statementCount);
});

it.each(['InsertQueryNode', 'UpdateQueryNode', 'DeleteQueryNode'] as const)(
  'rejects inspection when a Kysely plugin redirects %s to the decoy',
  async (kind) => {
    const target = TableNode.create(model);
    const { adapter, query, statements } = await openKysely([{
      transformQuery({ node }) {
        if (node.kind !== kind) return node;
        if (node.kind === 'InsertQueryNode') return { ...node, into: target };
        return node.kind === 'UpdateQueryNode'
          ? { ...node, table: target }
          : { ...node, from: { ...node.from, froms: [target] } };
      },
      async transformResult({ result }) { return result; },
    }]);
    if (kind === 'InsertQueryNode') {
      await adapter.create({ model, data: { entryId: 51 } });
      expect(await query(`SELECT entry_id FROM ${model} ORDER BY entry_id`)).toEqual([{ entry_id: 50 }, { entry_id: 51 }]);
    } else if (kind === 'UpdateQueryNode') {
      expect(await adapter.updateMany({ model, data: { entryId: 51 } })).toBe(1);
      expect(await query(`SELECT entry_id FROM ${model}`)).toEqual([{ entry_id: 51 }]);
    } else {
      expect(await adapter.deleteMany({ model })).toBe(1);
      expect(await query(`SELECT entry_id FROM ${model}`)).toEqual([]);
    }
    expect(await query(`SELECT entry_id FROM ${table}`)).toEqual([{ entry_id: 1 }]);

    const statementCount = statements.length;
    await expectInspectionRejects(adapter, { model, fields: ['entryId'] }, AdapterErrorCode.SCHEMA_INVALID);
    expect(statements).toHaveLength(statementCount);
  },
);

it('accepts Kysely mutation targets with equivalent SQLite identifier casing', async () => {
  const { adapter } = await openKysely([{
    transformQuery({ node }) {
      if (node.kind !== 'DeleteQueryNode') return node;
      return { ...node, from: { ...node.from, froms: [TableNode.createWithSchema('MAIN', 'NO_REFERENCES')] } };
    },
    async transformResult({ result }) { return result; },
  }]);
  expect(await adapter.deleteMany({ model: 'empty' })).toBe(1);
  await expect(adapter.inspectSqliteModel!({ model: 'empty', fields: ['entryId'] })).resolves.toMatchObject({
    schema: 'main', table: 'no_references', columns: { entryId: 'entry_id' },
  });
});

it('keeps wrapped Kysely inspection on the transaction connection and scopes CRUD', async () => {
  const { adapter } = await openKysely();
  const wrapped = wrapWithRowLevelNamespace(adapter, { enabled: true, columnName: 'tenantId' });
  const params = { model, fields: ['entryId'] };
  await expect(wrapped.inspectSqliteModel!(params)).resolves.toEqual(await adapter.inspectSqliteModel!(params));

  const rollback = new Error('rollback inspection fixture');
  await expect(wrapped.transaction(async (trx) => {
    await trx.rawSql!.execute('ALTER TABLE stored_entries ADD COLUMN tenant_id TEXT');
    const result = await trx.inspectSqliteModel!({ model, fields: ['tenantId'] });
    expect(result.columns).toEqual({ tenantId: 'tenant_id' });

    await trx.create({ model, namespace: 'test-tenant-a', data: { entryId: 2 } });
    expect(await trx.count({ model, namespace: 'test-tenant-a' })).toBe(1);
    expect(await trx.count({ model, namespace: 'test-tenant-b' })).toBe(0);
    throw rollback;
  })).rejects.toBe(rollback);
  await expectInspectionRejects(wrapped, { model, fields: ['tenantId'] }, AdapterErrorCode.SCHEMA_INVALID);
  expect(await adapter.count({ model })).toBe(1);
});

const unrenderableIdentifier = 'Drizzle SQLite cannot render an empty identifier or one containing a NUL or double quote';
it.each([
  ['NUL in a Kysely table name', openKysely, { model: 'invalid', fields: [] }, 'Invalid mapped SQLite identifier'],
  ['a quote in a Drizzle table name', openDrizzleLocal, { model: 'quotedTable', fields: [] }, unrenderableIdentifier],
  ['a quote in a Drizzle column name', openDrizzleLocal, { model: 'quotedColumn', fields: ['id'] }, unrenderableIdentifier],
  ['a quote in an unrequested Drizzle column name', openDrizzleLocal, { model: 'quotedColumn', fields: [] },
    unrenderableIdentifier],
  ['a NUL in a Drizzle column name with no fields requested', openDrizzleLocal, { model: 'nulColumn', fields: [] },
    unrenderableIdentifier],
  ['a NUL in an unrequested Drizzle column name', openDrizzleLocal, { model: 'nulColumn', fields: ['id'] },
    unrenderableIdentifier],
] as const)('rejects %s before querying', async (_name, open, params, message) => {
  const { adapter, statements } = await open();
  await expectInspectionRejects(adapter, { ...params, fields: [...params.fields] }, AdapterErrorCode.SCHEMA_INVALID, {
    cause: expect.objectContaining({ message }),
  });
  expect(statements).toEqual([]);
});

it('confirms empty metadata in the resolved attached catalog', async () => {
  const { adapter } = await openKysely();
  await adapter.rawSql!.execute(`ATTACH ':memory:' AS "attached""?"`);
  await adapter.rawSql!.execute(`CREATE TABLE "attached""?".no_references (entry_id INTEGER)`);
  await expect(adapter.inspectSqliteModel!({ model: 'attached', fields: ['entryId'] })).resolves.toEqual({
    schema: 'attached"?',
    table: 'no_references',
    columns: { entryId: 'entry_id' },
    foreignKeys: [],
  });
});

it('reports unavailable metadata when the SQLite driver cannot read it', async () => {
  const { adapter, db } = await openDrizzleLocal();
  const cause = new Error('test SQLite connection unavailable');
  db.all = () => { throw cause; };
  await expectInspectionRejects(adapter, { model: 'empty', fields: [] }, AdapterErrorCode.QUERY_FAILED, { cause });
  await expectInspectionRejects(adapter, { model, fields: [''] }, AdapterErrorCode.INVALID_QUERY);
});

it('keeps CRUD on adapters without SQLite inspection', async () => {
  const adapter = memoryAdapter({});
  const wrapped = wrapWithRowLevelNamespace(adapter, { enabled: true });
  expect(wrapped).not.toHaveProperty('inspectSqliteModel');
  const namespace = 'test-tenant';
  await wrapped.transaction(async (trx) => {
    expect(trx).not.toHaveProperty('inspectSqliteModel');
    await trx.create({ model, namespace, data: { id: 'test-entry' } });
  });
  expect(await wrapped.count({ model, namespace })).toBe(1);
});
