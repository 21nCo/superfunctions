import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { createRequire } from 'node:module';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import {
  AliasNode, AndNode, CamelCasePlugin, ColumnNode, Kysely, OperatorNode, ParensNode, ParseJSONResultsPlugin,
  BinaryOperationNode, CastNode, DataTypeNode, IdentifierNode, OrNode, PostgresDialect, ReferenceNode,
  ReturningNode, SelectionNode, ValueNode, type KyselyPlugin,
} from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NamespaceRequiredError, wrapWithRowLevelNamespace } from '../adapter/row-level-namespace.js';
import { wrapWithSchema } from '../adapter/schema-codecs.js';
import type { Adapter, DeleteManyParams, TableSchemaMap, TransactionAdapter } from '../adapter/types.js';
import { pgliteAsPool } from '../testing/pglite-pool.mjs';
import { drizzleAdapter } from './drizzle/index.js';
import { kyselyAdapter, type KyselyDeleteReturningNamespacePlugin } from './kysely/index.js';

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
    open(pg: PGlite, statements: string[], plugins: KyselyPlugin[] = [new CamelCasePlugin()], table = 'storedItem') {
      const db = new Kysely({
        dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }),
        plugins,
        log(event) {
          if (event.level === 'query') statements.push(event.query.sql);
        },
      });
      const config = { db, dialect: 'postgres', schema: { item: table } } as const;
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

const mapped: KyselyDeleteReturningNamespacePlugin = {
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
function rewriteScope(rewrite: (scope: BinaryOperationNode) => BinaryOperationNode): KyselyPlugin {
  return { ...project((row) => row), transformQuery({ node }) {
    if (node.kind !== 'DeleteQueryNode' || !node.where || !BinaryOperationNode.is(node.where.where)) return node;
    return { ...node, where: { ...node.where, where: rewrite(node.where.where) } };
  } };
}
const namespaceCases: {
  name: string;
  column?: string;
  physical?: string;
  unscoped?: boolean;
  noWhere?: boolean;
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
    reject: /cannot verify.*predicate/i,
    plugins: [camel, { ...project((row) => row), transformQuery({ node }) {
      if (node.kind !== 'DeleteQueryNode' || !node.where) return node;
      const outer = node.where.where;
      if (!ParensNode.is(outer) || !AndNode.is(outer.node)) return node;
      const { left, right } = outer.node;
      if (!ParensNode.is(left) || !OrNode.is(left.node)) return node;
      return { ...node, where: { ...node.where, where: AndNode.create(left.node, right) } };
    } }],
  },
  {
    name: 'hides aliased namespace fields before result plugins',
    plugins: [camel, {
      ...project((row) => ({ ...row, aliasVisible: Object.hasOwn(row, 'private_alias') })),
      transformQuery({ node }) {
        if (node.kind !== 'DeleteQueryNode' || !node.returning) return node;
        const alias = AliasNode.create(ColumnNode.create('__ns'), IdentifierNode.create('private_alias'));
        return { ...node, returning: ReturningNode.create([...node.returning.selections, SelectionNode.create(alias)]) };
      },
    }],
    fields: () => ({ aliasVisible: false }),
  },
  { name: 'default CamelCase column', plugins: [new CommonJSCamelCase()] },
  { name: 'visible mapped key beside the namespace', otherPhysical: '_ns', plugins: [camel],
    fields: () => ({ _Ns: 'visible' }) },
  { name: 'two private keys with the same stock name', otherPhysical: '_ns', alsoPrivate: true,
    unscoped: true, plugins: [new DeclaredResultKey(), project((row) => ({ ...row, keys: [row.privateScope, row.secondScope] }))],
    fields: (id) => ({ keys: [id === 'a' ? 'east' : 'west', 'visible'] }) },
  { name: 'equal public assignment', plugins: [camel, project((row) => { row._Ns = row._Ns; return row; })],
    fields: () => ({ _Ns: 'east' }) },
  {
    name: 'rebuilt null-safe conjuncts sharing a value with a public sibling', physical: 'account_key', namespace: 'tenant-a',
    plugins: [mapped, camel, project((row) => ({ ...row, region: row.scope }))],
    fields: () => ({ region: 'tenant-a' }),
  },
  { name: 'undeclared rebuilt predicate with an equal-valued public sibling', physical: 'account_key',
    column: 'tenantId', namespace: 'tenant-a', plugins: [{ ...mapped, resolveDeleteReturningNamespaceColumn: undefined }, camel],
    reject: /changed a required DELETE namespace predicate/ },
  ...['scopeId', 'scope_id'].flatMap((physical) => [false, true].map((declared) => ({
    name: `${declared ? 'declared' : 'ambiguous'} optional scope (${physical})`,
    column: 'scopeId', physical, otherPhysical: physical === 'scopeId' ? 'scope_id' : 'scopeId',
    unscoped: true, noWhere: true, plugins: [new CustomNaming(physical === 'scope_id', declared ? physical : undefined)],
    ...(declared ? { fields: () => ({ scopeId: 'visible' }) } : { reject: /explicit physical namespace column/ }),
  }))),
  { name: 'declared private key keeps nested stock naming', namespace: '{"region_code":"east"}',
    plugins: [new ParseJSONResultsPlugin({ objectStrategy: 'create' }), new DeclaredResultKey(), project((row) => ({
      ...row, region: row.privateScope?.regionCode, enumerated: Object.keys(row).includes('privateScope'),
      contentJson: JSON.stringify(row.contentJson),
    }))], fields: () => ({ region: 'east', enumerated: false }) },
  ...[false, true].map((reverse) => ({
    name: `refuses a text cast with ${reverse ? 'reversed' : 'direct'} operands`, noWhere: true, insensitiveColumn: true,
    reject: /cannot verify a cast in a namespace comparison/,
    plugins: [camel, rewriteScope(({ leftOperand, operator, rightOperand }) => {
      const cast = CastNode.create(rightOperand, DataTypeNode.create('text'));
      return reverse ? BinaryOperationNode.create(cast, operator, leftOperand) : BinaryOperationNode.create(leftOperand, operator, cast);
    })],
  })),
  { name: 'undeclared redirect to a public column', noWhere: true, column: 'scope', namespace: 'tenant-b',
    plugins: [camel, rewriteScope((scope) => ({ ...scope, leftOperand: ReferenceNode.create(ColumnNode.create('tenant_id')) }))],
    reject: /changed a required DELETE namespace predicate/ },
];

