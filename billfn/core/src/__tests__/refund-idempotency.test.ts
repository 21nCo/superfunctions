import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { MemoryQueueAdapter } from '@superfunctions/queue';
import { createBillFn, createBillFnError, createBillFnReconciliationWorker } from '../index.js';
import type {
  BillFnCatalog,
  BillFnConfig,
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnProviderOperationResult,
  BillFnQueuedJob,
  BillFnRefund,
  BillFnRefundChargeInput,
  BillFnSubscription
} from '../types.js';

// BF-06: refund idempotency keys, the repeated full refund guard and settlement by provider refund events.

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

const SUBJECT = { principalId: 'refund_user' };

type RefundImpl = (input: BillFnRefundChargeInput) => Promise<BillFnProviderOperationResult>;

type DbArgs = { model: string; data?: Record<string, any>; where?: Array<{ field: string; value: unknown }> };

/** Pauses or interrupts the store's refund writes and reads, to place concurrent calls between them. */
interface StoreHooks {
  beforeCreate?: (args: DbArgs) => Promise<void> | void;
  afterCreate?: (args: DbArgs) => Promise<void> | void;
  afterFindOne?: (args: DbArgs, found: unknown) => Promise<void> | void;
  afterFindMany?: (args: DbArgs) => Promise<void> | void;
  beforeUpdateMany?: (args: DbArgs) => Promise<void> | void;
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
          return method(args);
        };
      }
      return method;
    }
  });
}

async function setup(subjects = [SUBJECT], config: Partial<BillFnConfig> = {}) {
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
    async fetchNotificationHistory() {
      return { events: history };
    }
  };
  const billfnConfig: BillFnConfig = { db, catalog, providers: { dodo: provider }, ...config };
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

function unknownOutcome() {
  return createBillFnError({
    code: 'BILLFN_PROVIDER_ERROR',
    message: 'Dodo did not answer before the deadline; whether the change was applied is unknown',
    retryable: false
  });
}

/** A provider answer the test releases when it chooses. */
function heldAnswer(env: { refundCharge: ReturnType<typeof vi.fn<RefundImpl>> }) {
  let answer!: (result: BillFnProviderOperationResult) => void;
  env.refundCharge.mockImplementationOnce(
    () => new Promise<BillFnProviderOperationResult>((resolve) => {
      answer = resolve;
    })
  );
  return (result: BillFnProviderOperationResult) => answer(result);
}

function refused() {
  return createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'refused', details: { refundDispatch: 'refused' } });
}

function refundEvent(
  providerEventId: string,
  providerChargeId: string,
  refund: NonNullable<BillFnParsedWebhookEvent['refund']>,
  occurredAt = '2026-11-30T10:00:00.000Z'
): BillFnParsedWebhookEvent {
  return {
    providerEventId,
    type: `refund.${refund.outcome}`,
    signatureVerified: true,
    occurredAt,
    providerChargeId,
    refund,
    raw: { type: `refund.${refund.outcome}` }
  };
}

