import { expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { MemoryQueueAdapter } from '@superfunctions/queue';
import { createBillFn, createBillFnReconciliationWorker } from '../index.js';
import type {
  BillFnConfig,
  BillFnQueuedJob,
  BillFnReconciliationJob,
  BillFnSubscription,
  BillFnUnlinkedWebhookEvent,
  BillFnWebhookReceipt
} from '../types.js';

const queueName = 'billfn-reconciliation';
const leaseMs = 15 * 60 * 1000;
const providerEventId = 'evt_receipt_hold';
const providerSubscriptionId = 'sub_receipt_hold';
const heldReceiptConflict = { code: 'BILLFN_CONFLICT', message: 'Webhook receipt is held by another runner' };

async function setup() {
  let time = Date.parse('2026-11-30T09:00:00.000Z');
  const now = () => new Date(time);
  const db = memoryAdapter({ debug: false });
  const makeQueue = () => new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => time });
  const queue = makeQueue();
  const config: BillFnConfig = {
    db,
    queue,
    now,
    catalog: {
      plans: [{
        productKey: 'billing', planKey: 'monthly', displayName: 'Monthly', features: {}, limits: {},
        prices: [{
          priceId: 'monthly-dodo', provider: 'dodo', providerProductId: 'test-monthly',
          currency: 'USD', amount: 1200, kind: 'subscription', interval: 'month'
        }]
      }]
    },
    providers: {
      dodo: {
        provider: 'dodo',
        capabilities: {
          createCheckout: true, verifyCheckout: true, webhookIngestion: true,
          cancelSubscription: false, syncSubscription: false, restorePurchases: false
        },
        async createCheckout() {
          return { status: 'requires_action', checkoutUrl: 'https://billing.example.test/checkout' };
        },
        async verifyCheckout() {
          return { checkoutStatus: 'succeeded', subscriptionStatus: 'active', providerSubscriptionId, autoRenew: true };
        },
        async parseWebhook() {
          return [{
            providerEventId,
            type: 'subscription.cancelled',
            signatureVerified: true,
            raw: {},
            billingState: { checkoutStatus: 'succeeded', subscriptionStatus: 'canceled', providerSubscriptionId, autoRenew: false }
          }];
        }
      }
    }
  };
  const billfn = createBillFn(config);
  const subject = { principalId: 'receipt-hold-user' };
  const checkout = await billfn.createCheckout({ subject, provider: 'dodo', planKey: 'monthly', interval: 'month' });
  if (!checkout.ok) throw new Error('expected a checkout');
  const verified = await billfn.verifyCheckout({ subject, checkoutSessionId: checkout.data.checkoutSession.checkoutSessionId });
  if (!verified.ok) throw new Error('expected an active subscription');
  const subscriptionId = verified.data.subscription.id;
  const accepted = await billfn.handleWebhook({ provider: 'dodo', headers: new Headers(), rawBody: '{}' });
  expect(accepted).toMatchObject({ ok: true, data: { processed: 1 } });
  const lookup = <T,>(model: string, field: string, value: string) =>
    db.findOne<T>({ model, where: [{ field, operator: 'eq', value }], namespace: 'billfn' });
  const receipt = () => lookup<BillFnWebhookReceipt>('webhookReceipts', 'providerEventId', providerEventId);
  const [delivery] = await queue.peek(queueName, 1);
  const jobId = delivery?.payload.jobId;
  if (!jobId) throw new Error('expected a persisted webhook job');
  const replayDelivery = () => {
    const queue = makeQueue();
    const replayConfig = { ...config, queue };
    return { queue, billfn: createBillFn(replayConfig), worker: createBillFnReconciliationWorker(replayConfig) };
  };

  return {
    db, queue, now, jobId, receipt,
    advance: (ms: number) => { time += ms; },
    worker: createBillFnReconciliationWorker(config),
    subscription: () => lookup<BillFnSubscription>('subscriptions', 'id', subscriptionId),
    job: (id = jobId) => lookup<BillFnReconciliationJob>('reconciliationJobs', 'id', id),
    replayJobs: () => db.findMany<BillFnReconciliationJob>({
      model: 'reconciliationJobs',
      where: [{ field: 'kind', operator: 'eq', value: 'webhook-replay' }],
      namespace: 'billfn'
    }),
    replayDelivery,
    async replay() {
      const { billfn, queue, worker } = replayDelivery();
      const enqueued = await billfn.enqueueReconciliationJob({ kind: 'webhook-replay', provider: 'dodo', providerEventId });
      if (!enqueued.ok) throw new Error('expected a replay job');
      return { jobId: enqueued.data.job.id, queue, worker };
    }
  };
}

