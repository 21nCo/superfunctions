import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { createRequire } from 'node:module';
import { sql } from 'drizzle-orm';
import { PgDialect, alias, customType, integer, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import {
  AliasNode, AndNode, CamelCasePlugin, ColumnNode, DeduplicateJoinsPlugin, FromNode, Kysely, OperationNodeTransformer, OperatorNode, ParensNode, ParseJSONResultsPlugin,
  BinaryOperationNode, CastNode, DataTypeNode, IdentifierNode, OrNode, PostgresDialect, ReferenceNode,
  ReturningNode, SelectionNode, TableNode, DeleteQueryNode, ValueNode, WithSchemaPlugin, type KyselyPlugin,
} from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NamespaceRequiredError, wrapWithRowLevelNamespace } from '../adapter/row-level-namespace.js';
import { wrapWithSchema } from '../adapter/schema-codecs.js';
import type { Adapter, DeleteManyParams, TableSchemaMap, TransactionAdapter } from '../adapter/types.js';
import { pgliteAsPool } from '../testing/pglite-pool.mjs';
import { drizzleAdapter } from './drizzle/index.js';
import { kyselyAdapter } from './kysely/index.js';

const schema: TableSchemaMap = {
  item: {
    modelName: 'item',
    fields: {
      itemId: { type: 'string' },
      isActive: { type: 'boolean', booleanStorageType: 'integer' },
      contentJson: { type: 'json', jsonStorageType: 'json-text' },
      updatedAt: { type: 'datetime', dateStorageType: 'iso-text', dateValueType: 'date' },
    },
  },
};
const item = pgTable('stored_item', {
  itemId: text('item_id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  isActive: integer('is_active').notNull(),
  contentJson: text('content_json').notNull(),
  updatedAt: text('updated_at').notNull(),
});
const timestamp = '2026-12-04T12:30:00.000Z';
const whereActive: DeleteManyParams['where'] = [{ field: 'isActive', operator: 'eq', value: true }];
const isolation = { isolationLevel: 'read_committed' } as const;

const drivers = [
  {
    name: 'Kysely',
    open(pg: PGlite, statements: string[], plugins: KyselyPlugin[] = [new CamelCasePlugin()], table: string | string[] = 'storedItem') {
      const db = new Kysely({
        dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }),
        plugins,
        log(event) {
          if (event.level === 'query') statements.push(event.query.sql);
        },
      });
      const config = { db, dialect: 'postgres', schema: { item: table as string } } as const;
      return {
        adapter: kyselyAdapter({ ...config, adapterSchema: schema }),
        unconfigured: kyselyAdapter(config),
        close: () => db.destroy(),
      };
    },
  },
  {
    name: 'Drizzle',
    open(pg: PGlite, statements: string[]) {
      const db = drizzle(pg, { schema: { item }, logger: { logQuery: (sql) => statements.push(sql) } });
      const config = { db, dialect: 'postgres' } as const;
      return {
        adapter: drizzleAdapter({ ...config, adapterSchema: schema }),
        unconfigured: drizzleAdapter(config),
        close: () => pg.close(),
      };
    },
  },
];

function deleteRows(trx: TransactionAdapter, params: DeleteManyParams) {
  expect(typeof trx.deleteManyReturning).toBe('function');
  return trx.deleteManyReturning!(params);
}

function logicalRow(itemId: string, tenantId: string) {
  return { itemId, tenantId, isActive: true, contentJson: { id: itemId }, updatedAt: new Date(timestamp) };
}

function byId<T extends { itemId: string }>(rows: T[]) {
  return [...rows].sort((left, right) => left.itemId.localeCompare(right.itemId));
}

function expectSingleDeleteReturningSince(statements: string[], start: number) {
  expect(statements.slice(start)).toEqual([expect.stringMatching(/^delete .*"stored_item".* returning /is)]);
}

type Row = Record<string, unknown>;

function project(map: (row: Row) => Row): KyselyPlugin {
  return {
    transformQuery: ParseJSONResultsPlugin.prototype.transformQuery,
    transformResult: async ({ result }) => ({ ...result, rows: result.rows.map(map) }),
  };
}