describe('refund idempotency keys', () => {
  it('sends one refund for two concurrent calls with one key and answers both with the same refund', async () => {
    const env = await setup();
    let answer!: (result: BillFnProviderOperationResult) => void;
    env.refundCharge.mockImplementationOnce(
      () => new Promise<BillFnProviderOperationResult>((resolve) => {
        answer = resolve;
      })
    );

    const first = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'order-42-refund' });
    const second = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'order-42-refund' });
    const secondResult = await second;
    answer({ operationStatus: 'applied', providerRefundId: 'ref_once' });
    const firstResult = await first;

    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(firstResult.ok && secondResult.ok).toBe(true);
    if (!firstResult.ok || !secondResult.ok) {
      throw new Error('expected both calls to answer');
    }
    expect(secondResult.data.refund.id).toBe(firstResult.data.refund.id);
    // The second call answered while the dispatch was in flight.
    expect(secondResult.data.refund.status).toBe('pending');
    expect(secondResult.data.operationStatus).toBe('unknown');
    expect(firstResult.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_once', idempotencyKey: 'order-42-refund' });

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'order-42-refund' });
    expect(retried.ok && retried.data.refund).toMatchObject({ id: firstResult.data.refund.id, status: 'succeeded' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await env.refunds()).toHaveLength(1);
  });

  it('answers a retry after an unknown outcome with the pending refund and refuses the key for another amount', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());

    await expect(
      env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500, idempotencyKey: 'retry-key' })
    ).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    const [stored] = await env.refunds();
    expect(stored).toMatchObject({ status: 'pending', operationStatus: 'unknown', amount: 500, idempotencyKey: 'retry-key' });

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500, idempotencyKey: 'retry-key' });
    expect(retried.ok && retried.data.refund).toMatchObject({ id: stored!.id, status: 'pending', operationStatus: 'unknown' });
    expect(retried.ok && retried.data.operationStatus).toBe('unknown');

    for (const changed of [
      { mode: 'custom' as const, amount: 600 },
      { mode: 'full' as const },
      { mode: 'custom' as const, amount: 500, providerChargeId: 'pay_other' }
    ]) {
      await expect(
        env.billfn.refundCharge({ subject: SUBJECT, ...changed, idempotencyKey: 'retry-key' })
      ).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', details: { reason: 'idempotency_key_reused' } });
    }
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await env.refunds()).toHaveLength(1);
  });

  it('marks a refund failed when the provider refuses it before accepting, and its key answers that refund', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(
      createBillFnError({
        code: 'BILLFN_PROVIDER_ERROR',
        message: 'Dodo request failed with status 422',
        details: { status: 422, refundDispatch: 'refused' }
      })
    );

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'refused-key' })).rejects.toMatchObject({
      code: 'BILLFN_PROVIDER_ERROR'
    });
    const [stored] = await env.refunds();
    expect(stored).toMatchObject({
      status: 'failed',
      metadata: {
        dispatchError: { code: 'BILLFN_PROVIDER_ERROR', message: 'Dodo request failed with status 422', refundDispatch: 'refused' }
      }
    });

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'refused-key' });
    expect(retried.ok && retried.data.refund).toMatchObject({ id: stored!.id, status: 'failed' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    // A failed refund does not hold the charge: a new key refunds it.
    const fresh = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'second-try' });
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('scopes a key to its billing account', async () => {
    const other = { principalId: 'other_user' };
    const env = await setup([SUBJECT, other]);

    const mine = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'shared-key' });
    const theirs = await env.billfn.refundCharge({ subject: other, idempotencyKey: 'shared-key' });

    expect(mine.ok && theirs.ok).toBe(true);
    if (!mine.ok || !theirs.ok) {
      throw new Error('expected two refunds');
    }
    expect(theirs.data.refund.id).not.toBe(mine.data.refund.id);
    expect(theirs.data.refund.providerChargeId).toBe(env.charges[1]);
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['empty', ''],
    ['longer than 200 characters', 'k'.repeat(201)],
    ['non-ASCII', 'remboursé'],
    ['a control character', 'line\nbreak'],
    ['not a string', 42]
  ])('refuses a key that is %s before anything is written', async (_name, idempotencyKey) => {
    const env = await setup();

    await expect(
      env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: idempotencyKey as string })
    ).rejects.toMatchObject({ code: 'BILLFN_VALIDATION_ERROR' });
    expect(env.refundCharge).not.toHaveBeenCalled();
    expect(await env.refunds()).toHaveLength(0);
  });

  it('accepts a 200-character key', async () => {
    const env = await setup();

    const refunded = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: '~'.repeat(200) });

    expect(refunded.ok && refunded.data.refund.idempotencyKey).toBe('~'.repeat(200));
  });

  it('creates a new refund for every call without a key', async () => {
    const env = await setup();

    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });

    expect(env.refundCharge).toHaveBeenCalledTimes(2);
    const stored = await env.refunds();
    expect(stored).toHaveLength(2);
    expect(stored.every((refund) => refund.status === 'succeeded' && refund.idempotencyKey === undefined)).toBe(true);
  });
});