it('retries an interrupted delivery while its receipt is held, then takes it over at the next delivery', async () => {
  const env = await setup();
  const { db, queue, jobId, receipt, subscription, worker, advance, now } = env;
  const claimed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const renew = queue.extendLease.bind(queue);
  const updateMany = db.updateMany.bind(db);
  let renewed = 0;
  vi.spyOn(queue, 'extendLease').mockImplementation(async (...args) => {
    await renew(...args);
    // The receipt is claimed just after the job and queue leases were last renewed.
    if (++renewed === 2) advance(1);
  });
  const receiptWrites = vi.spyOn(db, 'updateMany').mockImplementation(async (args) => {
    const count = await updateMany(args);
    if (count === 1 && args.model === 'webhookReceipts' && args.data.processingJobId === `${jobId}:attempt:1`) {
      claimed.resolve();
      await resume.promise;
    }
    return count;
  });
  const first = worker.runNext().catch((error: unknown) => error);
  try {
    await Promise.race([
      claimed.promise,
      first.then(() => { throw new Error('first delivery stopped before claiming the receipt'); })
    ]);
    advance(leaseMs - 1);

    await expect(worker.runNext()).rejects.toMatchObject(heldReceiptConflict);
    expect(await env.job()).toMatchObject({ attempts: 2, status: 'failed', payload: { receiptConflicts: 1 } });
    expect(await queue.peek(queueName, 1)).toMatchObject([
      { state: 'pending', attempt: 2, lastError: heldReceiptConflict.message, availableAt: new Date(now().getTime() + leaseMs) }
    ]);
    expect(await receipt()).toMatchObject({ processingJobId: `${jobId}:attempt:1`, processedAt: null });
    expect(await subscription()).toMatchObject({ status: 'active' });

    advance(leaseMs);
    await expect(worker.runNext()).resolves.toMatchObject({ id: jobId, attempts: 3, status: 'succeeded' });
    expect(await receipt()).toMatchObject({ processingJobId: null, processingClaimedAt: null, processedAt: now().toISOString() });
    expect(await subscription()).toMatchObject({ status: 'canceled' });
    expect(await queue.size(queueName)).toBe(0);
    expect(receiptWrites.mock.calls.filter(([args]) => args.model === 'webhookReceipts' && args.data.processedAt)).toHaveLength(1);
  } finally {
    resume.resolve();
    await first;
  }
  expect(await first).toMatchObject({ message: 'Reconciliation job processing lease is no longer active' });
});

it.each([false, true])('acknowledges a superseded event job (already finalized before the first read: %s)', async (alreadyFinalized) => {
  const env = await setup();
  const { db, queue, jobId, worker, advance } = env;
  // Use a queued history retry to distinguish the race from the old unconditional conflict for these jobs.
  await patchJob(env, jobId, { deferredHistoryRetry: 'queued' });
  advance(leaseMs);
  const replay = await env.replay();
  const finalize = async () => {
    await expect(replay.worker.runNext()).resolves.toMatchObject({ id: replay.jobId, status: 'succeeded' });
    expect(await env.subscription()).toMatchObject({ status: 'canceled' });
  };
  if (alreadyFinalized) await finalize();
  const updateMany = db.updateMany.bind(db);
  const writes = vi.spyOn(db, 'updateMany').mockImplementation(async (args) => {
    if (args.model === 'webhookReceipts' && args.data.processingJobId === `${jobId}:attempt:1` &&
        args.where.some((predicate) => predicate.field === 'processingJobId' && predicate.value === jobId)) {
      await finalize();
      advance(1);
    }
    return updateMany(args);
  });
  const processedAt = env.now().toISOString();
  await expect(worker.runNext()).resolves.toMatchObject({ id: jobId, status: 'succeeded' });
  expect(await env.receipt()).toMatchObject({ processedAt, processingJobId: null });
  expect(await queue.size(queueName)).toBe(0);
  const claimWrites = writes.mock.calls.filter(([args]) => args.model === 'webhookReceipts' &&
    args.data.processingJobId === `${jobId}:attempt:1`);
  expect(claimWrites.length > 0).toBe(!alreadyFinalized);
});

it('keeps a queued history retry pending while a receipt claim is live', async () => {
  const env = await setup();
  await patchJob(env, env.jobId, { deferredHistoryRetry: 'queued' });
  await holdReceipt(env, 1);

  await expect(env.worker.runNext()).rejects.toMatchObject(heldReceiptConflict);
  expect(await env.job()).toMatchObject({ status: 'failed', deferredHistoryRetry: 'queued' });
  expect(await env.queue.peek(queueName, 1)).toMatchObject([{ state: 'pending', attempt: 1 }]);
});

