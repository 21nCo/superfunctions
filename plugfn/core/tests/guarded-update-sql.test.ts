import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { liveSqlCases, openLiveSqlDatabase, type LiveSqlDatabase } from '../../../packages/db/test-support/live-sql.js';
import { getSchema } from '../src/schema.js';
import { createPlugFnDatabaseAdapter, DEFAULT_PLUGFN_STORAGE_MODELS } from '../src/storage/adapters/database.js';
import { updateGuardedRow } from '../src/storage/adapters/guarded-update.js';
import { AdapterRuntimeStorage } from '../src/storage/runtime-storage.js';

const HOUR = 60 * 60 * 1000;
const at = new Date('2026-01-01T10:00:00.000Z');
const long = 40_000;
const requireFromPlugFn = createRequire(import.meta.url);

const delivery = (id: string, over: Record<string, unknown> = {}): any => ({
  id, receiptId: `receipt-${id}`, status: 'pending', attempts: 0, createdAt: at, updatedAt: at, ...over
});
const job = (id: string, over: Record<string, unknown> = {}): any => ({
  id, provider: 'fixture', connectionId: 'test-connection', resource: id, mode: 'full', status: 'queued',
  fetchedCount: 0, persistedCount: 0, skippedCount: 0, createdAt: at, updatedAt: at, ...over
});

const { webhookDeliveries, syncJobs, syncCheckpoints } = DEFAULT_PLUGFN_STORAGE_MODELS;
const schemas = getSchema().schemas
  .filter(({ modelName }) => [webhookDeliveries, syncJobs, syncCheckpoints].includes(modelName))
  .map((table) => {
    // MySQL cannot make primary or unique keys from unbounded TEXT.
    const fields: typeof table.fields = { ...table.fields, id: { ...table.fields.id!, maxLength: 191 } };
    if (table.modelName === syncCheckpoints) {
      fields.connectionId = { ...table.fields.connectionId!, maxLength: 191 };
      fields.resource = { ...table.fields.resource!, maxLength: 191 };
    }
    return { ...table, fields };
  });