describe('repeated full refunds', () => {
  it('refuses a second full refund of a refunded charge with 409 and no provider call', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'again' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'full' })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });

    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await env.refunds()).toHaveLength(1);
  });

  it('refuses a full refund while a full refund of the charge is pending', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });

    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('dispatches partial refunds within the balance and refuses a full refund once they add up to the charge', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => ({
      operationStatus: 'applied',
      providerRefundId: `ref_partial_${input.amount}`,
      chargeAmount: 1200
    }));

    const first = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500 });
    const second = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 400 });
    expect(first.ok && second.ok).toBe(true);
    expect(first.ok && first.data.refund.chargeAmount).toBe(1200);
    expect(env.refundCharge).toHaveBeenCalledTimes(2);

    // 900 of 1200 refunded: a full refund of the rest is still sent.
    env.refundCharge.mockRejectedValueOnce(refused());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    expect(env.refundCharge).toHaveBeenCalledTimes(3);

    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    expect(env.refundCharge).toHaveBeenCalledTimes(4);
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'partial_refunds_cover_charge' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(4);
  });

  it('sends exactly one of two concurrent full refunds with different keys and refuses the other', async () => {
    const env = await setup();

    const results = await Promise.allSettled([
      env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'tab-1' }),
      env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'tab-2' })
    ]);

    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const [rejected] = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected?.reason).toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'succeeded', mode: 'full' })]);
  });

  it('sends one full refund when another passed its check and reaches the charge claim after it was taken', async () => {
    const env = await setup();
    let first: Promise<unknown> | undefined;
    env.hooks.beforeCreate = async (args) => {
      if (args.model === 'refundClaims' && !first) {
        // This call passed its check of the charge's refunds; another full refund claims, writes and sends first.
        env.hooks.beforeCreate = undefined;
        first = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'first-tab' });
        await first;
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'late-tab' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await env.refunds()).toEqual([expect.objectContaining({ idempotencyKey: 'first-tab', status: 'succeeded' })]);
  });

  it('refuses a full refund while another holds the charge claim before writing its refund', async () => {
    const env = await setup();
    let second: Promise<unknown> | undefined;
    env.hooks.beforeCreate = async (args) => {
      if (args.model === 'refunds' && args.data?.idempotencyKey === 'holder' && !second) {
        second = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'waiting' }).catch((error: unknown) => error);
        await second;
      }
    };

    const held = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'holder' });
    expect(held.ok && held.data.refund.status).toBe('succeeded');
    expect(await second).toMatchObject({ code: 'BILLFN_CONFLICT', retryable: true, details: { reason: 'full_refund_in_progress' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('frees the charge claim of a refund that was never written once the claim is stale', async () => {
    let now = Date.parse('2026-11-30T09:00:00.000Z');
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    env.hooks.beforeCreate = (args) => {
      if (args.model === 'refunds' && args.data?.idempotencyKey === 'stalled') {
        throw new Error('worker stopped after claiming the charge');
      }
    };
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'stalled' })).rejects.toThrow('worker stopped');
    env.hooks.beforeCreate = undefined;
    expect(await env.refunds()).toEqual([]);

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'other-tab' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: true,
      details: { reason: 'full_refund_in_progress' }
    });
    expect(env.refundCharge).not.toHaveBeenCalled();

    now += 61_000;
    const refunded = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'other-tab' });
    expect(refunded.ok && refunded.data.refund).toMatchObject({ status: 'succeeded', idempotencyKey: 'other-tab' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('does not send a full refund whose stale claim another full refund took over before its row was written', async () => {
    let now = Date.parse('2026-11-30T09:00:00.000Z');
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    let takeover: Promise<unknown> | undefined;
    env.hooks.beforeCreate = async (args) => {
      if (args.model === 'refunds' && args.data?.idempotencyKey === 'stalled' && !takeover) {
        // This call holds the claim and stalls past its staleness; another full refund takes it over and is sent.
        now += 61_000;
        takeover = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'takeover' });
        await takeover;
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'stalled' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: true,
      details: { reason: 'full_refund_claim_lost' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    const rows = await env.refunds();
    expect(rows.find((row) => row.idempotencyKey === 'takeover')).toMatchObject({ status: 'succeeded' });
    expect(rows.find((row) => row.idempotencyKey === 'stalled')).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: { refundDispatch: 'not_sent' } }
    });
  });

  it('gives the claim back when its holder settles as a full refund while another full refund takes it over', async () => {
    const env = await setup();
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'requires_action' });
    const asked = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'asked' });
    expect(asked.ok && asked.data.refund.status).toBe('requires_action');
    env.hooks.beforeUpdateMany = async (args) => {
      if (args.model === 'refundClaims') {
        // The holder was read as left to the customer; its refund settles before the claim moves.
        env.hooks.beforeUpdateMany = undefined;
        await env.deliver([refundEvent('evt_whole', env.charge, { outcome: 'succeeded' })]);
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'late' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    const [held] = await env.refunds();
    expect(await env.rows<{ refundId: string }>('refundClaims')).toEqual([expect.objectContaining({ refundId: held!.id })]);
    expect(held).toMatchObject({ idempotencyKey: 'asked', status: 'succeeded' });
  });

  it.each([
    ['releases', false],
    ['cannot release', true]
  ])(
    'frees a charge whose full refund %s its claim after its key named a full refund of another charge',
    async (_label, releaseFails) => {
      const env = await setup();
      const renewal = 'pay_renewal_charge';
      const setCharge = (providerChargeId: string) =>
        env.db.updateMany({ model: 'subscriptions', where: [], data: { providerChargeId }, namespace: 'billfn' });
      await setCharge(renewal);
      env.hooks.beforeCreate = async (args) => {
        if (args.model === 'refunds' && args.data?.providerChargeId === renewal) {
          // This call claimed the renewal charge; a call with its key for the first charge writes and sends first.
          env.hooks.beforeCreate = undefined;
          await setCharge(env.charge);
          const first = await env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: env.charge, idempotencyKey: 'shared' });
          expect(first.ok && first.data.refund.status).toBe('succeeded');
          await setCharge(renewal);
          if (releaseFails) {
            env.hooks.afterFindOne = (read) => {
              if (read.model === 'refundClaims') {
                env.hooks.afterFindOne = undefined;
                throw new Error('claim store unavailable');
              }
            };
          }
        }
      };

      await expect(
        env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: renewal, idempotencyKey: 'shared' })
      ).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
      expect(env.refundCharge).toHaveBeenCalledTimes(1);
      const [stored] = await env.refunds();
      const claims = await env.rows<{ refundId: string; providerChargeId: string }>('refundClaims');
      expect(claims.filter((claim) => claim.providerChargeId === renewal)).toHaveLength(releaseFails ? 1 : 0);
      expect(claims.find((claim) => claim.providerChargeId === env.charge)).toMatchObject({ refundId: stored!.id });

      const renewed = await env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: renewal, idempotencyKey: 'fresh' });
      expect(renewed.ok && renewed.data.refund).toMatchObject({ status: 'succeeded', providerChargeId: renewal });
      expect(env.refundCharge).toHaveBeenCalledTimes(2);
    }
  );

  it('marks a full refund failed and not sent when confirming its claim fails, freeing the charge', async () => {
    const env = await setup();
    env.hooks.afterFindOne = (args) => {
      if (args.model === 'refundClaims') {
        env.hooks.afterFindOne = undefined;
        throw new Error('claim store unavailable');
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'confirm-fails' })).rejects.toThrow(
      'claim store unavailable'
    );
    expect(env.refundCharge).not.toHaveBeenCalled();
    expect(await env.refunds()).toEqual([
      expect.objectContaining({ status: 'failed', metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) } })
    ]);

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'after-failure' });
    expect(retried.ok && retried.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('does not send a full refund that took the claim from a failed refund the provider then settles as succeeded', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(
      createBillFnError({
        code: 'BILLFN_PROVIDER_ERROR',
        message: 'refused',
        details: { refundDispatch: 'refused', providerRefundId: 'ref_former' }
      })
    );
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'former' })).rejects.toMatchObject({
      code: 'BILLFN_PROVIDER_ERROR'
    });
    env.hooks.beforeCreate = async (args) => {
      if (args.model === 'refunds' && args.data?.idempotencyKey === 'takeover') {
        // The takeover moved the claim and read the former holder as failed; the provider now settles it succeeded.
        env.hooks.beforeCreate = undefined;
        await env.deliver([refundEvent('evt_former_ok', env.charge, { outcome: 'succeeded', providerRefundId: 'ref_former' })]);
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'takeover' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'full_refund_claim_lost' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    const rows = await env.refunds();
    const former = rows.find((row) => row.idempotencyKey === 'former');
    expect(former).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_former' });
    expect(rows.find((row) => row.idempotencyKey === 'takeover')).toMatchObject({ status: 'failed' });
    expect(await env.rows<{ refundId: string }>('refundClaims')).toEqual([expect.objectContaining({ refundId: former!.id })]);
  });

  it('does not send a full refund once its former holder settles as succeeded and before the claim moves back to it', async () => {
    const env = await setup();
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'requires_action' });
    const asked = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'asked' });
    expect(asked.ok && asked.data.refund.status).toBe('requires_action');
    let settling: Promise<void> | undefined;
    let release!: () => void;
    env.hooks.beforeCreate = async (args) => {
      if (args.model === 'refunds' && args.data?.idempotencyKey === 'takeover') {
        // The takeover moved the claim from the holder it read as left to the customer. The holder's refund now settles
        // as succeeded, and that settlement pauses after writing the row, before it reads the claim to move it back.
        env.hooks.beforeCreate = undefined;
        const paused = new Promise<void>((reached) => {
          env.hooks.afterFindOne = async (read) => {
            if (read.model === 'refundClaims') {
              env.hooks.afterFindOne = undefined;
              reached();
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            }
          };
        });
        settling = env.deliver([refundEvent('evt_asked_ok', env.charge, { outcome: 'succeeded' })]);
        await paused;
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'takeover' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    release();
    await settling;
    const rows = await env.refunds();
    const held = rows.find((row) => row.idempotencyKey === 'asked');
    expect(held).toMatchObject({ status: 'succeeded' });
    expect(rows.find((row) => row.idempotencyKey === 'takeover')).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: { refundDispatch: 'not_sent' } }
    });
    expect(await env.rows<{ refundId: string }>('refundClaims')).toEqual([expect.objectContaining({ refundId: held!.id })]);
  });

  it('does not send a full refund once a partial refund that covers the charge completes after its first check', async () => {
    const env = await setup();
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'applied', providerRefundId: 'ref_cover', chargeAmount: 1200 });
    env.hooks.afterFindMany = async (args) => {
      if (args.model === 'refunds') {
        // The full refund has read the charge's refunds; a partial refund of the whole charge completes now.
        env.hooks.afterFindMany = undefined;
        const covering = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 1200 });
        expect(covering.ok && covering.data.refund).toMatchObject({ status: 'succeeded', chargeAmount: 1200 });
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'whole' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'partial_refunds_cover_charge' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect((await env.refunds()).find((row) => row.idempotencyKey === 'whole')).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: { refundDispatch: 'not_sent' } }
    });
  });

  it('marks a full refund failed and not sent when reading the charge again after its claim fails', async () => {
    const env = await setup();
    let reads = 0;
    env.hooks.afterFindMany = (args) => {
      if (args.model === 'refunds' && (reads += 1) === 2) {
        env.hooks.afterFindMany = undefined;
        throw new Error('refund store unavailable');
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'recheck-fails' })).rejects.toThrow(
      'refund store unavailable'
    );
    expect(env.refundCharge).not.toHaveBeenCalled();
    expect(await env.refunds()).toEqual([
      expect.objectContaining({ status: 'failed', metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) } })
    ]);
  });

  it('refuses a full refund once a partial refund that timed out is settled for the whole charge it reported', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(
      createBillFnError({
        code: 'BILLFN_PROVIDER_ERROR',
        message: 'Dodo did not answer',
        details: { refundDispatch: 'unknown', chargeAmount: 1200 }
      })
    );
    await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 1200 })).rejects.toBeDefined();
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', chargeAmount: 1200 });

    await env.deliver([refundEvent('evt_whole', env.charge, { providerRefundId: 'ref_whole', outcome: 'succeeded', amount: 1200 })]);

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'partial_refunds_cover_charge' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });
});