it('retries when a refused event claim cannot be checked for supersession', async () => {
  const env = await setup();
  await holdReceipt(env, 1);
  const findOne = env.db.findOne.bind(env.db);
  let receiptReadsById = 0;
  const lookup = vi.spyOn(env.db, 'findOne').mockImplementation((args) => {
    if (args.model === 'webhookReceipts' && args.where.some(({ field }) => field === 'id') && ++receiptReadsById === 2) {
      throw new Error('test receipt read failed');
    }
    return findOne(args);
  });

  await expect(env.worker.runNext()).rejects.toMatchObject(heldReceiptConflict);
  expect(receiptReadsById).toBe(2);
  lookup.mockRestore();
  expect(await env.queue.peek(queueName, 1)).toMatchObject([{ state: 'pending', attempt: 1 }]);
  expect(await env.receipt()).toMatchObject({ processedAt: null });

  env.advance(leaseMs);
  await expect(env.worker.runNext()).resolves.toMatchObject({ id: env.jobId, status: 'succeeded', attempts: 2 });
});

it.each([false, true])('hands a replay without a job ID to one delivery (original ack interrupted: %s)', async (interruptAck) => {
  const env = await setup();
  const { queue, worker } = env.replayDelivery();
  await queue.enqueue(queueName, { type: 'webhook-replay', provider: 'dodo', providerEventId });
  await holdReceipt(env, 1);
  const writes = vi.spyOn(env.db, 'updateMany');

  const ackError = new Error('test acknowledgement interrupted');
  if (interruptAck) vi.spyOn(queue, 'ack').mockRejectedValueOnce(ackError);
  await expect(worker.runNext()).rejects.toMatchObject(interruptAck ? ackError : heldReceiptConflict);
  if (interruptAck) {
    // After the original lease expires, a new worker can see both messages.
    env.advance(leaseMs);
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'webhook-replay', status: 'failed', attempts: 1 });
  }
  const pending = await queue.peek(queueName, 2);
  expect(pending).toMatchObject([{ state: 'pending', attempt: 0, payload: { jobId: expect.any(String) } }]);
  const jobId = pending[0]?.payload.jobId;
  if (!jobId) throw new Error('expected a persisted replay job');
  expect(await env.job(jobId)).toMatchObject({ kind: 'webhook-replay', status: 'failed', attempts: 1 });

  if (!interruptAck) env.advance(leaseMs);
  await expect(worker.runNext()).resolves.toMatchObject({ id: jobId, status: 'succeeded', attempts: 2 });
  expect(await env.receipt()).toMatchObject({ processedAt: env.now().toISOString() });
  expect(await env.subscription()).toMatchObject({ status: 'canceled' });
  expect(await worker.runNext()).toBeNull();
  expect(await env.replayJobs()).toMatchObject([{ id: jobId, attempts: 2 }]);
  expect(writes.mock.calls.filter(([args]) => args.model === 'webhookReceipts' && args.data.processedAt)).toHaveLength(1);
});

it.each([false, true])('recovers a persisted replay when enqueue is interrupted (delivery was written: %s)', async (deliveryWritten) => {
  const env = await setup();
  const { queue, worker } = env.replayDelivery();
  await queue.enqueue(queueName, { type: 'webhook-replay', provider: 'dodo', providerEventId });
  const enqueue = queue.enqueue.bind(queue);
  const enqueueError = new Error('test enqueue interrupted');
  vi.spyOn(queue, 'enqueue').mockImplementationOnce(async (name, payload, options) => {
    // Make the original's retry claimable before the accepted delivery.
    if (deliveryWritten) await enqueue(name, payload, { ...options, delayMs: leaseMs + 1 });
    throw enqueueError;
  });

  await expect(worker.runNext()).rejects.toThrow(enqueueError.message);
  const [job] = await env.replayJobs();
  expect(job).toMatchObject({ status: 'pending', attempts: 0 });

  env.advance(leaseMs);
  await expect(worker.runNext()).resolves.toMatchObject({ id: job?.id, status: 'pending' });
  expect(await queue.peek(queueName, 2)).toMatchObject([{ state: 'pending', payload: { jobId: job?.id } }]);
  env.advance(1);
  await expect(worker.runNext()).resolves.toMatchObject({ id: job?.id, status: 'succeeded' });
  expect(await worker.runNext()).toBeNull();
  expect(await env.replayJobs()).toMatchObject([{ id: job?.id, status: 'succeeded', attempts: 1 }]);
  expect(await env.subscription()).toMatchObject({ status: 'canceled' });
});

