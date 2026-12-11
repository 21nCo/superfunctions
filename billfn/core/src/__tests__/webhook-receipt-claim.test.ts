import { expect, it, vi } from 'vitest';
import { MemoryQueueAdapter } from '@superfunctions/queue';
import { createBillFnReconciliationWorker } from '../index.js';
import type { BillFnQueuedJob, BillFnReconciliationJob, BillFnWebhookReceipt } from '../types.js';
import { ADMITTED_AT, SUBJECT, refundEvent, setupRefundTest, type DbArgs } from './refund-fixture.js';

const queueName = 'billfn-reconciliation';
const receiptLease = 15 * 60_000;
const eventId = 'evt-refund-receipt';
const heldReceipt = { code: 'BILLFN_CONFLICT', retryable: true, message: 'Webhook receipt is held by another runner' };
const cleanupFailed = 'billfn.reconciliation.job.cleanup_failed';

async function setup(queued: boolean) {
  let time = Date.parse(ADMITTED_AT);
  const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => time });
  const track = vi.fn();
  let id = 0;
  const env = await setupRefundTest([SUBJECT], {
    queue: queued ? queue : undefined,
    now: () => new Date(time),
    metrics: { track },
    generateId: (prefix) => `${prefix}-test-${++id}`
  });
  const worker = createBillFnReconciliationWorker(env.billfnConfig);
  await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
  const event = refundEvent(eventId, env.charge, { providerRefundId: 'ref_1', outcome: 'succeeded', amount: 300 });
  const receipt = async () => (await env.rows<BillFnWebhookReceipt>('webhookReceipts'))[0]!;
  const jobs = () => env.rows<BillFnReconciliationJob>('reconciliationJobs');
  return {
    ...env, queue, worker, track, event, receipt, jobs,
    advance: (ms: number) => { time += ms; },
    deliver: () => env.deliver([event]),
    redeliverForError: () => env.deliverRetried([event]),
    async expectSettled() {
      expect(await receipt()).toMatchObject({ processedAt: expect.any(String), processingJobId: null });
      expect((await env.refunds())[0]?.metadata?.billfnSettlement).toMatchObject({ providerEventId: eventId });
      expect(env.refundCharge).toHaveBeenCalledTimes(1);
    }
  };
}

function releasesReceipt(args: DbArgs) {
  return args.model === 'webhookReceipts' && args.data?.processingJobId === null && !('processedAt' in args.data);
}

it.each([true, false])(
  'preserves an enqueue failure through claim cleanup (pending job write also rejects: %s)',
  async (rejectJobWrite) => {
    const env = await setup(true);
    const primary = new Error('test enqueue failed');
    vi.spyOn(env.queue, 'enqueue').mockRejectedValueOnce(primary);
    env.hooks.beforeUpdateMany = (args) => {
      if (releasesReceipt(args) || (rejectJobWrite && args.model === 'reconciliationJobs' && args.data?.status === 'failed')) {
        throw new Error('test cleanup write failed');
      }
    };

    await expect(env.redeliverForError()).resolves.toBe(primary);
    expect(await env.jobs()).toMatchObject([{ status: rejectJobWrite ? 'pending' : 'failed', attempts: 0 }]);
    expect(env.track).toHaveBeenCalledWith(cleanupFailed, expect.objectContaining({ step: 'receipt-release' }));
    if (rejectJobWrite) {
      expect(env.track).toHaveBeenCalledWith(cleanupFailed, expect.objectContaining({ step: 'run-record' }));
    }
    await expect(env.redeliverForError()).resolves.toMatchObject(heldReceipt);
    expect(await env.receipt()).toMatchObject({ processedAt: null });
    expect(await env.queue.size(queueName)).toBe(0);

    env.hooks.beforeUpdateMany = undefined;
    env.advance(receiptLease);
    await env.deliver();
    await expect(env.worker.runNext()).resolves.toMatchObject({ status: 'succeeded' });
    await env.expectSettled();
  }
);