describe('refund settlement by provider refund events', () => {
  it('settles a pending refund whose outcome was unknown by its charge, adding the provider refund id', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'timed-out' })).rejects.toBeDefined();

    await env.deliver([refundEvent('evt_refund_ok', env.charge, { providerRefundId: 'ref_late', outcome: 'succeeded' })]);

    const [settled] = await env.refunds();
    expect(settled).toMatchObject({ status: 'succeeded', operationStatus: 'applied', providerRefundId: 'ref_late' });
    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'timed-out' });
    expect(retried.ok && retried.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('settles a pending refund as failed, which no longer holds the charge', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([refundEvent('evt_refund_failed', env.charge, { outcome: 'failed' })]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed' });
    const again = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(again.ok && again.data.refund.status).toBe('succeeded');
  });

  it('settles the pending refund of the charge an event without a refund id names, as Apple REFUND does', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });

    await env.deliver([refundEvent('evt_apple_refund', env.charge, { outcome: 'succeeded' })]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', operationStatus: 'applied' });
    // The partial refund that was answered keeps its own status.
    expect(rows.find((row) => row.mode === 'custom')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_1' });
  });

  it('follows a failed refund event for a refund the dispatch answer recorded as succeeded', async () => {
    const env = await setup();
    const refunded = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(refunded.ok && refunded.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_1' });

    await env.deliver([refundEvent('evt_failed_later', env.charge, { providerRefundId: 'ref_1', outcome: 'failed' })]);

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: { providerEventId: 'evt_failed_later', outcome: 'failed' } }
    });
  });

  it('keeps the settlement of a newer event when an older one arrives after it', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    await env.deliver([
      refundEvent('evt_newer', env.charge, { providerRefundId: 'ref_1', outcome: 'failed' }, '2026-11-30T12:00:00.000Z')
    ]);
    await env.deliver([
      refundEvent('evt_older', env.charge, { providerRefundId: 'ref_1', outcome: 'succeeded' }, '2026-11-30T11:00:00.000Z')
    ]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed' });
  });

  it('does not settle a refund the event does not name when the charge has no pending refund', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });

    await env.deliver([refundEvent('evt_other', env.charge, { providerRefundId: 'ref_dashboard', outcome: 'failed' })]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_1' });
  });

  it('keeps a settlement that arrived before the dispatch answer and adds the answer refund id', async () => {
    const env = await setup();
    let answer!: (result: BillFnProviderOperationResult) => void;
    env.refundCharge.mockImplementationOnce(
      () => new Promise<BillFnProviderOperationResult>((resolve) => {
        answer = resolve;
      })
    );
    const pending = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'slow-answer' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));

    await env.deliver([refundEvent('evt_fast', env.charge, { outcome: 'failed' })]);
    answer({ operationStatus: 'applied', providerRefundId: 'ref_slow' });
    const result = await pending;

    expect(result.ok && result.data.refund).toMatchObject({ status: 'failed', providerRefundId: 'ref_slow' });
    expect((await env.refunds())[0]).toMatchObject({ status: 'failed', providerRefundId: 'ref_slow' });
  });
});