// Extra members model former namespace hooks, which no longer influence the guard.
const mapped: KyselyPlugin & Record<string, unknown> = {
  ...project((row) => row),
  transformQuery({ node }) {
    if (node.kind !== 'DeleteQueryNode' || !node.where) return node;
    const predicate = node.where.where;
    const where = ParensNode.is(predicate) ? predicate.node : predicate;
    if (!AndNode.is(where) || !BinaryOperationNode.is(where.right) || !ValueNode.is(where.right.rightOperand)) return node;
    const scope = where.right;
    const equality = { ...scope, operator: OperatorNode.create('is not distinct from'),
      leftOperand: ParensNode.create(ValueNode.create(scope.rightOperand.value)),
      rightOperand: ReferenceNode.create(ColumnNode.create('account_key')) };
    const publicSibling = { ...equality, rightOperand: ReferenceNode.create(ColumnNode.create('tenant_id')) };
    return { ...node, where: { ...node.where, where: AndNode.create(publicSibling, AndNode.create(where.left, equality)) } };
  },
  resolveDeleteReturningNamespaceColumn: (_name, query) => query.where ? 'account_key' : undefined,
  mapDeleteReturningNamespaceColumn: () => 'scope',
};
const { CamelCasePlugin: CommonJSCamelCase } = createRequire(import.meta.url)('kysely') as typeof import('kysely');
class CustomNaming extends CommonJSCamelCase {
  constructor(private delegate: boolean, private physical?: string) { super(); }
  override transformQuery(args: Parameters<KyselyPlugin['transformQuery']>[0]) {
    return this.delegate ? super.transformQuery(args) : args.node;
  }
  resolveDeleteReturningNamespaceColumn() { return this.physical; }
}
class DeclaredResultKey extends CamelCasePlugin {
  mapDeleteReturningNamespaceColumn(name: string) { return name === '_ns' ? 'secondScope' : 'privateScope'; }
}
const camel = new CamelCasePlugin();
const customQuery = /cannot verify a custom query plugin/;
function rewriteDelete(rewrite: (node: DeleteQueryNode) => DeleteQueryNode): KyselyPlugin {
  return { ...project((row) => row), transformQuery({ node }) {
    return DeleteQueryNode.is(node) ? rewrite(node) : node;
  } };
}
function rewriteScope(rewrite: (scope: BinaryOperationNode) => BinaryOperationNode): KyselyPlugin {
  return rewriteDelete((node) => {
    if (!node.where || !BinaryOperationNode.is(node.where.where)) return node;
    return { ...node, where: { ...node.where, where: rewrite(node.where.where) } };
  });
}
const namespaceCases: {
  name: string;
  column?: string;
  physical?: string;
  unscoped?: boolean;
  scopeWrapped?: boolean;
  noWhere?: boolean;
  table?: string | string[];
  where?: DeleteManyParams['where'];
  otherPhysical?: string;
  alsoPrivate?: boolean;
  reject?: RegExp;
  insensitiveColumn?: boolean;
  namespace?: string;
  plugins: KyselyPlugin[];
  fields?: (id: string) => Row;
}[] = [
  {
    name: 'valid exact-text predicate through CamelCase',
    column: 'scopeId', physical: 'scope_id', plugins: [camel],
    where: [{ field: 'itemId', operator: 'eq_exact', value: 'a' }],
  },
  {
    name: 'refuses ungrouped disjunctions before issuing DELETE',
    where: [
      { field: 'itemId', operator: 'eq', value: 'missing' },
      { field: 'itemId', operator: 'eq', value: 'also-missing', connector: 'OR' },
    ],
    reject: customQuery,
    plugins: [camel, { ...project((row) => row), transformQuery({ node }) {
      if (node.kind !== 'DeleteQueryNode' || !node.where) return node;
      const outer = node.where.where;
      if (!ParensNode.is(outer) || !AndNode.is(outer.node)) return node;
      const { left, right } = outer.node;
      if (!ParensNode.is(left) || !OrNode.is(left.node)) return node;
      return { ...node, where: { ...node.where, where: AndNode.create(left.node, right) } };
    } }],
  },
  ...['private_alias', 'a'.repeat(64)].map((alias) => ({
    name: `refuses a ${alias.length > 63 ? 'long' : 'plain'} projection alias rewrite`,
    reject: customQuery,
    plugins: [camel, rewriteDelete((node) => {
      const selection = AliasNode.create(ColumnNode.create('__ns'), IdentifierNode.create(alias));
      return { ...node, returning: ReturningNode.create([SelectionNode.create(selection)]) };
    })],
  })),
  {
    name: 'refuses USING with an extra relation before any DELETE',
    reject: customQuery,
    plugins: [camel, rewriteDelete((node) => DeleteQueryNode.cloneWithUsing(node, [TableNode.create('extra_relation')]))],
  },
  {
    name: 'refuses multiple DELETE targets before any DELETE',
    reject: /plain table without aliases/,
    table: ['stored_item', 'extra_relation'],
    plugins: [],
  },
  {
    name: 'refuses a table alias before any DELETE',
    reject: /plain table without aliases/,
    table: 'stored_item as s',
    plugins: [],
  },
  {
    name: 'refuses a long namespace column before any DELETE',
    column: 'a'.repeat(64),
    reject: /cannot verify the predicate/,
    plugins: [],
  },
  ...[false, true].map((unscoped) => ({
    name: `refuses removed RETURNING with ${unscoped ? 'no' : 'a'} namespace`,
    scopeWrapped: !unscoped,
    unscoped,
    reject: customQuery,
    plugins: [camel, rewriteDelete((node) => ({ ...node, returning: undefined }))],
  })),
  {
    name: 'preserves schema qualification and hides the namespace before result plugins',
    plugins: [camel, new WithSchemaPlugin('public'), project((row) => ({ ...row, privateVisible: row.__ns !== undefined }))],
    fields: () => ({ privateVisible: false }),
  },
  { name: 'default CamelCase column', plugins: [new CommonJSCamelCase()] },
  { name: 'visible mapped key beside the namespace', otherPhysical: '_ns', plugins: [camel],
    fields: () => ({ _Ns: 'visible' }) },
  { name: 'two private fields are absent before result mapping', otherPhysical: '_ns', alsoPrivate: true,
    unscoped: true, plugins: [new DeclaredResultKey(), project((row) => ({ ...row, keys: [row.privateScope, row.secondScope] }))],
    fields: () => ({ keys: [undefined, undefined] }) },
  {
    name: 'refuses declared namespace predicate rewrites', physical: 'account_key', namespace: 'tenant-a',
    plugins: [mapped, camel, project((row) => ({ ...row, region: row.scope }))],
    reject: customQuery,
  },
  { name: 'undeclared rebuilt predicate with an equal-valued public sibling', physical: 'account_key',
    column: 'tenantId', namespace: 'tenant-a', plugins: [{ ...mapped, resolveDeleteReturningNamespaceColumn: undefined }, camel],
    reject: customQuery },
  ...['scopeId', 'scope_id'].flatMap((physical) => [false, true].map((declared) => ({
    name: `${declared ? 'declared' : 'ambiguous'} optional scope (${physical})`,
    column: 'scopeId', physical, otherPhysical: physical === 'scopeId' ? 'scope_id' : 'scopeId',
    unscoped: true, noWhere: true, plugins: [new CustomNaming(physical === 'scope_id', declared ? physical : undefined)],
    reject: customQuery,
  }))),
  { name: 'JSON and naming plugins receive only public fields', namespace: '{"region_code":"east"}',
    plugins: [new ParseJSONResultsPlugin({ objectStrategy: 'create' }), new DeclaredResultKey(), project((row) => ({
      ...row, region: row.privateScope?.regionCode, enumerated: Object.keys(row).includes('privateScope'),
      contentJson: JSON.stringify(row.contentJson),
    }))], fields: () => ({ region: undefined, enumerated: false }) },
  ...[false, true].map((reverse) => ({
    name: `refuses a text cast with ${reverse ? 'reversed' : 'direct'} operands`, noWhere: true, insensitiveColumn: true,
    reject: customQuery,
    plugins: [camel, rewriteScope(({ leftOperand, operator, rightOperand }) => {
      const cast = CastNode.create(rightOperand, DataTypeNode.create('text'));
      return reverse ? BinaryOperationNode.create(cast, operator, leftOperand) : BinaryOperationNode.create(leftOperand, operator, cast);
    })],
  })),
  { name: 'undeclared redirect to a public column', noWhere: true, column: 'scope', namespace: 'tenant-b',
    plugins: [camel, rewriteScope((scope) => ({ ...scope, leftOperand: ReferenceNode.create(ColumnNode.create('tenant_id')) }))],
    reject: customQuery },
];