it('refuses to acknowledge an ended run claim even if a legacy pending job with the same ID is queued', async () => {
  const env = await setup(true);
  await env.deliver();
  const [delivery] = await env.jobs();
  const receipt = await env.receipt();
  const claimId = `${delivery!.id}:attempt:1`;
  const where = (id: string) => [{ field: 'id', operator: 'eq' as const, value: id }];

  // Model an existing collision from before the separator was reserved for run claims.
  const original = await env.queue.claim(queueName, { leaseMs: receiptLease });
  await env.queue.ack(original!.id, { attempt: original!.attempt });
  await env.db.updateMany({
    model: 'reconciliationJobs', namespace: 'billfn', where: where(delivery!.id),
    data: { status: 'failed', attempts: 1 }
  });
  await env.queue.enqueue(queueName, { ...original!.payload, jobId: claimId }, { delayMs: 2 * receiptLease });
  await env.db.create({
    model: 'reconciliationJobs', namespace: 'billfn', data: { ...delivery!, id: claimId }
  });
  await env.db.updateMany({
    model: 'webhookReceipts', namespace: 'billfn', where: where(receipt.id),
    data: { processingJobId: claimId }
  });

  await expect(env.redeliverForError()).resolves.toMatchObject(heldReceipt);
  expect(await env.receipt()).toMatchObject({ processingJobId: claimId, processedAt: null });
  env.advance(receiptLease);
  await env.deliver();
  await expect(env.worker.runNext()).resolves.toMatchObject({ status: 'succeeded' });
  await env.expectSettled();
});

it.each([false, true])('uses the original history receipt conflict when release fails (run record also rejects: %s)', async (rejectRunWrite) => {
  const env = await setup(true);
  env.history.push(env.event);
  await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
  env.hooks.beforeUpdateMany = (args) => {
    if (releasesReceipt(args) || (rejectRunWrite && args.model === 'reconciliationJobs' && args.data?.status === 'failed')) {
      throw new Error('test cleanup write failed');
    }
    if (args.model === 'webhookReceipts' && args.data?.processedAt) {
      args.where = args.where?.map((clause) => clause.field === 'id' ? { ...clause, value: 'test-missing-receipt' } : clause);
    }
  };

  await expect(env.worker.runNext()).rejects.toMatchObject({
    code: 'BILLFN_CONFLICT', retryable: true, message: 'Notification history receipt claim changed before processing completed'
  });
  expect(env.track).toHaveBeenCalledWith(cleanupFailed, expect.objectContaining({ step: 'receipt-release' }));
  if (rejectRunWrite) {
    expect(env.track).toHaveBeenCalledWith(cleanupFailed, expect.objectContaining({ step: 'run-record' }));
  }
  expect(await env.queue.peek(queueName, 1)).toMatchObject([{ state: 'pending', attempt: 1 }]);
  expect(await env.receipt()).toMatchObject({ processedAt: null });

  env.hooks.beforeUpdateMany = undefined;
  env.advance(receiptLease);
  await expect(env.worker.runNext()).resolves.toMatchObject({ status: 'succeeded' });
  await env.expectSettled();
});

it('preserves the inline run error with no queue and retries until the receipt lease can be taken again', async () => {
  const env = await setup(false);
  const primary = new Error('test refund lookup failed');
  env.hooks.afterFindOne = (args) => {
    if (args.model === 'refundLedgers') throw primary;
  };
  env.hooks.beforeUpdateMany = (args) => {
    if (releasesReceipt(args)) throw new Error('test receipt release failed');
  };

  await expect(env.redeliverForError()).resolves.toBe(primary);
  expect(env.track).toHaveBeenCalledWith(cleanupFailed, expect.objectContaining({ step: 'receipt-release' }));
  await expect(env.redeliverForError()).resolves.toMatchObject(heldReceipt);
  expect(await env.receipt()).toMatchObject({ processedAt: null });

  env.hooks.afterFindOne = undefined;
  env.hooks.beforeUpdateMany = undefined;
  env.advance(receiptLease);
  await env.deliver();
  await env.expectSettled();
});

it('acknowledges a handed-off queue claim and a processed receipt without scheduling or settling them again', async () => {
  const env = await setup(true);
  await expect(env.deliver()).resolves.toMatchObject({ ok: true, data: { accepted: true, processed: 1 } });
  const duplicate = { ok: true, data: { accepted: true, processed: 0 } };
  await expect(env.deliver()).resolves.toMatchObject(duplicate);
  expect(await env.queue.size(queueName)).toBe(1);

  env.hooks.afterFindOne = (args) => {
    if (args.model === 'reconciliationJobs') throw new Error('test owner lookup failed');
  };
  await expect(env.redeliverForError()).resolves.toMatchObject(heldReceipt);
  env.hooks.afterFindOne = undefined;
  await expect(env.worker.runNext()).resolves.toMatchObject({ status: 'succeeded' });
  await expect(env.deliver()).resolves.toMatchObject(duplicate);
  expect(await env.queue.size(queueName)).toBe(0);
  await env.expectSettled();
});