describe('refund events that do not identify one refund', () => {
  it('settles each of two overlapping partial refunds by its own event, once the answers name them', async () => {
    const env = await setup();
    const answerA = heldAnswer(env);
    const answerB = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500, idempotencyKey: 'part-a' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 400, idempotencyKey: 'part-b' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));

    // B's event arrives first, while both answers are on their way: it is kept until one names ref_b.
    const eventB = refundEvent('evt_b', env.charge, { providerRefundId: 'ref_b', outcome: 'failed', amount: 400, partial: true });
    await expect(env.deliverRetried([eventB])).resolves.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    answerA({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    answerB({ operationStatus: 'applied', providerRefundId: 'ref_b' });
    const [resultA, resultB] = await Promise.all([refundA, refundB]);
    expect(resultA.ok && resultA.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_a' });
    expect(resultB.ok && resultB.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_b' });
    await env.deliver([eventB]);

    // A's event arrives after both answers.
    await env.deliver([
      refundEvent('evt_a', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 500, partial: true })
    ]);
    const rows = await env.refunds();
    expect(rows.find((row) => row.amount === 500)).toMatchObject({ status: 'failed', providerRefundId: 'ref_a' });
    expect(rows.find((row) => row.amount === 400)).toMatchObject({ status: 'failed', providerRefundId: 'ref_b' });
  });

  it('keeps an event that could be either of two refunds in flight until their answers name its refund', async () => {
    const env = await setup();
    const answerA = heldAnswer(env);
    const answerB = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));

    const either = refundEvent('evt_either', env.charge, { providerRefundId: 'ref_y', outcome: 'failed', amount: 300 });
    await expect(env.deliverRetried([either])).resolves.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: true,
      details: { reason: 'refund_settlement_uncorrelated' }
    });
    expect((await env.refunds()).every((row) => row.status === 'pending' && !row.providerRefundId)).toBe(true);

    answerA({ operationStatus: 'applied', providerRefundId: 'ref_x' });
    answerB({ operationStatus: 'applied', providerRefundId: 'ref_y' });
    await Promise.all([refundA, refundB]);
    // The provider delivers the same event again.
    await env.deliver([either]);
    const rows = await env.refunds();
    expect(rows.find((row) => row.providerRefundId === 'ref_x')).toMatchObject({ status: 'succeeded' });
    expect(rows.find((row) => row.providerRefundId === 'ref_y')).toMatchObject({ status: 'failed' });
  });

  it('settles a refund the provider refused by the id it named, not a later full refund that timed out', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(
      createBillFnError({
        code: 'BILLFN_PROVIDER_ERROR',
        message: 'Dodo reported the refund as failed',
        details: { providerRefundId: 'ref_refused', refundDispatch: 'refused' }
      })
    );
    await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 })).rejects.toBeDefined();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([refundEvent('evt_refused_late', env.charge, { providerRefundId: 'ref_refused', outcome: 'failed' })]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.mode === 'custom')).toMatchObject({ status: 'failed', providerRefundId: 'ref_refused' });
    expect(rows.find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('settles a timed-out full refund of what partial refunds left by an event the provider calls partial', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => ({
      operationStatus: 'applied',
      providerRefundId: `ref_partial_${input.amount}`,
      chargeAmount: 1200
    }));
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500 });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 400 });
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([
      refundEvent('evt_rest', env.charge, { providerRefundId: 'ref_rest', outcome: 'succeeded', amount: 300, partial: true })
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({
      status: 'succeeded',
      providerRefundId: 'ref_rest'
    });
  });

  it('does not release a timed-out full refund for a failed event of a partial refund it does not match', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([
      refundEvent('evt_dashboard', env.charge, { providerRefundId: 'ref_dashboard', outcome: 'failed', amount: 300, partial: true })
    ]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('keeps an event naming another refund while the only refund in flight awaits its answer', async () => {
    const env = await setup();
    const answer = heldAnswer(env);
    const pending = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'mine' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));

    const notMine = refundEvent('evt_not_mine', env.charge, { providerRefundId: 'ref_other', outcome: 'failed', partial: false });
    await expect(env.deliverRetried([notMine])).resolves.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: true,
      details: { reason: 'refund_settlement_uncorrelated' }
    });
    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'pending', operationStatus: 'unknown' })]);
    // The refund in flight still holds the charge.
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'second' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    answer({ operationStatus: 'applied', providerRefundId: 'ref_mine' });
    const result = await pending;
    expect(result.ok && result.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_mine' });
    await env.deliver([notMine]);
    const [stored] = await env.refunds();
    expect(stored).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_mine' });
    expect(stored!.metadata?.billfnSettlement).toBeUndefined();
  });

  it("replaces a settlement that took another refund's id after the answer window with the late dispatch answer", async () => {
    let now = Date.parse('2026-11-30T09:00:00.000Z');
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answer = heldAnswer(env);
    const pending = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'mine' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));

    now += 121_000;
    await env.deliver([refundEvent('evt_not_mine', env.charge, { providerRefundId: 'ref_other', outcome: 'failed', partial: false })]);
    expect((await env.refunds())[0]).toMatchObject({ status: 'failed', providerRefundId: 'ref_other' });
    answer({ operationStatus: 'applied', providerRefundId: 'ref_mine' });
    await pending;

    const [stored] = await env.refunds();
    expect(stored).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_mine' });
    expect(stored!.metadata?.billfnSettlement).toBeUndefined();
  });

  it('does not settle a full refund by an event without a refund id or amount that says it is partial', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([refundEvent('evt_some', env.charge, { outcome: 'failed', partial: true })]);

    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'pending', operationStatus: 'unknown' })]);
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('settles a refund the provider left to the customer, and one it accepted without naming it', async () => {
    const env = await setup([SUBJECT, { principalId: 'second_user' }]);
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'requires_action' });
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'applied' });
    await env.billfn.refundCharge({ subject: SUBJECT });
    await env.billfn.refundCharge({ subject: { principalId: 'second_user' } });
    expect(await env.refunds()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ providerChargeId: env.charges[0], status: 'requires_action' }),
        expect.objectContaining({ providerChargeId: env.charges[1], status: 'succeeded' })
      ])
    );

    await env.deliver([refundEvent('evt_customer_refund', env.charges[0]!, { outcome: 'succeeded' })]);
    await env.deliver([refundEvent('evt_accepted_failed', env.charges[1]!, { providerRefundId: 'ref_named_late', outcome: 'failed', partial: false })]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.providerChargeId === env.charges[0])).toMatchObject({ status: 'succeeded', operationStatus: 'applied' });
    expect(rows.find((row) => row.providerChargeId === env.charges[1])).toMatchObject({ status: 'failed', providerRefundId: 'ref_named_late' });
    // The failed refund no longer holds its charge.
    const again = await env.billfn.refundCharge({ subject: { principalId: 'second_user' } });
    expect(again.ok && again.data.refund.status).toBe('succeeded');
  });
});

