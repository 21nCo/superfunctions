import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Resolve the package's emitted .js specifiers to tracked .ts sources for this
// dependency-free test. Restore standard resolution after loading the wrappers.
const sourceRoot = new URL('../', import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      const source = new URL(specifier, context.parentURL).href;
      if (source.startsWith(sourceRoot)) return nextResolve(source.replace(/\.js$/, '.ts'), context);
    }
    return nextResolve(specifier, context);
  },
});
const [{ wrapWithSchema }, { NamespaceRequiredError, wrapWithRowLevelNamespace }] = await Promise.all([
  import('../adapter/schema-codecs.ts'),
  import('../adapter/row-level-namespace.ts'),
]).finally(() => hooks.deregister());

const schema = {
  item: {
    fields: {
      active: { type: 'boolean', booleanStorageType: 'integer' },
      metadata: { type: 'json', jsonStorageType: 'json-text' },
      updatedAt: { type: 'datetime', dateStorageType: 'iso-text', dateValueType: 'date' },
    },
  },
};
const isoDate = '2026-12-04T12:30:00.000Z';
const jsonString = '{"keptAsText":true}';
const stored = { id: 'deleted-item', active: 1, metadata: JSON.stringify(jsonString), updatedAt: isoDate, tenant: 'alpha' };

class RecordingTransaction {
  calls = [];

  async deleteManyReturning(params) {
    this.calls.push(params);
    return params.where.some(({ value }) => value === 'missing') ? [] : [stored];
  }
}

const rootFor = (tx) => ({ async transaction(callback) { return callback(tx); } });
const namespaced = (adapter) => wrapWithRowLevelNamespace(adapter, { enabled: true, columnName: 'tenant' });
const withSchema = (adapter) => wrapWithSchema(adapter, schema);

test('schema and namespace wrappers forward the bound delete and decode rows once', async () => {
  const tx = new RecordingTransaction();
  const root = withSchema(namespaced(withSchema(rootFor(tx))));
  assert.equal('deleteManyReturning' in root, false);

  const active = { field: 'active', operator: 'in', value: [true] };
  const updated = { field: 'updatedAt', operator: 'lt', value: new Date(isoDate), connector: 'OR' };
  const spoofedTenant = { field: 'tenant', operator: 'eq', value: 'other', connector: 'OR' };
  const params = { model: 'item', namespace: 'alpha', where: [active, updated, spoofedTenant] };

  await root.transaction(async (trx) => {
    assert.equal(typeof trx.deleteManyReturning, 'function');
    await assert.rejects(trx.deleteManyReturning({ model: 'item', where: [] }), NamespaceRequiredError);
    assert.deepEqual(tx.calls, []);

    assert.deepEqual(await trx.deleteManyReturning(params), [
      { id: 'deleted-item', active: true, metadata: jsonString, updatedAt: new Date(isoDate) },
    ]);
    assert.deepEqual(tx.calls, [{
      ...params,
      where: [
        { ...active, value: [1] },
        { ...updated, value: isoDate },
        { field: 'tenant', operator: 'eq', value: 'alpha' },
      ],
    }]);
    assert.deepEqual(params.where, [active, updated, spoofedTenant]);
    assert.equal(stored.tenant, 'alpha');

    const missing = { ...params, where: [{ field: 'id', operator: 'eq', value: 'missing' }] };
    assert.deepEqual(await trx.deleteManyReturning(missing), []);
  });
});

test('wrappers preserve the absence of the transaction capability', async () => {
  const root = rootFor({ deleteManyReturning: undefined });
  for (const wrap of [withSchema, namespaced, (adapter) => namespaced(withSchema(adapter))]) {
    await wrap(root).transaction(async (trx) => {
      assert.equal('deleteManyReturning' in trx, false);
    });
  }
});
