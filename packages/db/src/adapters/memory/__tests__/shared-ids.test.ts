import { beforeEach, describe, expect, it } from 'vitest';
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
  });
});