describe('refund events deferred for an answer on every processing path', () => {
  async function accountSubscription(env: Awaited<ReturnType<typeof setup>>) {
    const [subscription] = await env.rows<BillFnSubscription>('subscriptions');
    return subscription!;
  }

  function stoppedRenewal(subscription: BillFnSubscription, providerEventId: string): BillFnParsedWebhookEvent {
    return {
      providerEventId,
      type: 'subscription.updated',
      signatureVerified: true,
      occurredAt: '2026-11-30T10:00:00.000Z',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerSubscriptionId: subscription.providerSubscriptionId,
        providerChargeId: subscription.providerChargeId,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        autoRenew: false
      },
      raw: { type: 'subscription.updated' }
    };
  }

  it('retries a queued event until an answer names its refund, applying its billing state meanwhile', async () => {
    let now = Date.parse('2026-11-30T09:00:00.000Z');
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const env = await setup([SUBJECT], { queue, now: () => new Date(now) });
    const worker = createBillFnReconciliationWorker(env.billfnConfig);
    const answerA = heldAnswer(env);
    const answerB = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));

    const subscription = await accountSubscription(env);
    await env.deliver([
      {
        ...stoppedRenewal(subscription, 'evt_either'),
        type: 'refund.failed',
        providerChargeId: env.charge,
        refund: { providerRefundId: 'ref_y', outcome: 'failed', amount: 300 }
      }
    ]);
    await expect(worker.runNext()).rejects.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    expect((await accountSubscription(env)).autoRenew).toBe(false);
    expect((await env.refunds()).every((row) => row.status === 'pending')).toBe(true);

    answerA({ operationStatus: 'applied', providerRefundId: 'ref_x' });
    answerB({ operationStatus: 'applied', providerRefundId: 'ref_y' });
    await Promise.all([refundA, refundB]);
    now += 15_000;
    await expect(worker.runNext()).resolves.toMatchObject({ status: 'succeeded' });

    const rows = await env.refunds();
    expect(rows.find((row) => row.providerRefundId === 'ref_x')).toMatchObject({ status: 'succeeded' });
    expect(rows.find((row) => row.providerRefundId === 'ref_y')).toMatchObject({ status: 'failed' });
    expect(await worker.runNext()).toBeNull();
  });

  it('keeps a deferred event unprocessed in a notification history backfill and processes the others', async () => {
    const env = await setup([SUBJECT], { now: () => new Date('2026-11-30T09:00:00.000Z') });
    const answerA = heldAnswer(env);
    const answerB = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
    env.history.push(
      refundEvent('evt_either', env.charge, { providerRefundId: 'ref_y', outcome: 'failed', amount: 300 }),
      stoppedRenewal(await accountSubscription(env), 'evt_renewal')
    );

    const enqueued = await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    if (!enqueued.ok) {
      throw new Error('expected a job');
    }
    const ran = await env.billfn.runReconciliationJob({ jobId: enqueued.data.job.id });
    expect(ran.ok && ran.data.job.status).toBe('succeeded');

    expect((await accountSubscription(env)).autoRenew).toBe(false);
    const receipts = await env.rows<{ providerEventId: string; processedAt: string | null; processingJobId: string | null }>(
      'webhookReceipts'
    );
    expect(receipts.find((receipt) => receipt.providerEventId === 'evt_renewal')?.processedAt).toEqual(expect.any(String));
    expect(receipts.find((receipt) => receipt.providerEventId === 'evt_either')).toMatchObject({
      processedAt: null,
      processingJobId: null
    });
    answerA({ operationStatus: 'applied', providerRefundId: 'ref_x' });
    answerB({ operationStatus: 'applied', providerRefundId: 'ref_y' });
    await Promise.all([refundA, refundB]);
  });
});

