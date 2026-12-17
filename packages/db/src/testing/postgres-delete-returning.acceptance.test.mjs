import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';

// Resolve the package's emitted .js specifiers to tracked .ts sources for this
// dependency-free test, transforming TypeScript-only syntax such as enums.
// Restore standard loading after loading the wrappers.
const sourceRoot = new URL('../', import.meta.url).href;
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(
        readFileSync(new URL(url), 'utf8'), { mode: 'transform' },
      ) };
    }
    return nextLoad(url, context);
  },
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
const decodedFields = { active: true, metadata: jsonString, updatedAt: new Date(isoDate) };

class RecordingTransaction {
  calls = [];
  lifecycle = [];

  deleteManyReturning = this.recordDelete;

  async recordDelete(params) {
    this.calls.push(params);
    return params.where.some(({ value }) => value === 'missing') ? [] : [stored];
  }

  async transaction() {
    assert.fail('the delete must use the current transaction');
  }

  async commit() {
    this.lifecycle.push('commit');
  }

  async rollback() {
    this.lifecycle.push('rollback');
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
      { id: 'deleted-item', ...decodedFields },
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

test('a schema applied directly to a transaction encodes the predicate and decodes rows once', async () => {
  const tx = new RecordingTransaction();
  const wrapped = withSchema(withSchema(tx));
  const active = { field: 'active', operator: 'eq', value: true };
  const metadata = { field: 'metadata', operator: 'eq', value: jsonString };
  const params = { model: 'item', where: [active, metadata] };

  assert.deepEqual(await wrapped.deleteManyReturning(params), [{ ...stored, ...decodedFields }]);
  assert.deepEqual(tx.calls, [{
    ...params,
    where: [{ ...active, value: 1 }, { ...metadata, value: stored.metadata }],
  }]);
  await wrapped.commit();
  await wrapped.rollback();
  assert.deepEqual(tx.lifecycle, ['commit', 'rollback']);
});

test('a namespace applied directly to a transaction scopes the delete', async () => {
  const tx = new RecordingTransaction();
  const wrapped = namespaced(withSchema(tx));
  await assert.rejects(wrapped.deleteManyReturning({ model: 'item', where: [] }), NamespaceRequiredError);
  assert.deepEqual(tx.calls, []);

  const params = { model: 'item', namespace: 'alpha', where: [] };
  const { tenant: _tenant, ...row } = stored;
  assert.deepEqual(await wrapped.deleteManyReturning(params), [{ ...row, ...decodedFields }]);
  assert.deepEqual(tx.calls, [{
    ...params, where: [{ field: 'tenant', operator: 'eq', value: 'alpha' }],
  }]);
});

test('wrappers preserve the absence of the transaction capability', async () => {
  const tx = Object.assign(new RecordingTransaction(), { deleteManyReturning: undefined });
  const root = rootFor(tx);
  for (const wrap of [withSchema, namespaced, (adapter) => namespaced(withSchema(adapter))]) {
    assert.equal('deleteManyReturning' in wrap(tx), false);
    await wrap(root).transaction(async (trx) => {
      assert.equal('deleteManyReturning' in trx, false);
    });
  }
});