for (const entry of liveSqlCases) {
  describe.runIf(entry.available)(`PlugFn on ${entry.name}`, () => {
    let live: LiveSqlDatabase;
    let storage: ReturnType<typeof createPlugFnDatabaseAdapter>;
    const runtime = () => new AdapterRuntimeStorage(storage);

    beforeAll(async () => {
      // The MySQL migration generator leaves this reserved column unquoted.
      const adapters = pathToFileURL(requireFromPlugFn.resolve('@superfunctions/db/adapters')).href;
      const prepareDdl = (ddl: string) => entry.dialect === 'mysql'
        ? ddl.replace(/^(\s*)cursor(?= TEXT)/m, '$1`cursor`')
        : ddl;
      live = await openLiveSqlDatabase(entry, 'plugfn', schemas, prepareDdl, adapters);
      storage = createPlugFnDatabaseAdapter({ database: live.adapter as any });
    }, 90_000);
    afterAll(async () => { await live?.close(); }, 90_000);

    it.each([
      ['pending', {}],
      ['failed', { status: 'failed', nextAttemptAt: at }],
      ['abandoned', { status: 'running', claimToken: 'test-old-claim' }]
    ])('claims one %s webhook delivery once', async (kind, over) => {
      const id = `claim-${kind}`;
      await storage.createWebhookDelivery(delivery(id, over));
      const claim = (worker: string) => storage.claimWebhookDeliveriesForRetry(new Date(), 10, worker);
      const claimed = (await Promise.all([claim('worker-a'), claim('worker-b')])).flat();
      expect(claimed).toMatchObject([{ id, status: 'running', attempts: 1, claimToken: expect.stringMatching(/^worker-[ab]:/) }]);
      expect(await live.db.selectFrom('plugfn_webhook_deliveries').select(['status', 'attempts', 'claim_token']).where('id', '=', id).execute())
        .toEqual([{ status: 'running', attempts: 1, claim_token: claimed[0].claimToken }]);
      expect(await claim('worker-c')).toEqual([]);
    }, long);

    it('settles a claimed webhook delivery once', async () => {
      await storage.createWebhookDelivery(delivery('settle', { status: 'running', claimToken: 'test-claim' }));
      const settle = (status: 'success' | 'failed') => storage.updateClaimedWebhookDelivery('settle', 'test-claim', { status, updatedAt: new Date() });
      const settled = (await Promise.all([settle('success'), settle('failed')])).filter(Boolean);
      expect(settled).toMatchObject([{ id: 'settle', status: expect.stringMatching(/^(success|failed)$/) }]);
      expect(await settle('success')).toBeNull();
      expect(await live.db.selectFrom('plugfn_webhook_deliveries').select('status').where('id', '=', 'settle').execute())
        .toEqual([{ status: settled[0]!.status }]);
    }, long);

    it('returns a settlement shaped like a fresh read', async () => {
      const id = 'settled-shape';
      await storage.createWebhookDelivery(delivery(id, { status: 'running', claimToken: 'test-shape-claim' }));
      const settled = await storage.updateClaimedWebhookDelivery(id, 'test-shape-claim', {
        status: 'failed', claimToken: null as never, updatedAt: at, nextAttemptAt: new Date(at.getTime() + HOUR),
        metadata: { delivery: { tags: ['test-tag'] } },
      });
      expect(settled).toMatchObject({ status: 'failed', claimToken: null, updatedAt: at, metadata: { delivery: { tags: ['test-tag'] } } });
      const [fresh] = await storage.listWebhookDeliveries(`receipt-${id}`);
      expect(settled).toStrictEqual(fresh);
    }, long);

    it.runIf(entry.dialect === 'mysql' || entry.orm === 'prisma')(
      'keeps metadata written concurrently under the same claim', async () => {
        const id = 'concurrent-metadata';
        await storage.createWebhookDelivery(delivery(id, {
          status: 'running', claimToken: 'test-metadata-claim', metadata: { marker: 'before' },
        }));
        const adapter = createPlugFnDatabaseAdapter({
          database: {
            ...live.adapter,
            async updateMany(params) {
              await storage.updateWebhookDelivery(id, { metadata: { marker: 'concurrent' } });
              return live.adapter.updateMany(params);
            },
          } as never,
        });
        await expect(adapter.updateClaimedWebhookDelivery(id, 'test-metadata-claim', {
          status: 'failed', claimToken: undefined, updatedAt: at,
        })).resolves.toMatchObject({ id, status: 'failed', metadata: { marker: 'before' } });
        await expect(storage.listWebhookDeliveries(`receipt-${id}`)).resolves.toMatchObject([
          { id, status: 'failed', claimToken: null, metadata: { marker: 'concurrent' } },
        ]);
      }, long
    );

    it.each([
      ['queued', {}],
      ['abandoned', { status: 'running', claimToken: 'test-old-sync-claim' }]
    ])('claims one %s sync job once', async (kind, over) => {
      const id = `claim-${kind}`;
      await storage.createSyncJob(job(id, over));
      const claimed = (await Promise.all([storage.claimQueuedSyncJobs(10, 'worker-a'), storage.claimQueuedSyncJobs(10, 'worker-b')])).flat();
      expect(claimed).toMatchObject([{ id, status: 'running', claimToken: expect.stringMatching(/^claim_/) }]);
      expect(await live.db.selectFrom('plugfn_sync_jobs').select(['status', 'claim_token']).where('id', '=', id).execute())
        .toEqual([{ status: 'running', claim_token: claimed[0].claimToken }]);
      expect(await storage.claimQueuedSyncJobs(10, 'worker-c')).toEqual([]);
    }, long);

    it('settles a claimed sync job once', async () => {
      await storage.createSyncJob(job('settle', { status: 'running', claimToken: 'test-sync-claim', updatedAt: new Date() }));
      const settle = (status: 'completed' | 'cancelled') => runtime().updateClaimedSyncJob('settle', 'test-sync-claim', { status } as any);
      const settled = (await Promise.all([settle('completed'), settle('cancelled')])).filter(Boolean);
      expect(settled).toMatchObject([{ id: 'settle', status: expect.stringMatching(/^(completed|cancelled)$/) }]);
      expect(await settle('completed')).toBeNull();
    }, long);

    it('settles a claimed sync job with its checkpoint once', async () => {
      await storage.createSyncJob(job('checkpoint', { status: 'running', claimToken: 'test-checkpoint-claim', updatedAt: new Date() }));
      const settle = (cursor: string, fetchedCount: number) => runtime().checkpointClaimedSyncJob('checkpoint', 'test-checkpoint-claim', {
        status: 'completed', cursor, fetchedCount,
      }, {
        provider: 'fixture', connectionId: 'test-connection', resource: 'checkpoint', checkpoint: { cursor }
      });
      const settled = (await Promise.all([settle('a', 3), settle('b', 7)])).filter(Boolean);
      expect(settled).toMatchObject([{ id: 'checkpoint', status: 'completed' }]);
      await expect(storage.getSyncJob('checkpoint')).resolves.toMatchObject({
        status: 'completed', cursor: settled[0]!.cursor, fetchedCount: settled[0]!.fetchedCount,
      });
      expect(await storage.getSyncCheckpoint('test-connection', 'checkpoint')).toMatchObject({ checkpoint: { cursor: settled[0]!.cursor } });
      expect(await settle('c', 9)).toBeNull();
      await expect(runtime().upsertSyncCheckpoint({
        provider: 'fixture', connectionId: 'test-connection', resource: 'checkpoint', checkpoint: { cursor: 'final' },
      })).resolves.toMatchObject({ checkpoint: { cursor: 'final' } });
    }, long);

    it('preserves both jobs when two workers insert the first checkpoint', async () => {
      const resource = 'first-checkpoint';
      const workers = [{ id: 'first-a', fetchedCount: 3 }, { id: 'first-b', fetchedCount: 7 }];
      for (const { id } of workers) {
        await storage.createSyncJob(job(id, { resource, status: 'running', claimToken: `test-claim-${id}` }));
      }
      let arrivals = 0;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => { release = resolve; });
      const insertedCursors: string[] = [];
      const sync = new AdapterRuntimeStorage({
        ...live.adapter,
        transaction: (callback) => live.adapter.transaction((trx) => callback({
          ...trx,
          async findOne(params) {
            const row = await trx.findOne<any>(params);
            if (params.model === syncCheckpoints && !row) {
              if (++arrivals === workers.length) release();
              await ready;
            }
            return row;
          },
          async create<T>(params: Parameters<typeof trx.create>[0]) {
            const row = await trx.create<T>(params);
            if (params.model === syncCheckpoints) insertedCursors.push(params.data.checkpoint.cursor);
            return row;
          },
        })),
      } as typeof live.adapter);

      const writes = await Promise.all(workers.map(({ id, fetchedCount }) =>
        sync.checkpointClaimedSyncJob(id, `test-claim-${id}`, { status: 'completed', cursor: id, fetchedCount }, {
          provider: 'fixture', connectionId: 'test-connection', resource, checkpoint: { cursor: id },
        })));
      expect(arrivals).toBe(2);
      expect(writes).toMatchObject(workers.map((worker) => ({ ...worker, status: 'completed' })));
      for (const worker of workers) {
        await expect(storage.getSyncJob(worker.id)).resolves.toMatchObject({ ...worker, status: 'completed' });
      }
      const checkpoints = await live.db.selectFrom('plugfn_sync_checkpoints').select('id').where('resource', '=', resource).execute();
      expect(checkpoints).toHaveLength(1);
      expect(insertedCursors).toHaveLength(1);
      const retryingWorker = workers.find(({ id }) => id !== insertedCursors[0]);
      const row = await storage.getSyncCheckpoint('test-connection', resource);
      expect(row?.checkpoint).toEqual({ cursor: retryingWorker!.id });
    }, long);

    it.runIf(entry.dialect === 'mysql' || entry.orm === 'prisma')(
      'rolls back a terminal write when the adapter cannot confirm its count', async () => {
        const id = 'uncertain-checkpoint';
        await storage.createSyncJob(job(id, { status: 'running', claimToken: 'test-uncertain-claim' }));
        const sync = new AdapterRuntimeStorage({
          ...live.adapter,
          transaction: (callback) => live.adapter.transaction((trx) => callback({
            ...trx,
            async updateMany(params) {
              expect(await trx.updateMany(params)).toBe(1);
              return Number.NaN;
            },
          })),
        } as typeof live.adapter);

        await expect(sync.checkpointClaimedSyncJob(id, 'test-uncertain-claim', { status: 'completed' }, {
          provider: 'fixture', connectionId: 'test-connection', resource: id, checkpoint: { cursor: 'test-cursor' },
        })).resolves.toBeNull();
        await expect(storage.getSyncJob(id)).resolves.toMatchObject({
          id, status: 'running', claimToken: 'test-uncertain-claim',
        });
        await expect(storage.getSyncCheckpoint('test-connection', id)).resolves.toBeNull();
      }, long
    );

    it.runIf(entry.orm === 'prisma').each(['completed', 'failed'] as const)(
      'rolls back a failed checkpoint and can still mark the job %s with the same claim', async (status) => {
        const id = `prisma-checkpoint-${status}`;
        const claim = `test-claim-${id}`;
        await storage.createSyncJob(job(id, { status: 'running', claimToken: claim, updatedAt: new Date() }));
        const withAttempt = vi.fn();
        const sync = new AdapterRuntimeStorage({
          ...live.adapter,
          transaction: (callback) => live.adapter.transaction((trx) => callback({
            ...trx,
            async create(params) {
              const saved = await trx.create(params);
              if (params.model !== syncCheckpoints) return saved;
              withAttempt(saved);
              // Force a real checkpoint error after the insert, inside the same transaction.
              return trx.upsert({
                model: params.model,
                where: [{ field: 'connectionId', operator: 'eq', value: params.data.connectionId }],
                create: params.data,
                update: params.data,
              });
            },
          })),
        } as typeof live.adapter);

        await expect(sync.checkpointClaimedSyncJob(id, claim, { status: 'completed' }, {
          provider: 'fixture', connectionId: 'test-connection', resource: id, checkpoint: { cursor: 'test-cursor' },
        })).rejects.toMatchObject({ name: 'PrismaClientValidationError' });

        expect(withAttempt).toHaveBeenCalledWith(expect.objectContaining({
          connectionId: 'test-connection', resource: id, checkpoint: { cursor: 'test-cursor' },
        }));
        expect(await storage.getSyncJob(id)).toMatchObject({ id, status: 'running', claimToken: claim });
        expect(await storage.getSyncCheckpoint('test-connection', id)).toBeNull();
        const settled = status === 'completed'
          ? await sync.completeSyncJob(id, {}, claim)
          : await sync.failSyncJob(id, 'test-sync-error', claim);
        expect(settled).toMatchObject({ id, status });
        expect(await storage.getSyncJob(id)).toMatchObject({ id, status });
      }, long
    );

    it('keeps a claim that is renewed twice within one second', async () => {
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      await storage.createSyncJob(job('renew', { status: 'running', claimToken: 'test-renew-claim' }));
      await storage.createWebhookDelivery(delivery('renew', { status: 'running', claimToken: 'test-renew-claim' }));
      for (const attempt of ['first', 'second']) {
        expect(await storage.updateClaimedSyncJob('renew', 'test-renew-claim', { status: 'running', updatedAt: now }), attempt)
          .toMatchObject({ id: 'renew', updatedAt: now });
        expect(await storage.updateClaimedWebhookDelivery('renew', 'test-renew-claim', { updatedAt: now }), attempt)
          .toMatchObject({ id: 'renew', updatedAt: now });
      }
      // checkpointClaimedSyncJob sets the time itself; three calls in a row share a second.
      for (let renewal = 0; renewal < 3; renewal += 1) {
        expect(await runtime().checkpointClaimedSyncJob('renew', 'test-renew-claim', { fetchedCount: 5 })).toMatchObject({ id: 'renew', fetchedCount: 5 });
      }
    }, long);

    it('answers that the claim is lost when another worker holds it', async () => {
      const now = new Date();
      await storage.createSyncJob(job('lost', { status: 'running', claimToken: 'test-new-claim', updatedAt: now }));
      await storage.createWebhookDelivery(delivery('lost', { status: 'running', claimToken: 'test-new-claim', updatedAt: now }));
      expect(await storage.updateClaimedSyncJob('lost', 'test-lost-claim', { updatedAt: now })).toBeNull();
      expect(await runtime().checkpointClaimedSyncJob('lost', 'test-lost-claim', { fetchedCount: 5 })).toBeNull();
      expect(await storage.updateClaimedWebhookDelivery('lost', 'test-lost-claim', { updatedAt: now })).toBeNull();
    }, long);
  });
}