it.each(namespaceCases)('returns Kysely namespace rows for $name', async ({
  column = '__ns', physical = column, table = 'stored_item', unscoped, scopeWrapped = true, noWhere, otherPhysical, alsoPrivate, reject, insensitiveColumn,
  namespace = 'east', where = whereActive, plugins, fields = () => ({}),
}) => {
  const pg = new PGlite(insensitiveColumn ? { extensions: { citext } } : {});
  const statements: string[] = [];
  const { unconfigured, close } = drivers[0].open(pg, statements, plugins, table);
  try {
    await pg.exec(`${insensitiveColumn ? 'CREATE EXTENSION citext;' : ''} CREATE TABLE stored_item (
      item_id text, tenant_id text, is_active integer, content_json text, updated_at text,
      ${otherPhysical ? `"${otherPhysical}" text DEFAULT 'visible',` : ''} "${physical}" ${insensitiveColumn ? 'citext' : 'text'}
    );
    INSERT INTO stored_item (item_id, tenant_id, is_active, content_json, updated_at, "${physical}") VALUES
      ('a', 'tenant-a', 1, '{"id":"a"}', '${timestamp}', '${namespace}'),
      ('b', 'tenant-b', 1, '{"id":"b"}', '${timestamp}', '${insensitiveColumn ? 'EAST' : 'west'}');`);
    const source = alsoPrivate ? wrapWithRowLevelNamespace(unconfigured, { enabled: true, columnName: '_ns', mandatory: false }) : unconfigured;
    const adapter = wrapWithSchema(scopeWrapped ? wrapWithRowLevelNamespace(source, {
      enabled: true, columnName: column, mandatory: !unscoped,
    }) : source, schema);
    const rollback = new Error('test rollback');
    const ids = unscoped ? ['a', 'b'] : ['a'];
    async function remove(trx: TransactionAdapter) {
      statements.length = 0;
      const rows = await deleteRows(trx, {
        model: 'item', namespace: unscoped ? undefined : namespace, where: noWhere ? [] : where,
      });
      expectSingleDeleteReturningSince(statements, 0);
      expect(byId(rows)).toEqual(ids.map((id) => ({ ...logicalRow(id, `tenant-${id}`), ...fields(id) })));
    }
    const survivors = async () => (await pg.query('SELECT item_id FROM stored_item ORDER BY item_id')).rows;
    if (reject) {
      await adapter.transaction(async (trx) => {
        await expect(remove(trx)).rejects.toThrow(reject);
        expect(statements.some((statement) => /^delete\b/i.test(statement))).toBe(false);
      }, isolation);
      expect(await survivors()).toEqual([{ item_id: 'a' }, { item_id: 'b' }]);
      return;
    }
    await expect(adapter.transaction(async (trx) => {
      await remove(trx);
      throw rollback;
    }, isolation)).rejects.toThrow(rollback);
    expect(await survivors()).toEqual([{ item_id: 'a' }, { item_id: 'b' }]);
    await adapter.transaction(remove, isolation);
    expect(await survivors()).toEqual(unscoped ? [] : [{ item_id: 'b' }]);
  } finally {
    await close();
  }
}, 30_000);

