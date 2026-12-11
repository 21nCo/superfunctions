import { describe, expect, it, vi } from 'vitest';
import { NotFoundError } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createPlugFnDatabaseAdapter } from '../src/storage/adapters/database.js';
import { AdapterRuntimeStorage } from '../src/storage/runtime-storage.js';
import { WorkflowStatus, type Workflow } from '../src/types/workflow.js';

describe('database workflow storage', () => {
  it('uses a deterministic total order when paging sync jobs', async () => {
    const findMany = vi.fn(async () => []);
    const adapter = createPlugFnDatabaseAdapter({
      database: { id: 'postgres', findMany } as any,
    });

    await adapter.listSyncJobs({ ownerId: 'user_1' }, 25, 10);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'desc' },
      ],
      limit: 25,
      offset: 10,
    }));
  });

  it('preserves executable workflow callbacks while copying records', async () => {
    const create = vi.fn(async ({ data }: { data: Workflow }) => data);
    const adapter = createPlugFnDatabaseAdapter({
      database: { id: 'memory', create } as any,
    });
    const action = async () => ({ ok: true });
    const workflow: Workflow = {
      id: 'workflow_1',
      userId: 'user_1',
      name: 'Executable workflow',
      status: WorkflowStatus.Draft,
      definition: {
        trigger: { provider: 'github', event: 'issues.opened' },
        steps: [{ id: 'step_1', type: 'action', action }],
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const created = await adapter.createWorkflow(workflow);

    expect(created).not.toBe(workflow);
    expect(created.definition.steps[0]).not.toBe(workflow.definition.steps[0]);
    expect((created.definition.steps[0] as { action: unknown }).action).toBe(action);
  });

  it('rejects callback workflows before writing them to a persistent adapter', async () => {
    const create = vi.fn();
    const adapter = createPlugFnDatabaseAdapter({
      database: { id: 'postgres', create } as any,
    });
    const workflow = createWorkflow();

    await expect(adapter.createWorkflow(workflow)).rejects.toThrow(
      'cannot serialize callback at workflow.definition.steps[0].action'
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('copies cyclic workflow metadata without recursing forever in memory', async () => {
    const create = vi.fn(async ({ data }: { data: Workflow }) => data);
    const adapter = createPlugFnDatabaseAdapter({
      database: { id: 'memory', create } as any,
    });
    const workflow = createWorkflow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    workflow.metadata = cyclic;

    const created = await adapter.createWorkflow(workflow);

    expect(created.metadata).not.toBe(cyclic);
    expect(created.metadata?.self).toBe(created.metadata);
  });

  it.each([
    ['Map', new Map([['key', 'value']])],
    ['Set', new Set(['value'])],
  ])('rejects %s workflow metadata before persistent JSON storage', async (type, metadata) => {
    const create = vi.fn();
    const adapter = createPlugFnDatabaseAdapter({
      database: { id: 'postgres', create } as any,
    });
    const workflow = createWorkflow();
    workflow.definition.steps = [
      { id: 'step_1', type: 'action', action: 'github.issues.get' },
    ];
    workflow.metadata = { value: metadata };

    await expect(adapter.createWorkflow(workflow)).rejects.toThrow(
      `cannot serialize ${type} at workflow.metadata.value`
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('returns null only when a claimed webhook delivery no longer exists', async () => {
    const update = vi.fn(async () => {
      throw new NotFoundError('plugfn_webhook_deliveries', []);
    });
    const adapter = createPlugFnDatabaseAdapter({
      database: { id: 'postgres', update } as any,
    });

    await expect(
      adapter.updateClaimedWebhookDelivery('delivery_1', 'claim_1', { status: 'success' })
    ).resolves.toBeNull();
  });

  it.each([
    ['claimed webhook update', (database: ReturnType<typeof memoryAdapter>) =>
      createPlugFnDatabaseAdapter({ database })
        .updateClaimedWebhookDelivery('delivery_1', 'claim_1', { status: 'success' }), 0],
    ['claimed sync update', (database: ReturnType<typeof memoryAdapter>) =>
      createPlugFnDatabaseAdapter({ database })
        .updateClaimedSyncJob('sync_1', 'claim_1', { fetchedCount: 1 }), 0],
    ['claimed sync checkpoint', (database: ReturnType<typeof memoryAdapter>) =>
      new AdapterRuntimeStorage(database)
        .checkpointClaimedSyncJob('sync_1', 'claim_1', { fetchedCount: 1 }), 2],
  ] as const)('%s recognizes adapter error codes across package copies', async (_name, run, expectedTransactions) => {
    const database = memoryAdapter();
    const foreignNotFound = Object.assign(new Error('claim no longer exists'), { code: 'ADAPTER_NOT_FOUND' });
    const outage = new Error('database unavailable');
    const update = vi.fn<() => Promise<never>>()
      .mockRejectedValueOnce(foreignNotFound)
      .mockRejectedValueOnce(outage);
    vi.spyOn(database, 'update').mockImplementation(update);
    const transact = database.transaction.bind(database);
    const transaction = vi.spyOn(database, 'transaction').mockImplementation(callback =>
      transact(async trx => {
        vi.spyOn(trx, 'update').mockImplementation(update);
        return callback(trx);
      }));

    await expect(run(database)).resolves.toBeNull();
    await expect(run(database)).rejects.toBe(outage);
    expect(update).toHaveBeenCalledTimes(2);
    expect(transaction).toHaveBeenCalledTimes(expectedTransactions);
  });
});

function createWorkflow(): Workflow {
  return {
    id: 'workflow_1',
    userId: 'user_1',
    name: 'Executable workflow',
    status: WorkflowStatus.Draft,
    definition: {
      trigger: { provider: 'github', event: 'issues.opened' },
      steps: [{ id: 'step_1', type: 'action', action: async () => ({ ok: true }) }],
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}