describe('refund dispatch failures', () => {
  it('keeps a refund pending when the adapter does not say how far a provider error got, and fails one it never sent', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Bad gateway' }));
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'gateway' })).rejects.toBeDefined();
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'gateway' });
    expect(retried.ok && retried.data.refund.status).toBe('pending');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    const second = await setup();
    second.refundCharge.mockRejectedValueOnce(createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'no charge' }));
    await expect(second.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    expect((await second.refunds())[0]).toMatchObject({ status: 'failed', metadata: { dispatchError: { refundDispatch: 'not_sent' } } });
  });
});

describe('refund settlement order', () => {
  it('keeps a newer settlement that lands while an older event is applied, with one clock reading for every write', async () => {
    const env = await setup([SUBJECT], { now: () => new Date('2026-11-30T09:00:00.000Z') });
    await env.billfn.refundCharge({ subject: SUBJECT });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let olderPaused = false;
    env.hooks.beforeUpdateMany = async (args) => {
      if (args.data?.metadata?.billfnSettlement?.providerEventId === 'evt_older' && !olderPaused) {
        olderPaused = true;
        await held;
      }
    };

    const older = env.deliver([
      refundEvent('evt_older', env.charge, { providerRefundId: 'ref_1', outcome: 'succeeded' }, '2026-11-30T11:00:00.000Z')
    ]);
    await vi.waitFor(() => expect(olderPaused).toBe(true));
    await env.deliver([
      refundEvent('evt_newer', env.charge, { providerRefundId: 'ref_1', outcome: 'failed' }, '2026-11-30T12:00:00.000Z')
    ]);
    release();
    await older;

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: { providerEventId: 'evt_newer' } }
    });
  });

  it("orders settlements by the provider's own event time when the adapter gives it", async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    await env.deliver([
      refundEvent('evt_failed', env.charge, { providerRefundId: 'ref_1', outcome: 'failed', occurredAt: '2026-11-30T12:00:00.000Z' })
    ]);
    // Read late, so its event time is later, but the provider issued it first.
    await env.deliver([
      refundEvent(
        'evt_succeeded_earlier',
        env.charge,
        { providerRefundId: 'ref_1', outcome: 'succeeded', occurredAt: '2026-11-30T11:00:00.000Z' },
        '2026-11-30T13:00:00.000Z'
      )
    ]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed' });
  });
});