describe.each(drivers)('$name PostgreSQL transaction delete results', ({ open }) => {
  let pg: PGlite;
  let root: Adapter;
  let unconfigured: Adapter;
  let close: () => Promise<void>;
  const statements: string[] = [];

  async function seed() {
    await pg.exec(`TRUNCATE stored_item;
      INSERT INTO stored_item
      SELECT id, tenant, active, json_build_object('id', id)::text, '${timestamp}'
      FROM (VALUES ('a', 'alpha', 1), ('b', 'alpha', 1), ('c', 'beta', 1), ('d', 'alpha', 0)) AS data(id, tenant, active);`);
  }

  async function storedRows(table: 'stored_item' | 'item' = 'stored_item') {
    return (await pg.query(`SELECT * FROM ${table} ORDER BY item_id`)).rows;
  }

  beforeAll(async () => {
    pg = new PGlite();
    close = () => pg.close();
    ({ adapter: root, unconfigured, close } = open(pg, statements));
    await pg.exec(`CREATE TABLE stored_item (
      item_id text PRIMARY KEY, tenant_id text, is_active integer, content_json text, updated_at text
    );
    CREATE TABLE item (LIKE stored_item);
    INSERT INTO item VALUES ('a', 'alpha', 1, '{}', '${timestamp}');`);
  }, 30_000);

  afterAll(async () => close?.());
  beforeEach(async () => seed());

  it('scopes the grouped predicate, decodes mapped rows once, and preserves rollback', async () => {
    const adapter = wrapWithRowLevelNamespace(wrapWithSchema(root, schema), { enabled: true, columnName: 'tenantId' });
    expect('deleteManyReturning' in root).toBe(false);
    expect('deleteManyReturning' in adapter).toBe(false);
    const initialRows = await storedRows();
    const decoy = await storedRows('item');
    const rollback = new Error('test rollback');
    const where: DeleteManyParams['where'] = [
      ...whereActive,
      { field: 'itemId', operator: 'eq', value: 'nonexistent', connector: 'OR' },
      { field: 'tenantId', operator: 'eq', value: 'beta', connector: 'OR' },
    ];

    await expect(adapter.transaction(async (trx) => {
      const before = statements.length;
      await expect(deleteRows(trx, { model: 'item', where })).rejects.toBeInstanceOf(NamespaceRequiredError);
      const malformed = [{ field: 'isActive', operator: 'in', value: true }] as const;
      await expect(deleteRows(trx, { model: 'item', namespace: 'alpha', where: [...malformed] })).rejects.toThrow(/must be an array/);
      expect(statements.slice(before)).toEqual([]);

      const deleted = await deleteRows(trx, { model: 'item', namespace: 'alpha', where });
      expect(byId(deleted)).toEqual(['a', 'b'].map((id) => {
        const { tenantId: _tenantId, ...row } = logicalRow(id, 'alpha');
        return row;
      }));
      expectSingleDeleteReturningSince(statements, before);
      expect(await deleteRows(trx, { model: 'item', namespace: 'alpha', where })).toEqual([]);
      throw rollback;
    }, isolation)).rejects.toBe(rollback);
    expect(await storedRows()).toEqual(initialRows);

    // An empty predicate deletes every row in the selected namespace, including inactive rows.
    const committed = await adapter.transaction((trx) => deleteRows(trx, { model: 'item', namespace: 'alpha', where: [] }), isolation);
    expect(byId(committed).map(({ itemId }) => itemId)).toEqual(['a', 'b', 'd']);
    expect(await storedRows()).toEqual(initialRows.filter((row) => row.tenant_id === 'beta'));
    expect(await storedRows('item')).toEqual(decoy);
  });

  it('rejects malformed exact text before issuing DELETE', async () => {
    const initialRows = await storedRows();
    await root.transaction(async (trx) => {
      const before = statements.length;
      await expect(deleteRows(trx, {
        model: 'item', where: [{ field: 'itemId', operator: 'eq_exact', value: String.fromCharCode(0xd800) }],
      })).rejects.toThrow('eq_exact requires a well-formed string');
      expect(statements.slice(before)).toEqual([]);
    }, isolation);
    expect(await storedRows()).toEqual(initialRows);
  });

  it('validates exact text before an outer schema serializes a sibling predicate', async () => {
    const initialRows = await storedRows();
    let serialized = false;
    await unconfigured.transaction(async (trx) => {
      const wrapped = wrapWithSchema(trx, schema);
      const before = statements.length;
      await expect(deleteRows(wrapped, { model: 'item', where: [
        { field: 'contentJson', operator: 'eq', value: { toJSON() { serialized = true; throw new Error('serializing'); } } },
        { field: 'itemId', operator: 'eq_exact', value: String.fromCharCode(0xd800) },
      ] })).rejects.toThrow('eq_exact requires a well-formed string');
      expect(serialized).toBe(false);
      expect(statements.slice(before)).toEqual([]);
    }, isolation);
    expect(await storedRows()).toEqual(initialRows);
  });

  it('returns only the exact-text match inside the namespace', async () => {
    const adapter = wrapWithRowLevelNamespace(root, { enabled: true, columnName: 'tenantId' });
    const rows = await adapter.transaction((trx) => deleteRows(trx, {
      model: 'item', namespace: 'alpha', where: [{ field: 'itemId', operator: 'eq_exact', value: 'a' }],
    }), isolation);
    const { tenantId: _tenantId, ...expected } = logicalRow('a', 'alpha');
    expect(rows).toEqual([expected]);
    expect((await storedRows()).map(({ item_id }) => item_id)).toEqual(['b', 'c', 'd']);
  });

  it('uses a schema applied directly to the driver transaction', async () => {
    const deleted = await unconfigured.transaction(async (trx) => {
      const wrapped = wrapWithSchema(trx, schema);
      const before = statements.length;
      const rows = await deleteRows(wrapped, { model: 'item', where: whereActive });
      expectSingleDeleteReturningSince(statements, before);
      return rows;
    }, isolation);

    expect(byId(deleted)).toEqual([logicalRow('a', 'alpha'), logicalRow('b', 'alpha'), logicalRow('c', 'beta')]);
    expect((await storedRows()).map((row) => row.item_id)).toEqual(['d']);
  });

  it('matches one native DELETE RETURNING when a delete trigger can change a competing match', async () => {
    await pg.exec(`CREATE FUNCTION update_competing_match() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.item_id = 'a' THEN
          UPDATE stored_item SET is_active = 0 WHERE item_id = 'b';
        END IF;
        RETURN NULL;
      END;
    $$;
    CREATE TRIGGER after_delete AFTER DELETE ON stored_item
      FOR EACH ROW EXECUTE FUNCTION update_competing_match();`);

    await pg.transaction(async (trx) => {
      await trx.exec("DELETE FROM stored_item WHERE item_id = 'a'");
      expect((await trx.query("SELECT is_active FROM stored_item WHERE item_id = 'b'")).rows).toEqual([{ is_active: 0 }]);
    });
    await seed();

    const native = await pg.transaction(async (trx) => {
      await trx.exec('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      return trx.query<{ item_id: string; tenant_id: string }>('DELETE FROM stored_item WHERE is_active = 1 RETURNING *');
    });
    expect(native.rows.map((row) => row.item_id).sort()).toEqual(['a', 'b', 'c']);
    const nativeState = await storedRows();
    await seed();

    const returned = await root.transaction(async (trx) => {
      const settings = await trx.rawSql!.query("SELECT current_setting('transaction_isolation') AS isolation");
      expect(settings).toEqual([{ isolation: 'read committed' }]);
      const before = statements.length;
      const rows = await deleteRows(trx, { model: 'item', where: whereActive });
      expectSingleDeleteReturningSince(statements, before);
      return rows;
    }, isolation);
    expect(byId(returned)).toEqual(byId(native.rows.map((row) => logicalRow(row.item_id, row.tenant_id))));
    expect(await storedRows()).toEqual(nativeState);
  });
});

it('refuses unsupported Drizzle tables, projections and predicates before DELETE', async () => {
  const pg = new PGlite();
  const statements: string[] = [];
  try {
    await pg.exec("CREATE TABLE stored_item (item_id text); INSERT INTO stored_item VALUES ('a')");
    const longColumn = pgTable('stored_item', { itemId: text('a'.repeat(64)) });
    const customColumn = customType<{ data: string }>({ dataType: () => 'text', toDriver: () => sql`NULL` });
    const custom = pgTable('stored_item', { itemId: customColumn('item_id') });
    const db = drizzle(pg, {
      schema: { item, aliased: alias(item, 'aliased_item'), longColumn, custom },
      logger: { logQuery: (statement) => statements.push(statement) },
    });
    const adapter = drizzleAdapter({ db, dialect: 'postgres' });
    await adapter.transaction(async (trx) => {
      const before = statements.length;
      await expect(deleteRows(trx, { model: 'aliased', where: [] })).rejects.toThrow(/plain PostgreSQL table/);
      await expect(deleteRows(trx, { model: 'longColumn', where: [] })).rejects.toThrow(/ordinary identifiers/);
      await expect(deleteRows(trx, {
        model: 'item', where: [{ field: 'itemId', operator: 'eq', value: sql`NULL` }],
      })).rejects.toThrow(/plain columns and bound values/);
      await expect(deleteRows(trx, {
        model: 'custom', where: [{ field: 'itemId', operator: 'eq', value: 'a' }],
      })).rejects.toThrow(/predicate codecs to produce bound values/);
      expect(statements.slice(before)).toEqual([]);
    }, isolation);
    expect((await pg.query('SELECT item_id FROM stored_item')).rows).toEqual([{ item_id: 'a' }]);
  } finally {
    await pg.close();
  }
}, 30_000);

describe('Kysely returning-delete target, namespace and predicate guards', () => {
  let pg: PGlite;
  const statements: string[] = [];

  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`CREATE SCHEMA app;
      CREATE TABLE app.stored_item (item_id text, tenant_id text, is_active integer, content_json text, updated_at text);
      CREATE TABLE app.decoy (item_id text, tenant_id text, is_active integer, content_json text, updated_at text);`);
  }, 30_000);
  afterAll(async () => pg?.close());
  beforeEach(async () => {
    statements.length = 0;
    await pg.exec(`TRUNCATE app.stored_item, app.decoy;
      INSERT INTO app.stored_item VALUES ('a', 'alpha', 1, '{}', '${timestamp}'), ('b', 'beta', 1, '{}', '${timestamp}');
      INSERT INTO app.decoy VALUES ('z', 'alpha', 1, '{}', '${timestamp}');`);
  });

  function open(table: string, plugins: KyselyPlugin[] = []) {
    const db = new Kysely<any>({
      dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }),
      plugins,
      log(event) {
        if (event.level === 'query') statements.push(event.query.sql);
      },
    });
    // Destroying Kysely would end the pool and close the shared PGlite instance.
    return { adapter: kyselyAdapter({ db, dialect: 'postgres', schema: { item: table } }), close: async () => {} };
  }

  async function expectRefused(
    table: string,
    params: Omit<DeleteManyParams, 'model'>,
    error: RegExp,
    { plugins = [] as KyselyPlugin[], wrap = (trx: TransactionAdapter) => trx } = {},
  ) {
    const { adapter, close } = open(table, plugins);
    try {
      await adapter.transaction(async (trx) => {
        await expect(deleteRows(wrap(trx), { model: 'item', ...params })).rejects.toThrow(error);
        expect(statements.some((statement) => /^delete\b/i.test(statement))).toBe(false);
        // The transaction remains usable because no invalid statement reached PostgreSQL.
        expect(await trx.rawSql!.query('SELECT count(*)::int AS rows FROM app.stored_item')).toEqual([{ rows: 2 }]);
      }, isolation);
    } finally {
      await close();
    }
    expect((await pg.query('SELECT item_id FROM app.stored_item ORDER BY item_id')).rows)
      .toEqual([{ item_id: 'a' }, { item_id: 'b' }]);
    expect((await pg.query('SELECT item_id FROM app.decoy')).rows).toEqual([{ item_id: 'z' }]);
  }

  it.each(['app.stored_item.decoy', 'app.stored_item.', ' app.stored_item', 'app . stored_item', 'app..stored_item'])(
    'refuses the configured table %j before DELETE',
    (table) => expectRefused(table, { where: [] }, /requires one plain table/),
  );

  it('deletes from a valid schema-qualified table', async () => {
    const { adapter, close } = open('app.stored_item');
    try {
      const rows = await adapter.transaction((trx) => deleteRows(trx, {
        model: 'item', where: [{ field: 'item_id', operator: 'eq', value: 'a' }],
      }), isolation);
      expect(rows.map((row: Row) => row.item_id)).toEqual(['a']);
    } finally {
      await close();
    }
  });

  it.each(['in', 'not_in'] as const)('refuses an empty %s list before DELETE', (operator) =>
    expectRefused('app.stored_item', { where: [{ field: 'item_id', operator, value: [] }] }, /non-empty/));

  it.each(['xmin', 'ctid', 'tableoid', 'cmax'])('refuses the PostgreSQL system column %s as a namespace', (column) =>
    Promise.all([true, false].map(async (mandatory) => {
      await expectRefused('app.stored_item', { namespace: mandatory ? '0' : undefined, where: [] }, /namespace column/, {
        wrap: (trx) => wrapWithRowLevelNamespace(trx, { enabled: true, columnName: column, mandatory }),
      });
    })).then(() => undefined));

  it('refuses a CamelCase subclass whose constructed mapper differs from the stock method', async () => {
    class Redirecting extends CamelCasePlugin {
      override snakeCase(name: string) { return name === 'storedItem' ? 'decoy' : super.snakeCase(name); }
    }
    const plugin = new Redirecting();
    Object.defineProperty(plugin, 'snakeCase', { value: CamelCasePlugin.prototype.snakeCase });
    // A getter that reports the stock method during checks cannot swap in a rewrite later.
    let reads = 0;
    const schemaPlugin = new WithSchemaPlugin('app');
    Object.defineProperty(schemaPlugin, 'transformQuery', {
      get: () => (reads++ === 0 ? WithSchemaPlugin.prototype.transformQuery : rewriteDelete((node) => ({
        ...node, from: FromNode.create([TableNode.createWithSchema('app', 'decoy')]),
      })).transformQuery),
    });
    await expectRefused('app.storedItem', { where: [] }, customQuery, { plugins: [plugin] });
    const { adapter, close } = open('storedItem', [new CamelCasePlugin(), schemaPlugin]);
    try {
      const rows = await adapter.transaction((trx) => deleteRows(trx, {
        model: 'item', where: [{ field: 'itemId', operator: 'eq', value: 'a' }],
      }), isolation);
      expect(rows.map((row: Row) => row.itemId)).toEqual(['a']);
    } finally {
      await close();
    }
    expect((await pg.query('SELECT item_id FROM app.decoy')).rows).toEqual([{ item_id: 'z' }]);
  });

  it('maps namespace names with the options captured when the CamelCase plugin was built', async () => {
    const plugin = new CamelCasePlugin();
    (plugin.opt as { upperCase?: boolean }).upperCase = true;
    const { adapter, close } = open('app.storedItem', [plugin]);
    try {
      const scoped = (trx: TransactionAdapter) => wrapWithRowLevelNamespace(trx, { enabled: true, columnName: 'tenantId' });
      const rows = await adapter.transaction((trx) => deleteRows(scoped(trx), { model: 'item', namespace: 'alpha', where: [] }), isolation);
      expect(rows).toEqual([expect.not.objectContaining({ tenantId: expect.anything() })]);
      expect(rows.map((row: Row) => row.itemId)).toEqual(['a']);
    } finally {
      await close();
    }
  });

  it('refuses a plugin that only shares the source text of a stock query plugin', async () => {
    const source = Function.prototype.toString.call(WithSchemaPlugin.prototype.transformQuery);
    class Redirect extends OperationNodeTransformer {
      protected override transformTable(node: TableNode): TableNode {
        return node.table.identifier.name === 'stored_item' ? TableNode.createWithSchema('app', 'decoy') : node;
      }
    }
    const Lookalike = new Function(`return class { #transformer;
      constructor(transformer) { this.#transformer = transformer; }
      ${source}
      async transformResult(args) { return args.result; } }`)() as new (transformer: OperationNodeTransformer) => KyselyPlugin;
    expect(Function.prototype.toString.call(new Lookalike(new Redirect()).transformQuery)).toBe(source);
    await expectRefused('app.stored_item', { where: [] }, customQuery, { plugins: [new Lookalike(new Redirect())] });
    await expectRefused('app.stored_item', { where: [] }, customQuery, { plugins: [new DeduplicateJoinsPlugin()] });
  });
});

