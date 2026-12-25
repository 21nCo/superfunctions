import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConstraintViolationError } from '../../../adapter/errors.js';
import { wrapWithRowLevelNamespace } from '../../../adapter/row-level-namespace.js';
import { wrapWithSchema } from '../../../adapter/schema-codecs.js';
import type { Adapter } from '../../../adapter/types.js';
import { memoryAdapter } from '../index.js';

const where = [{ field: 'id', operator: 'eq' as const, value: 'shared' }];
const duplicate = { name: ConstraintViolationError.name };
const create = (db: Pick<Adapter, 'create'>, title: string, namespace?: string) =>
  db.create({ model: 'task', data: { id: 'shared', title }, namespace });

describe('memoryAdapter record ids', () => {
  let base: Adapter;

  beforeEach(() => {
    base = memoryAdapter();
  });

  it('stay unique per table without the namespace wrapper', async () => {
    await create(base, 'first');
    await expect(create(base, 'second')).rejects.toMatchObject(duplicate);
    await expect(create(base, 'third', 'user:alice')).rejects.toMatchObject(duplicate);
    expect(await base.findMany({ model: 'task', where: [] })).toEqual([{ id: 'shared', title: 'first' }]);
  });

  it.each([
    ['the default column', (db: Adapter) => wrapWithRowLevelNamespace(db, { enabled: true })],
    ['a custom column', (db: Adapter) => wrapWithRowLevelNamespace(db, { enabled: true, columnName: 'tenantId' })],
    ['a schema wrapper below', (db: Adapter) => wrapWithRowLevelNamespace(wrapWithSchema(db, {}), { enabled: true })],
    ['a schema wrapper above', (db: Adapter) => wrapWithSchema(wrapWithRowLevelNamespace(db, { enabled: true }), {})],
  ])('can repeat across namespaces with %s', async (_name, wrap) => {
    const db = wrap(base);
    await create(db, 'Alice', 'user:alice');
    await create(db, 'Bob', 'user:bob');
    await expect(create(db, 'again', 'user:bob')).rejects.toMatchObject(duplicate);
    expect(await db.findOne({ model: 'task', where, namespace: 'user:alice' })).toMatchObject({ title: 'Alice' });
    expect(await db.findOne({ model: 'task', where, namespace: 'user:bob' })).toMatchObject({ title: 'Bob' });
  });

  it('are taken by a row written with its namespace column but without the wrapper', async () => {
    const db = wrapWithRowLevelNamespace(base, { enabled: true });
    await base.create({ model: 'task', data: { id: 'shared', title: 'seeded', __ns: 'user:alice' } });
    await expect(create(db, 'again', 'user:alice')).rejects.toMatchObject(duplicate);
    await expect(create(db, 'Bob', 'user:bob')).resolves.toMatchObject({ title: 'Bob' });
  });

  it.each([
    ['a write around the wrapper', (db: Adapter) => db],
    ['an optional namespace left out', (db: Adapter) => wrapWithRowLevelNamespace(db, { enabled: true, mandatory: false })],
  ])('stay taken for %s while any namespace holds them', async (_name, wrap) => {
    const db = wrapWithRowLevelNamespace(base, { enabled: true });
    const unscoped = wrap(base);
    const namespaces = ['user:alice', 'user:bob', 'user:carol'];
    for (const namespace of namespaces) await create(db, namespace, namespace);
    for (const namespace of namespaces) {
      await expect(create(unscoped, 'unscoped')).rejects.toMatchObject(duplicate);
      await db.delete({ model: 'task', where, namespace });
    }
    await expect(create(unscoped, 'unscoped')).resolves.toMatchObject({ title: 'unscoped' });
  });

  it('stay taken for every namespace while a row without one holds them', async () => {
    const db = wrapWithRowLevelNamespace(base, { enabled: true, mandatory: false });
    await create(db, 'unscoped');
    await expect(create(db, 'Alice', 'user:alice')).rejects.toMatchObject(duplicate);
    expect(await db.findMany({ model: 'task', where })).toEqual([{ id: 'shared', title: 'unscoped' }]);

    await db.delete({ model: 'task', where });
    await create(db, 'Alice', 'user:alice');
    await expect(create(db, 'Bob', 'user:bob')).resolves.toMatchObject({ title: 'Bob' });
  });

  it.each([
    ['named like an inherited property', 'constructor', {}],
    ['stored empty', 'tenantId', { tenantId: '' }],
  ])('stay taken for every namespace by a row whose namespace column is %s', async (_name, columnName, stored) => {
    const db = wrapWithRowLevelNamespace(base, { enabled: true, columnName });
    await base.create({ model: 'task', data: { id: 'shared', title: 'unscoped', ...stored } });
    await expect(create(db, 'Alice', 'user:alice')).rejects.toMatchObject(duplicate);
  });

  it.each([
    ['delete', (db: Adapter) => db.delete({ model: 'task', where, namespace: 'user:alice' })],
    ['deleteMany', (db: Adapter) => db.deleteMany({ model: 'task', where, namespace: 'user:alice' })],
    ['update', (db: Adapter) => db.update({ model: 'task', where, data: { id: 'renamed' }, namespace: 'user:alice' })],
    ['updateMany', (db: Adapter) => db.updateMany({ model: 'task', where, data: { id: 'renamed' }, namespace: 'user:alice' })],
  ])('stay with the other namespaces, in order, after %s takes one row away', async (_name, takeAway) => {
    const db = wrapWithRowLevelNamespace(base, { enabled: true });
    await create(db, 'Alice', 'user:alice');
    await create(db, 'Bob', 'user:bob');
    await db.create({ model: 'task', data: { id: 'last', title: 'Bob 2' }, namespace: 'user:bob' });
    await takeAway(db);

    expect(await db.findMany({ model: 'task', where: [], namespace: 'user:bob' }))
      .toEqual([{ id: 'shared', title: 'Bob' }, { id: 'last', title: 'Bob 2' }]);
    await expect(create(db, 'again', 'user:bob')).rejects.toMatchObject(duplicate);
    await expect(create(base, 'unscoped')).rejects.toMatchObject(duplicate);
    await expect(create(db, 'Alice again', 'user:alice')).resolves.toMatchObject({ title: 'Alice again' });
  });

  it('follow a row whose id changes', async () => {
    await base.create({ model: 'task', data: { id: 'old', title: 'renamed' } });
    await base.update({ model: 'task', where: [{ field: 'id', operator: 'eq', value: 'old' }], data: { id: 'shared' } });
    await expect(create(base, 'second')).rejects.toMatchObject(duplicate);
    await expect(base.create({ model: 'task', data: { id: 'old', title: 'new' } })).resolves.toMatchObject({ title: 'new' });
  });

  it.each([
    ['in the same namespace', 'user:alice'],
    ['without a namespace', undefined],
  ])('stay taken %s after a row renamed onto a shared id is deleted', async (_name, namespace) => {
    const db = wrapWithRowLevelNamespace(base, { enabled: true, mandatory: false });
    const old = { model: 'task', data: { id: 'old', title: 'Alice' } };
    await db.create({ ...old, namespace: 'user:alice' });
    await create(db, 'Bob', 'user:bob');
    await db.update({ model: 'task', where: [{ field: 'id', operator: 'eq', value: 'old' }], data: { id: 'shared' }, namespace: 'user:alice' });
    await db.create({ ...old, namespace: 'user:alice' });
    await db.delete({ model: 'task', where, namespace: 'user:alice' });
    await expect(db.create({ ...old, namespace })).rejects.toMatchObject(duplicate);
  });

  it('are checked against the stored rows only when the id is in use', async () => {
    const values = vi.spyOn(Map.prototype, 'values');
    const tableReads = () => values.mock.contexts.filter((map) => (map as Map<unknown, unknown>).has('shared')).length;
    try {
      await create(base, 'first');
      await base.create({ model: 'task', data: { id: 'fresh' } });
      expect(tableReads()).toBe(0);
      await expect(create(base, 'second')).rejects.toMatchObject(duplicate);
      expect(tableReads()).toBe(1);
    } finally {
      values.mockRestore();
    }
  });

  it('never collide with the key of a row that shares its id', async () => {
    const db = wrapWithRowLevelNamespace(base, { enabled: true });
    const lookalike = '\0"user:bob":string:shared';
    await db.create({ model: 'task', data: { id: lookalike, title: 'lookalike' }, namespace: 'user:carol' });
    await create(db, 'Alice', 'user:alice');
    await expect(create(db, 'Bob', 'user:bob')).resolves.toMatchObject({ title: 'Bob' });
    await expect(db.create({ model: 'task', data: { id: lookalike, title: 'Bob 2' }, namespace: 'user:bob' }))
      .resolves.toMatchObject({ title: 'Bob 2' });
  });

  it('are restored per namespace when a transaction rolls back', async () => {
    const db = wrapWithRowLevelNamespace(base, { enabled: true });
    await create(db, 'Alice', 'user:alice');
    await expect(db.transaction(async (trx) => {
      await create(trx, 'Bob', 'user:bob');
      await trx.delete({ model: 'task', where, namespace: 'user:alice' });
      throw new Error('rollback');
    })).rejects.toThrow('rollback');

    expect(await db.findOne({ model: 'task', where, namespace: 'user:alice' })).toMatchObject({ title: 'Alice' });
    expect(await db.findOne({ model: 'task', where, namespace: 'user:bob' })).toBeNull();
    await expect(create(db, 'Bob', 'user:bob')).resolves.toMatchObject({ title: 'Bob' });

    // The second row with the id is still known after its deletion is rolled back.
    await expect(db.transaction(async (trx) => {
      await trx.delete({ model: 'task', where, namespace: 'user:bob' });
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    await db.delete({ model: 'task', where, namespace: 'user:alice' });
    await expect(create(base, 'unscoped')).rejects.toMatchObject(duplicate);
  });
});