it('continues a productive replay bound using the persisted job delivery', async () => {
  const env = await setup();
  const { queue, worker } = env.replayDelivery();
  env.advance(leaseMs); // Let the original event job's receipt claim expire.
  const retainedAt = new Date(env.now().getTime() - 1).toISOString();
  const row: Omit<BillFnUnlinkedWebhookEvent, 'id' | 'providerEventId' | 'event'> = {
    provider: 'dodo',
    providerReference: providerSubscriptionId,
    eventType: 'subscription.active',
    reason: 'billing_account_metadata_missing',
    status: 'unlinked',
    expiresAt: new Date(env.now().getTime() + 2 * leaseMs).toISOString(),
    createdAt: retainedAt,
    updatedAt: retainedAt
  };
  // One more retained event than the per-run replay bound of 500.
  for (let index = 0; index < 501; index++) {
    const id = `evt_retained_${String(index).padStart(3, '0')}`;
    await env.db.create({
      model: 'unlinkedWebhookEvents',
      namespace: 'billfn',
      data: {
        ...row,
        id,
        providerEventId: id,
        event: {
          providerEventId: id,
          type: row.eventType,
          signatureVerified: true,
          billingState: { checkoutStatus: 'succeeded', subscriptionStatus: 'active', providerSubscriptionId }
        }
      }
    });
  }
  await queue.enqueue(queueName, { type: 'webhook-replay', provider: 'dodo', providerEventId });

  await expect(worker.runNext()).rejects.toThrow('reached its bound');
  const [job] = await env.replayJobs();
  expect(job).toMatchObject({ status: 'failed', attempts: 1 });
  expect(await queue.peek(queueName, 3)).toMatchObject([{ state: 'pending', payload: { jobId: job?.id } }]);

  await expect(worker.runNext()).resolves.toMatchObject({ id: job?.id, status: 'succeeded', attempts: 2 });
  expect(await worker.runNext()).toBeNull();
  expect(await env.replayJobs()).toHaveLength(1);
  expect(await env.subscription()).toMatchObject({ status: 'canceled' });
}, 30_000);

it.each([
  { kind: 'webhook-event', limit: 5 },
  { kind: 'webhook-replay', limit: 40 }
] as const)('exhausts a held $kind at its retry limit ($limit)', async ({ kind, limit }) => {
  const env = await setup();
  const { jobId, queue, worker } = kind === 'webhook-replay' ? await env.replay() : env;
  if (kind === 'webhook-replay') {
    // An older version stored caller payloads before reserving the retry keys.
    await patchJob(env, jobId, { payload: { receiptConflicts: 5 } });
  }
  const fail = vi.spyOn(queue, 'fail');

  let runs = 0;
  for (let delivery = 1; delivery <= limit; delivery++) {
    if (kind === 'webhook-replay' && delivery === 6) {
      // A competing runner holds the job after the message has retried five receipt conflicts.
      await patchJob(env, jobId, { status: 'running', updatedAt: env.now().toISOString() });
      await expect(worker.runNext()).rejects.toMatchObject({
        code: 'BILLFN_CONFLICT', message: 'Reconciliation job is already running'
      });
      expect(await queue.peek(queueName, 1)).toMatchObject([{ state: 'pending', attempt: delivery }]);
      env.advance(leaseMs);
      continue;
    }
    // A new competing attempt claims the receipt as the previous claim expires.
    await holdReceipt(env, delivery);
    await expect(worker.runNext()).rejects.toMatchObject(heldReceiptConflict);
    runs += 1;
    expect(fail).toHaveBeenLastCalledWith(expect.any(String), delivery < limit
      ? { retryAt: env.now().getTime() + leaseMs, reason: heldReceiptConflict.message, attempt: delivery }
      : { deadLetter: true, reason: heldReceiptConflict.message, attempt: delivery });
    expect(await env.job(jobId)).toMatchObject({
      status: 'failed', attempts: runs,
      ...(kind === 'webhook-event' ? { payload: { receiptConflicts: delivery } } : {})
    });
    env.advance(leaseMs);
  }

  expect(await env.job(jobId)).toMatchObject({ deferredHistoryRetry: 'exhausted' });
  expect(await env.receipt()).toMatchObject({ processedAt: null });
  expect(await worker.runNext()).toBeNull();
});

async function patchJob(env: Awaited<ReturnType<typeof setup>>, jobId: string, data: Partial<BillFnReconciliationJob>) {
  await env.db.updateMany({
    model: 'reconciliationJobs',
    where: [{ field: 'id', operator: 'eq', value: jobId }],
    data,
    namespace: 'billfn'
  });
}

async function holdReceipt(env: Awaited<ReturnType<typeof setup>>, attempt: number) {
  await env.db.updateMany({
    model: 'webhookReceipts', where: [{ field: 'providerEventId', operator: 'eq', value: providerEventId }],
    data: { processingJobId: `competing-replay:attempt:${attempt}`, processingClaimedAt: env.now().toISOString() },
    namespace: 'billfn'
  });
}
