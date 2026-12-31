import { describe, expect, it, vi } from 'vitest';
import { NotFoundError } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createPlugFnDatabaseAdapter } from '../src/storage/adapters/database.js';
import { AdapterRuntimeStorage } from '../src/storage/runtime-storage.js';
import { WorkflowStatus, type Workflow } from '../src/types/workflow.js';

describe('database workflow storage', () => {
  it.each(['updateClaimedWebhookDelivery', 'updateClaimedSyncJob'] as const)(
    '%s returns its own settlement after another worker settles the same row',
    async (method) => {
      const database = memoryAdapter();
      const storage = createPlugFnDatabaseAdapter({
        database: {
          ...database,
          capabilities: { ...database.capabilities, operations: { ...database.capabilities.operations, returning: false } },
          async updateMany(params) {
            const affected = await database.updateMany(params);
            const where = [{ field: 'id', operator: 'eq' as const, value: 'test-row' }];
            await database.update({ model: params.model, where, data: { status: 'running', claimToken: 'test-worker-b' } });
            await database.update({ model: params.model, where, data: { status: 'success', claimToken: null } });
            return affected;
          },
        },
      });
      const model = method === 'updateClaimedWebhookDelivery' ? storage.models.webhookDeliveries : storage.models.syncJobs;
      await database.create({ model, data: { id: 'test-row', status: 'running', claimToken: 'test-worker-a', workflowScoped: null } });

      await expect(storage[method]('test-row', 'test-worker-a', { status: 'failed', claimToken: null as never }))
        .resolves.toMatchObject({ status: 'failed', claimToken: null });
      await expect(database.findOne({ model, where: [{ field: 'id', operator: 'eq', value: 'test-row' }] }))
        .resolves.toMatchObject({ status: 'success', claimToken: null });
    },
  );

  it.each(['webhook', 'sync'] as const)(
    'refuses a counted %s claim taken over before the read returns',
    async (kind) => {
      const database = memoryAdapter();
      const storage = createPlugFnDatabaseAdapter({
        database: {
          ...database,
          capabilities: { ...database.capabilities, operations: { ...database.capabilities.operations, returning: false } },
          async findOne<T>(params: Parameters<typeof database.findOne>[0]): Promise<T | null> {
            const row = await database.findOne<{ claimToken: string }>(params);
            if (!row) return null;
            // A case-insensitive SQL lookup can return the new token.
            return { ...row, claimToken: row.claimToken.toUpperCase() } as T;
          },
        },
      });
      const model = kind === 'webhook' ? storage.models.webhookDeliveries : storage.models.syncJobs;
      await database.create({ model, data: {
        id: 'test-takeover', status: kind === 'webhook' ? 'pending' : 'queued', attempts: 0,
        workflowScoped: null, createdAt: new Date(0), updatedAt: new Date(0),
      } });

      const claims = kind === 'webhook'
        ? await storage.claimWebhookDeliveriesForRetry(new Date(), 1, 'test-worker')
        : await storage.claimQueuedSyncJobs(1, 'test-worker');
      expect(claims).toEqual([]);
      await expect(database.findOne({ model, where: [{ field: 'id', operator: 'eq', value: 'test-takeover' }] }))
        .resolves.toMatchObject({ status: 'running' });
    },
  );

  it('keeps the settlement result when the counted write clears the claim', async () => {
    const database = memoryAdapter();
    const storage = createPlugFnDatabaseAdapter({
      database: {
        ...database,
        capabilities: { ...database.capabilities, operations: { ...database.capabilities.operations, returning: false } },
      },
    });
    await database.create({
      model: storage.models.webhookDeliveries,
      data: { id: 'test-cleared', status: 'running', claimToken: 'test-worker-a', workflowScoped: null },
    });

    await expect(storage.updateClaimedWebhookDelivery('test-cleared', 'test-worker-a', {
      status: 'failed', claimToken: null as never,
    })).resolves.toMatchObject({ claimToken: null, status: 'failed' });
  });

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

  it.each(['standalone', 'claimed'] as const)('retries a %s checkpoint with the submitted inputs', async (kind) => {
    const database = memoryAdapter();
    const models = createPlugFnDatabaseAdapter({ database }).models;
    const checkpoint = {
      id: 'test-checkpoint', provider: 'fixture', connectionId: 'test-connection', resource: 'test-resource',
      checkpoint: { cursor: 'submitted' }, updatedAt: new Date(),
    };
    const updates = { status: 'completed' as const, fetchedCount: 7, checkpoint: { cursor: 'submitted' } };
    await database.create({ model: models.syncCheckpoints, data: { ...checkpoint, checkpoint: { cursor: 'other-worker' } } });
    await database.create({ model: models.syncJobs, data: { id: 'test-job', status: 'running', claimToken: 'test-claim' } });

    let insertStarted!: () => void;
    const inserting = new Promise<void>((resolve) => { insertStarted = resolve; });
    let releaseInsert!: () => void;
    const released = new Promise<void>((resolve) => { releaseInsert = resolve; });
    let firstLookup = true;
    const simulateCompetingInsert = (adapter: typeof database): typeof database => ({
      ...adapter,
      async findOne<T>(params: Parameters<typeof adapter.findOne>[0]) {
        if (params.model === models.syncCheckpoints && firstLookup) {
          firstLookup = false;
          return null;
        }
        return adapter.findOne<T>(params);
      },
      async create<T>(params: Parameters<typeof adapter.create>[0]) {
        if (params.model !== models.syncCheckpoints) return adapter.create<T>(params);
        insertStarted();
        await released;
        throw new Error('competing checkpoint insert won');
      },
    });
    const storage = createPlugFnDatabaseAdapter({ database: {
      ...simulateCompetingInsert(database),
      transaction: (callback) => database.transaction((tx) => callback(simulateCompetingInsert(tx))),
    } });

    const write = kind === 'standalone' ? storage.upsertSyncCheckpoint(checkpoint)
      : new AdapterRuntimeStorage(storage).checkpointClaimedSyncJob('test-job', 'test-claim', updates, checkpoint);
    const firstResult = await Promise.race([inserting, write]);
    checkpoint.checkpoint.cursor = 'changed';
    updates.fetchedCount = 9;
    updates.checkpoint.cursor = 'changed';
    releaseInsert();
    expect(firstResult).toBeUndefined();
    await write;

    await expect.soft(storage.getSyncCheckpoint(checkpoint.connectionId, checkpoint.resource))
      .resolves.toMatchObject({ checkpoint: { cursor: 'submitted' } });
    if (kind === 'claimed') {
      await expect(storage.getSyncJob('test-job'))
        .resolves.toMatchObject({ status: 'completed', fetchedCount: 7, checkpoint: { cursor: 'submitted' } });
    }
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
