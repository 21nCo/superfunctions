import { expect, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { MemoryQueueAdapter } from '@superfunctions/queue';
import { createBillFn, createBillFnReconciliationWorker } from '../index.js';
import type {
  BillFnCatalog,
  BillFnConfig,
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnProviderRefundResult,
  BillFnQueuedJob,
  BillFnReconciliationJob,
  BillFnRefund,
  BillFnRefundChargeInput,
  BillFnWebhookReceipt
} from '../types.js';

const catalog: BillFnCatalog = {
  plans: [
    {
      productKey: 'nucleus',
      planKey: 'pro',
      displayName: 'Pro',
      features: { sync: true },
      limits: {},
      prices: [
        {
          priceId: 'price_pro_dodo_month',
          provider: 'dodo',
          providerProductId: 'pdt_pro_month',
          currency: 'USD',
          amount: 1200,
          kind: 'subscription',
          interval: 'month'
        }
      ]
    }
  ]
};

export const SUBJECT = { principalId: 'refund_user' };
export const ADMITTED_AT = '2026-11-30T09:00:00.000Z';
export const REFUND_RECEIPT_LEASE = 15 * 60_000;

export type RefundImpl = (input: BillFnRefundChargeInput) => Promise<BillFnProviderRefundResult>;

export type DbArgs = {
  model: string;
  data?: Record<string, any>;
  where?: Array<{ field: string; value: unknown }>;
  limit?: number;
  orderBy?: unknown;
};

export function releasesReceipt(args: DbArgs) {
  return args.model === 'webhookReceipts' && args.data?.processingJobId === null && !('processedAt' in args.data);
}

export function failsRunRecord(args: DbArgs) {
  return args.model === 'reconciliationJobs' && args.data?.status === 'failed';
}

/** Pause the first matching store call while the test exercises another operation. */
export function pauseStoreCall(
  matches: (args: DbArgs) => boolean,
  next?: (args: DbArgs, found?: unknown) => Promise<void> | void
) {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let paused = false;
  return {
    async hook(args: DbArgs, found?: unknown) {
      if (!paused && matches(args)) {
        paused = true;
        reached.resolve();
        await released.promise;
      }
      await next?.(args, found);
    },
    async around<T>(start: () => Promise<T>, check: () => Promise<void>): Promise<T> {
      const run = start();
      // An early rejection still has to fail the pause assertion.
      const settled = run.catch(() => undefined);
      try {
        await Promise.race([reached.promise, settled]);
        expect(paused).toBe(true);
        await check();
      } finally {
        released.resolve();
        await settled;
      }
      return run;
    }
  };
}

/** Pauses or interrupts the store's refund writes and reads, to place concurrent calls between them. */
interface StoreHooks {
  beforeCreate?: (args: DbArgs) => Promise<void> | void;
  afterCreate?: (args: DbArgs) => Promise<void> | void;
  afterFindOne?: (args: DbArgs, found: unknown) => Promise<void> | void;
  afterFindMany?: (args: DbArgs) => Promise<void> | void;
  beforeUpdateMany?: (args: DbArgs) => Promise<void> | void;
  /** Returns the count the store reports instead of the one it wrote. */
  afterUpdateMany?: (args: DbArgs, written: number) => number | void;
}

function hookedStore(hooks: StoreHooks) {
  const store = memoryAdapter({ debug: false });
  return new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      const method = value.bind(target) as (args: DbArgs) => Promise<unknown>;
      if (property === 'create') {
        return async (args: DbArgs) => {
          await hooks.beforeCreate?.(args);
          const created = await method(args);
          await hooks.afterCreate?.(args);
          return created;
        };
      }
      if (property === 'findOne') {
        return async (args: DbArgs) => {
          const found = await method(args);
          await hooks.afterFindOne?.(args, found);
          return found;
        };
      }
      if (property === 'findMany') {
        return async (args: DbArgs) => {
          const found = await method(args);
          await hooks.afterFindMany?.(args);
          return found;
        };
      }
      if (property === 'updateMany') {
        return async (args: DbArgs) => {
          await hooks.beforeUpdateMany?.(args);
          const written = (await method(args)) as number;
          return hooks.afterUpdateMany?.(args, written) ?? written;
        };
      }
      return method;
    }
  });
}