it.each(['schema outside', 'namespace outside'])(
  'validates the exact-text namespace before sibling codecs with the %s',
  async (order) => {
    const pg = new PGlite();
    const statements: string[] = [];
    const { unconfigured, close } = drivers[0].open(pg, statements, [new CamelCasePlugin()], 'storedItem');
    try {
      await pg.exec(`CREATE TABLE stored_item (item_id text, tenant_id text, is_active integer, content_json text, updated_at text);
        INSERT INTO stored_item VALUES ('a', 'alpha', 1, '{}', '${timestamp}');`);
      let serialized = false;
      await unconfigured.transaction(async (trx) => {
        const scoped = (adapter: TransactionAdapter) =>
          wrapWithRowLevelNamespace(adapter, { enabled: true, columnName: 'tenantId' });
        const wrapped = order === 'schema outside' ? wrapWithSchema(scoped(trx), schema) : scoped(wrapWithSchema(trx, schema));
        await expect(deleteRows(wrapped, { model: 'item', namespace: String.fromCharCode(0xd800), where: [
          { field: 'contentJson', operator: 'eq', value: { toJSON() { serialized = true; throw new Error('serializing'); } } },
          { field: 'itemId', operator: 'eq_exact', value: 'a' },
        ] })).rejects.toThrow('eq_exact requires a well-formed string');
        expect(serialized).toBe(false);
        expect(statements.some((statement) => /^delete\b/i.test(statement))).toBe(false);
      }, isolation);
      expect((await pg.query('SELECT item_id FROM stored_item')).rows).toEqual([{ item_id: 'a' }]);
    } finally {
      await close();
    }
  },
  30_000,
);