it.each(namespaceCases)('returns Kysely namespace rows for $name', async ({
  column = '__ns', physical = column, unscoped, noWhere, otherPhysical, alsoPrivate, reject, insensitiveColumn,
  namespace = 'east', where = whereActive, plugins, fields = () => ({}),
}) => {
  const pg = new PGlite(insensitiveColumn ? { extensions: { citext } } : {});
  const statements: string[] = [];
  const { unconfigured, close } = drivers[0].open(pg, statements, plugins, 'stored_item');
  try {
    await pg.exec(`${insensitiveColumn ? 'CREATE EXTENSION citext;' : ''} CREATE TABLE stored_item (
      item_id text, tenant_id text, is_active integer, content_json text, updated_at text,
      ${otherPhysical ? `"${otherPhysical}" text DEFAULT 'visible',` : ''} "${physical}" ${insensitiveColumn ? 'citext' : 'text'}
    );
    INSERT INTO stored_item (item_id, tenant_id, is_active, content_json, updated_at, "${physical}") VALUES
      ('a', 'tenant-a', 1, '{"id":"a"}', '${timestamp}', '${namespace}'),
      ('b', 'tenant-b', 1, '{"id":"b"}', '${timestamp}', '${insensitiveColumn ? 'EAST' : 'west'}');`);
    const source = alsoPrivate ? wrapWithRowLevelNamespace(unconfigured, { enabled: true, columnName: '_ns', mandatory: false }) : unconfigured;
    const adapter = wrapWithSchema(wrapWithRowLevelNamespace(source, {
      enabled: true, columnName: column, mandatory: !unscoped,
    }), schema);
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
