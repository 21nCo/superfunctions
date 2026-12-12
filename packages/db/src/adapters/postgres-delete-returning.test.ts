import { PGlite } from '@electric-sql/pglite';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { CamelCasePlugin, Kysely, PostgresDialect } from 'kysely';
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
    open(pg: PGlite, statements: string[]) {
      const db = new Kysely({
        dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }),
        plugins: [new CamelCasePlugin()],
        log(event) {
          if (event.level === 'query') statements.push(event.query.sql);
        },
      });
      const config = { db, dialect: 'postgres', schema: { item: 'storedItem' } } as const;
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
  expect(statements.slice(start)).toEqual([expect.stringMatching(/^delete .*"stored_item".* returning /i)]);
}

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
