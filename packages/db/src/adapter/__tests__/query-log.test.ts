import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '../../adapters/memory/index.js';
import { wrapDeleteManyReturning } from '../factory.js';
import type { AdapterContext } from '../types.js';

const HASH = 'test-password-hash';
const byHash = { field: 'passwordHash', operator: 'eq' as const, value: HASH };
const model = 'password_credentials';

describe('adapter query log', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('names models and fields but never logs record or filter values', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const db = memoryAdapter({ debug: true });
    const data = { id: 'credential-1', passwordHash: HASH };

    await db.create({ model, data });
    await db.createMany({ model, data: [{ id: 'credential-2', passwordHash: HASH }, { id: 'credential-3', note: HASH }] });
    await db.findOne({ model, where: [byHash] });
    await db.findMany({ model, where: [{ group: 'or', clauses: [byHash, { ...byHash, connector: 'OR' }] }], limit: 5 });
    await db.count({ model, where: [byHash] });
    await db.update({ model, where: [byHash], data: { passwordHash: HASH } });
    await db.updateMany({ model, where: [byHash], data: { passwordHash: HASH } });
    await db.upsert({
      model,
      where: [{ field: 'id', operator: 'eq', value: 'credential-4' }],
      create: { ...data, id: 'credential-4' },
      update: { passwordHash: HASH }
    });
    await db.delete({ model, where: [byHash] });
    await db.deleteMany({ model, where: [byHash] });

    const logged = Object.fromEntries(debug.mock.calls as [string, unknown][]);
    expect(Object.keys(logged).sort()).toEqual([
      'count', 'create', 'createMany', 'delete', 'deleteMany', 'findMany', 'findOne', 'update', 'updateMany', 'upsert'
    ]);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(HASH);
    expect(logged.update).toEqual({ model, where: ['passwordHash eq'], data: ['passwordHash'] });
    expect(logged.createMany).toEqual({ model, rows: 2, data: ['id', 'passwordHash', 'note'] });
    expect(logged.upsert).toEqual({
      model,
      where: ['id eq'],
      create: ['id', 'passwordHash'],
      update: ['passwordHash']
    });
    expect(logged.findMany).toEqual({
      model,
      where: [{ or: ['passwordHash eq', 'OR passwordHash eq'] }],
      limit: 5
    });
  });

  it('keeps values out of the log when the write fails', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const db = memoryAdapter({ debug: true });

    await expect(db.update({ model, where: [byHash], data: { passwordHash: HASH } })).rejects.toThrow();
    expect(debug).toHaveBeenCalledWith('update', expect.anything());
    expect(JSON.stringify(debug.mock.calls)).not.toContain(HASH);
  });

  it('keeps values out of the log for deletes that return rows', async () => {
    const debug = vi.fn();
    const context = { schema: {}, log: { debug }, transformOutput: async (row: unknown) => row };
    const deleteManyReturning = wrapDeleteManyReturning(context as unknown as AdapterContext, async () => []);

    await deleteManyReturning({ model, where: [byHash] });
    expect(debug.mock.calls).toEqual([['deleteManyReturning', { model, where: ['passwordHash eq'] }]]);
  });
});