export const HISTORY_END = 'history-end';

export async function setupRefundTest(subjects = [SUBJECT], config: Partial<BillFnConfig> = {}) {
  const hooks: StoreHooks = {};
  const db = hookedStore(hooks);
  let refundCount = 0;
  const defaultRefund: RefundImpl = async () => ({
    operationStatus: 'applied',
    providerRefundId: `ref_${(refundCount += 1)}`
  });
  const refundCharge = vi.fn<RefundImpl>(defaultRefund);
  let webhookEvents: BillFnParsedWebhookEvent[] = [];
  const history: BillFnParsedWebhookEvent[] = [];
  const provider: BillFnProviderAdapter = {
    provider: 'dodo',
    capabilities: {
      createCheckout: true,
      verifyCheckout: true,
      cancelSubscription: false,
      syncSubscription: false,
      restorePurchases: false,
      webhookIngestion: true,
      refundCharge: true
    },
    async createCheckout(input) {
      return {
        status: 'requires_action',
        checkoutUrl: 'https://billing.example.test/checkout',
        providerCheckoutId: `checkout_${input.checkoutSessionId}`
      };
    },
    async verifyCheckout(input) {
      return {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerSubscriptionId: `sub_${input.billingAccount.id}`,
        providerChargeId: `pay_${input.billingAccount.id}`,
        currentPeriodStart: '2026-11-01T00:00:00.000Z',
        currentPeriodEnd: '2026-12-01T00:00:00.000Z',
        autoRenew: true
      };
    },
    refundCharge,
    async parseWebhook() {
      return webhookEvents;
    },
    async fetchNotificationHistory(input) {
      // One page: a backfill that read it moves its cursor past it.
      return input.cursor === HISTORY_END ? { events: [], nextCursor: HISTORY_END } : { events: history, nextCursor: HISTORY_END };
    }
  };
  // Refunds are admitted at 09:00 unless a test moves the clock; provider events are dated 10:00 by default.
  const billfnConfig: BillFnConfig = { db, catalog, providers: { dodo: provider }, now: () => new Date(ADMITTED_AT), ...config };
  const billfn = createBillFn(billfnConfig);
  const charges: string[] = [];
  for (const subject of subjects) {
    const created = await billfn.createCheckout({ subject, planKey: 'pro', provider: 'dodo', interval: 'month' });
    if (!created.ok) {
      throw new Error('expected a checkout');
    }
    const verified = await billfn.verifyCheckout({ subject, checkoutSessionId: created.data.checkoutSession.checkoutSessionId });
    if (!verified.ok || !verified.data.subscription.providerChargeId) {
      throw new Error('expected a verified checkout');
    }
    charges.push(verified.data.subscription.providerChargeId);
  }
  const refunds = () => db.findMany<BillFnRefund>({ model: 'refunds', where: [], namespace: 'billfn' });
  const deliver = async (events: BillFnParsedWebhookEvent[]) => {
    webhookEvents = events;
    const handled = await billfn.handleWebhook({ provider: 'dodo', headers: new Headers(), rawBody: '{}' });
    expect(handled.ok).toBe(true);
    return handled;
  };
  /** Delivers events the service cannot apply yet; resolves with the error that has the provider deliver them again. */
  const deliverRetried = async (events: BillFnParsedWebhookEvent[]) => {
    webhookEvents = events;
    const handled = await billfn.handleWebhook({ provider: 'dodo', headers: new Headers(), rawBody: '{}' }).catch((error: unknown) => error);
    expect(handled).not.toMatchObject({ ok: true });
    return handled;
  };
  const rows = <T,>(model: string) => db.findMany<T>({ model, where: [], namespace: 'billfn' });
  return { billfn, billfnConfig, db, rows, history, refundCharge, refunds, deliver, deliverRetried, hooks, charge: charges[0]!, charges };
}

