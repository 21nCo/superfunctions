import { expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { MemoryQueueAdapter } from '@superfunctions/queue';
import { createBillFn, createBillFnReconciliationWorker } from '../index.js';
import type {
  BillFnConfig,
  BillFnQueuedJob,
  BillFnReconciliationJob,
  BillFnSubscription,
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

  return {
    db, queue, now, jobId, receipt,
    advance: (ms: number) => { time += ms; },
    worker: createBillFnReconciliationWorker(config),
    subscription: () => lookup<BillFnSubscription>('subscriptions', 'id', subscriptionId),
    job: (id = jobId) => lookup<BillFnReconciliationJob>('reconciliationJobs', 'id', id),
    async replay() {
      const replayQueue = makeQueue();
      const replayConfig = { ...config, queue: replayQueue };
      const enqueued = await createBillFn(replayConfig).enqueueReconciliationJob({ kind: 'webhook-replay', provider: 'dodo', providerEventId });
      if (!enqueued.ok) throw new Error('expected a replay job');
      return { jobId: enqueued.data.job.id, queue: replayQueue, worker: createBillFnReconciliationWorker(replayConfig) };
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
  await markHistoryRetry(env);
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
  await markHistoryRetry(env);
  await holdReceipt(env, 1);

  await expect(env.worker.runNext()).rejects.toMatchObject(heldReceiptConflict);
  expect(await env.job()).toMatchObject({ status: 'failed', deferredHistoryRetry: 'queued' });
  expect(await env.queue.peek(queueName, 1)).toMatchObject([{ state: 'pending', attempt: 1 }]);
});

it.each([
  { kind: 'webhook-event', limit: 5 },
  { kind: 'webhook-replay', limit: 40 }
] as const)('exhausts a held $kind at its retry limit ($limit)', async ({ kind, limit }) => {
  const env = await setup();
  const { jobId, queue, worker } = kind === 'webhook-replay' ? await env.replay() : env;
  if (kind === 'webhook-replay') {
    // An older version stored caller payloads before reserving the retry keys.
    await env.db.updateMany({
      model: 'reconciliationJobs',
      where: [{ field: 'id', operator: 'eq', value: jobId }],
      data: { payload: { receiptConflicts: 5 } },
      namespace: 'billfn'
    });
  }
  const fail = vi.spyOn(queue, 'fail');

  for (let delivery = 1; delivery <= limit; delivery++) {
    // A new competing attempt claims the receipt as the previous claim expires.
    await holdReceipt(env, delivery);
    await expect(worker.runNext()).rejects.toMatchObject(heldReceiptConflict);
    expect(fail).toHaveBeenLastCalledWith(expect.any(String), delivery < limit
      ? { retryAt: env.now().getTime() + leaseMs, reason: heldReceiptConflict.message, attempt: delivery }
      : { deadLetter: true, reason: heldReceiptConflict.message, attempt: delivery });
    expect(await env.job(jobId)).toMatchObject({
      status: 'failed', attempts: delivery,
      ...(kind === 'webhook-event' ? { payload: { receiptConflicts: delivery } } : {})
    });
    env.advance(leaseMs);
  }

  expect(await env.job(jobId)).toMatchObject({ deferredHistoryRetry: 'exhausted' });
  expect(await env.receipt()).toMatchObject({ processedAt: null });
  expect(await worker.runNext()).toBeNull();
});

async function markHistoryRetry(env: Awaited<ReturnType<typeof setup>>) {
  await env.db.updateMany({
    model: 'reconciliationJobs',
    where: [{ field: 'id', operator: 'eq', value: env.jobId }],
    data: { deferredHistoryRetry: 'queued' },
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