describe('updateGuardedRow', () => {
  const readBack = [{ field: 'id', operator: 'eq' as const, value: 'row' }];
  const guard = (field: string, value: unknown, operator: 'eq' | 'lte' = 'eq') => [...readBack, { field, operator, value }];
  const fake = (returning: boolean | undefined, count: unknown = 1) => {
    const calls: string[] = [];
    const answer = (name: string, value: unknown) => async () => { calls.push(name); return value; };
    const database: any = {
      ...(returning === undefined ? {} : { capabilities: { operations: { returning } } }),
      update: answer('update', { id: 'row' }), updateMany: answer('updateMany', count), findOne: answer('findOne', { id: 'row' })
    };
    return { calls, run: (where: any[], data: Record<string, unknown>) => updateGuardedRow(database, { model: 'rows', where, data }) };
  };

  it.each([
    ['an adapter that says nothing', undefined],
    ['an adapter with RETURNING', true]
  ])('writes with one update() on %s', async (_name, returning) => {
    const { calls, run } = fake(returning);
    await expect(run(guard('status', 'running'), { status: 'done' })).resolves.toEqual({ id: 'row' });
    expect(calls).toEqual(['update']);
  });

  it('keeps guarded update() when an adapter refuses batch writes', async () => {
    const row = { id: 'row' };
    const updateMany = vi.fn();
    const database = {
      capabilities: { operations: { returning: false, batch: false } },
      update: vi.fn().mockResolvedValue(row),
      updateMany,
      findOne: vi.fn(),
    };
    await expect(updateGuardedRow(database as never, {
      model: 'rows', where: guard('status', 'running'), data: { status: 'done' },
    })).resolves.toEqual(row);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['no guard field is written', guard('status', 'running'), { note: 'x' }],
    ['a guard field is undefined in the data', guard('status', 'running'), { status: undefined }],
    ['a guard field is written with its own value', guard('status', 'running'), { status: 'running' }],
    ['a guard date is written with the same time', guard('updatedAt', new Date(at)), { updatedAt: new Date(at) }]
  ])('keeps update() without RETURNING when %s', async (_name, where, data) => {
    const { calls, run } = fake(false);
    await run(where, data);
    expect(calls).toEqual(['update']);
  });

  it.each([
    ['a guard field gets another value', guard('status', 'running'), { status: 'done' }],
    ['a guard field is cleared', guard('claimToken', 'test-claim'), { claimToken: null }],
    ['a guard date gets another time', guard('updatedAt', at), { updatedAt: new Date(at.getTime() + HOUR) }],
    ['the operator of a written guard field is not "equals"', guard('updatedAt', at, 'lte'), { updatedAt: at }]
  ])('goes by the count without RETURNING when %s', async (_name, where, data) => {
    const { calls, run } = fake(false);
    await expect(run(where, data)).resolves.toEqual({ id: 'row', ...data });
    expect(calls).toEqual(['findOne', 'updateMany']);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, '1'])('does not take a count of %s for a write', async (count) => {
    const { calls, run } = fake(false, count);
    await expect(run(guard('status', 'running'), { status: 'done' })).resolves.toBeNull();
    expect(calls).toEqual(['findOne', 'updateMany']);
  });
});