export function refundEvent(
  providerEventId: string,
  providerChargeId: string | undefined,
  refund: NonNullable<BillFnParsedWebhookEvent['refund']>,
  occurredAt = '2026-11-30T10:00:00.000Z'
): BillFnParsedWebhookEvent {
  return {
    providerEventId,
    type: `refund.${refund.outcome}`,
    signatureVerified: true,
    occurredAt,
    providerChargeId,
    refund: { occurredAt, ...refund },
    raw: { type: `refund.${refund.outcome}` }
  };
}

export async function setupPartialRefundReceipt(eventId: string, queued = true) {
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
  return { env, queue, worker, track, event, advance: (ms: number) => { time += ms; } };
}

type PartialRefundReceipt = Awaited<ReturnType<typeof setupPartialRefundReceipt>>;

export async function acknowledgeNextDelivery(queue: MemoryQueueAdapter<BillFnQueuedJob>, queueName: string, leaseMs: number) {
  const message = await queue.claim(queueName, { leaseMs });
  if (!message) throw new Error(`Expected a delivery on ${queueName}`);
  await queue.ack(message.id, { attempt: message.attempt });
  return message;
}

export function rejectRead({ hooks }: { hooks: StoreHooks }, model: string, error: Error) {
  const previous = hooks.afterFindOne;
  hooks.afterFindOne = (args) => {
    if (args.model === model) throw error;
  };
  return () => { hooks.afterFindOne = previous; };
}

export function rejectJobWrite(env: PartialRefundReceipt['env'], matches: (args: DbArgs) => boolean) {
  env.hooks.beforeUpdateMany = (args) => {
    if (args.model === 'reconciliationJobs' && matches(args)) throw new Error('test job write unavailable');
  };
}

export function rejectsMarkerWrite(marker: BillFnReconciliationJob['deferredHistoryRetry'] | null) {
  return ({ data }: DbArgs) => data?.deferredHistoryRetry === marker;
}

export async function expectRefundReceiptSettled({ env, event }: PartialRefundReceipt) {
  const receipts = await env.rows<BillFnWebhookReceipt>('webhookReceipts');
  expect(receipts.find(({ providerEventId }) => providerEventId === event.providerEventId)).toMatchObject({
    processedAt: expect.any(String), processingJobId: null
  });
  expect((await env.refunds())[0]?.metadata?.billfnSettlement).toMatchObject({ providerEventId: event.providerEventId });
  expect(env.refundCharge).toHaveBeenCalledTimes(1);
}

export async function settleRefundReceiptAfterLease(
  fixture: PartialRefundReceipt,
  { redeliver = false, backfill = false, runWorker = true, jobId, queuedJob, waitMs = REFUND_RECEIPT_LEASE }: {
    redeliver?: boolean; backfill?: boolean; runWorker?: boolean; jobId?: string; queuedJob?: BillFnQueuedJob; waitMs?: number;
  } = {}
) {
  const { env, event, worker, advance } = fixture;
  env.hooks.afterFindOne = undefined;
  env.hooks.beforeUpdateMany = undefined;
  advance(waitMs);
  if (redeliver) await env.deliver([event]);
  if (backfill) {
    await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'notification-history-backfill', status: 'succeeded' });
  }
  if (runWorker) {
    const expectedId = queuedJob?.jobId ?? jobId;
    const run = queuedJob ? worker.run(queuedJob) : worker.runNext();
    await expect(run).resolves.toMatchObject({ status: 'succeeded', ...(expectedId ? { id: expectedId } : {}) });
  }
  await expectRefundReceiptSettled(fixture);
}
