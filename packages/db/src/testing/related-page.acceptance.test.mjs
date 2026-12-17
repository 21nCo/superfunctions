import assert from 'node:assert/strict';
import { accessSync, readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { fixture, key, malformed, malformedPageError, request, schema, scope, verifyRelatedPages } from './related-page-fixture.mjs';

// The package's ESM source uses JS specifiers for its emitted files.
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith(new URL('../', import.meta.url).href) && url.endsWith('.ts')) {
      return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(
        readFileSync(new URL(url), 'utf8'), { mode: 'transform' },
      ) };
    }
    return nextLoad(url, context);
  },
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.endsWith('.ts')) {
      const source = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      try {
        accessSync(source);
        return nextResolve(source.href, context);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return nextResolve(specifier, context);
  },
});

const { memoryAdapter } = await import('../adapters/memory/index.ts');
const { wrapWithSchema } = await import('../adapter/schema-codecs.ts');
const { wrapWithRowLevelNamespace } = await import('../adapter/row-level-namespace.ts');

function openAdapter(work = []) {
  return wrapWithRowLevelNamespace(memoryAdapter({
    adapterSchema: schema,
    observeRelatedPageWork: counts => work.push(counts),
  }), scope);
}

test('Memory reads bounded indexed pages across direct and related matches', async () => {
  assert.equal(memoryAdapter().findRelatedPage, undefined);
  for (const scale of [0, 10000]) {
    const work = [];
    const adapter = openAdapter(work);
    const data = fixture(scale);
    for (const [model, rows] of Object.entries(data)) {
      const scopes = new Map();
      for (const row of rows) {
        if (!scopes.has(row.scopeId)) scopes.set(row.scopeId, []);
        scopes.get(row.scopeId).push(row);
      }
      for (const [namespace, scopedRows] of scopes) {
        await adapter.createMany({ model, data: scopedRows, namespace });
      }
    }
    await verifyRelatedPages(adapter, data, limit => {
      assert.equal(work.length, 1);
      const budget = limit * 10;
      const { probes, candidates, comparisons } = work.pop();
      assert.ok(candidates <= budget + 1);
      assert.ok(probes <= 2 * budget);
      // At most two binary seeks per lookup and one seek for the window.
      assert.ok(comparisons <= (2 * probes + 1) * 16);
    }, scale ? [20, 100] : [1, 20, 100]);
    for (const invalid of malformed) {
      const before = work.length;
      await assert.rejects(adapter.findRelatedPage({ ...request, ...invalid }), { message: malformedPageError });
      assert.equal(work.length, before);
    }
    if (scale) {
      const page = await adapter.findRelatedPage({ ...request, limit: 1, after: [6, 'last'] });
      assert.deepEqual(page.rows, []);
      assert.ok(page.next);
    }
  }
});

test('Namespace wrapper requires explicit scoped paging support before reading', async () => {
  const source = memoryAdapter({ adapterSchema: schema });
  assert.equal(typeof source.findRelatedPage, 'function');
  let reads = 0;
  const delegate = {
    ...source, findRelatedPageInNamespace: undefined,
    async findRelatedPage(params) {
      reads++;
      return source.findRelatedPage(params);
    },
  };
  const wrapped = wrapWithRowLevelNamespace(delegate, scope);
  await assert.rejects(wrapped.findRelatedPage(request), { code: 'ADAPTER_OPERATION_NOT_SUPPORTED' });
  assert.equal(reads, 0);
});

test('Memory rejects a predicate that needs a storage codec declared only by a wrapper', async () => {
  const calls = [];
  const base = memoryAdapter({ adapterSchema: schema, observeRelatedPageWork: work => calls.push(work) });
  const permissions = schema.permissions;
  const wrapped = wrapWithSchema(base, {
    permissions: { ...permissions, fields: {
      ...permissions.fields, visible: { type: 'boolean', booleanStorageType: 'integer' },
    } },
  });
  const adapter = wrapWithRowLevelNamespace(wrapped, scope);
  await assert.rejects(adapter.findRelatedPage(request), { code: 'ADAPTER_OPERATION_NOT_SUPPORTED' });
  assert.equal(calls.length, 0);
});

test('Memory updates ordered entries and related lookups, including transaction rollback', async () => {
  const adapter = openAdapter();
  const data = fixture();
  for (const [model, rows] of Object.entries(data)) {
    await adapter.createMany({
      model,
      data: rows.filter(row => row.scopeId === request.namespace),
      namespace: request.namespace,
    });
  }
  await assert.rejects(adapter.create({
    model: 'records', namespace: request.namespace,
    data: { ...data.records[0], id: 'test-duplicate-order-key' },
  }), /Duplicate findRelatedPage unique index key/);
  await assert.rejects(adapter.updateMany({
    model: 'records', namespace: request.namespace,
    data: { revision: 100, sortKey: 'test-duplicate-order-key' },
    where: [{ field: 'revision', operator: 'eq', value: 7 }],
  }), /Duplicate findRelatedPage unique index key/);
  const page = await adapter.findRelatedPage({ ...request, limit: 1 });
  assert.equal(page.rows[0].id, 'A');
  await adapter.delete({ model: 'records', namespace: request.namespace, where: [{ field: 'id', operator: 'eq', value: 'A' }] });
  await adapter.updateMany({ model: 'permissions', namespace: request.namespace, data: { visible: false }, where: [{ field: 'id', operator: 'eq', value: 'g7' }] });
  await assert.rejects(adapter.transaction(async trx => {
    await trx.deleteMany({ model: 'records', namespace: request.namespace, where: [{ field: 'revision', operator: 'eq', value: 7 }] });
    throw new Error('test rollback');
  }), /test rollback/);
  const after = await adapter.findRelatedPage({ ...request, limit: 100, after: key(page.rows[0]) });
  assert.equal(after.rows[0].id, 'B');
  assert.ok(!after.rows.some(row => row.id === 'last'));
});