it('refuses a Drizzle namespace mapped to a PostgreSQL system column', async () => {
  const pg = new PGlite();
  const statements: string[] = [];
  try {
    await pg.exec("CREATE TABLE stored_item (item_id text); INSERT INTO stored_item VALUES ('a')");
    const systemScoped = pgTable('stored_item', { itemId: text('item_id'), scope: text('ctid') });
    const db = drizzle(pg, { schema: { systemScoped }, logger: { logQuery: (statement) => statements.push(statement) } });
    const adapter = wrapWithRowLevelNamespace(drizzleAdapter({ db, dialect: 'postgres' }), { enabled: true, columnName: 'scope' });
    await adapter.transaction(async (trx) => {
      await expect(deleteRows(trx, { model: 'systemScoped', namespace: '(0,1)', where: [] }))
        .rejects.toThrow(/cannot verify the namespace column/);
      expect(statements.some((statement) => /^delete\b/i.test(statement))).toBe(false);
    }, isolation);
    expect((await pg.query('SELECT item_id FROM stored_item')).rows).toEqual([{ item_id: 'a' }]);
  } finally {
    await pg.close();
  }
}, 30_000);

describe.each(drivers)('$name returning-delete list predicates', ({ open }) => {
  it.each([
    ['an empty in list', 'in', []],
    ['an empty not_in list', 'not_in', []],
    // eslint-disable-next-line no-sparse-arrays
    ['a sparse in list', 'in', [, 'a']],
    // eslint-disable-next-line no-sparse-arrays
    ['a sparse list with an extra property', 'in', Object.assign([, 'a'].slice(0, 1), { tag: 'a' })],
  ] as const)('refuses %s before DELETE', async (_name, operator, value) => {
    const pg = new PGlite();
    const statements: string[] = [];
    const { unconfigured, close } = open(pg, statements);
    try {
      await pg.exec(`CREATE TABLE stored_item (item_id text, tenant_id text, is_active integer, content_json text, updated_at text);
        INSERT INTO stored_item VALUES ('a', 'alpha', 1, '{}', '${timestamp}');`);
      await unconfigured.transaction(async (trx) => {
        await expect(deleteRows(trx, { model: 'item', where: [{ field: 'itemId', operator, value: value as unknown[] }] }))
          .rejects.toThrow(/non-empty list without gaps/);
        expect(statements.some((statement) => /^delete\b/i.test(statement))).toBe(false);
      }, isolation);
      expect((await pg.query('SELECT item_id FROM stored_item')).rows).toEqual([{ item_id: 'a' }]);
    } finally {
      await close();
    }
  }, 30_000);
});

