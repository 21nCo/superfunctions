import { describe, expect, it, vi } from 'vitest';
import { prismaAdapter } from './index.js';

describe('prismaAdapter singular write guards', () => {
  it('rejects empty update and delete filters without calling Prisma', async () => {
    const model = {
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    };
    const adapter = prismaAdapter({
      prisma: { user: model },
      provider: 'postgresql',
      modelMap: { users: 'user' },
    });

    await expect(adapter.update({ model: 'users', where: [], data: { name: 'Changed' } }))
      .rejects.toThrow('update requires a non-empty where clause');
    await expect(adapter.delete({ model: 'users', where: [] }))
      .rejects.toThrow('delete requires a non-empty where clause');
    expect(model.updateMany).not.toHaveBeenCalled();
    expect(model.deleteMany).not.toHaveBeenCalled();
  });
});

describe('prismaAdapter raw SQL', () => {
  it.each([
    ['postgresql', 'postgres', 'SELECT id FROM records WHERE id = $1'],
    ['mysql', 'mysql', 'SELECT id FROM records WHERE id = ?'],
    ['sqlite', 'sqlite', 'SELECT id FROM records WHERE id = ?'],
  ] as const)('keeps %s parameters and raw SQL on the transaction client', async (provider, dialect, statement) => {
    const tx = {
      $queryRawUnsafe: vi.fn(async () => [{ id: 'test-id' }]),
      $executeRawUnsafe: vi.fn(async () => 1),
    };
    const prisma = {
      _activeProvider: provider,
      $queryRawUnsafe: vi.fn(),
      $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    };
    const adapter = prismaAdapter({ prisma, modelMap: {} });

    expect(adapter.rawSql?.dialect).toBe(dialect);
    await adapter.transaction(async (connection) => {
      const raw = connection.rawSql!;
      expect(raw.dialect).toBe(dialect);
      await expect(raw.query('SELECT id FROM records WHERE id = ?', ['test-id'])).resolves.toEqual([{ id: 'test-id' }]);
      await raw.execute('DELETE FROM records WHERE id = ?', ['test-id']);
    });
    expect(tx.$queryRawUnsafe).toHaveBeenCalledExactlyOnceWith(statement, 'test-id');
    expect(tx.$executeRawUnsafe).toHaveBeenCalledExactlyOnceWith(statement.replace('SELECT id', 'DELETE'), 'test-id');
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});