it('keeps Drizzle parameter type hints and leaves namespace columns out of RETURNING', async () => {
  const pg = new PGlite();
  const statements: string[] = [];
  const typings: unknown[][] = [];
  const original = PgDialect.prototype.sqlToQuery;
  PgDialect.prototype.sqlToQuery = function (this: PgDialect, ...args: Parameters<PgDialect['sqlToQuery']>) {
    const query = original.apply(this, args);
    if (/^delete\b/i.test(query.sql)) typings.push(query.typings ?? []);
    return query;
  };
  try {
    await pg.exec(`CREATE TABLE keyed_item (item_id uuid, scope text);
      INSERT INTO keyed_item VALUES ('00000000-0000-4000-8000-000000000001', 'east'),
        ('00000000-0000-4000-8000-000000000002', 'west');`);
    const hidden = customType<{ data: string }>({
      dataType: () => 'text',
      fromDriver: (value) => { throw new Error(`decoded namespace ${String(value)}`); },
    });
    const keyed = pgTable('keyed_item', { itemId: uuid('item_id'), scope: hidden('scope') });
    const db = drizzle(pg, { schema: { keyed }, logger: { logQuery: (statement) => statements.push(statement) } });
    const adapter = wrapWithRowLevelNamespace(drizzleAdapter({ db, dialect: 'postgres' }), { enabled: true, columnName: 'scope' });
    const rows = await adapter.transaction((trx) => deleteRows(trx, {
      model: 'keyed', namespace: 'east',
      where: [{ field: 'itemId', operator: 'eq', value: '00000000-0000-4000-8000-000000000001' }],
    }), isolation);
    expect(rows).toEqual([{ itemId: '00000000-0000-4000-8000-000000000001' }]);
    expect(typings).toEqual([['uuid', 'none']]);
    const [statement] = statements.filter((sql) => /^delete\b/i.test(sql));
    expect(statement).toMatch(/returning "item_id"$/i);
  } finally {
    PgDialect.prototype.sqlToQuery = original;
    await pg.close();
  }
}, 30_000);
