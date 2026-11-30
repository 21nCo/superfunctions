import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { createBillFn, createBillFnError } from '../index.js';
import type {
  BillFnCatalog,
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnProviderOperationResult,
  BillFnRefund,
  BillFnRefundChargeInput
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

async function setup(subjects = [SUBJECT]) {
  const db = memoryAdapter({ debug: false });
  let refundCount = 0;
  const defaultRefund: RefundImpl = async () => ({
    operationStatus: 'applied',
    providerRefundId: `ref_${(refundCount += 1)}`
  });
  const refundCharge = vi.fn<RefundImpl>(defaultRefund);
  let webhookEvents: BillFnParsedWebhookEvent[] = [];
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
    }
  };
  const billfn = createBillFn({ db, catalog, providers: { dodo: provider } });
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
  return { billfn, refundCharge, refunds, deliver, charge: charges[0]!, charges };
}

function unknownOutcome() {
  return createBillFnError({
    code: 'BILLFN_PROVIDER_ERROR',
    message: 'Dodo did not answer before the deadline; whether the change was applied is unknown',
    retryable: false
  });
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
      createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Dodo request failed with status 422' })
    );

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'refused-key' })).rejects.toMatchObject({
      code: 'BILLFN_PROVIDER_ERROR'
    });
    const [stored] = await env.refunds();
    expect(stored).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: { code: 'BILLFN_PROVIDER_ERROR', message: 'Dodo request failed with status 422' } }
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
    env.refundCharge.mockRejectedValueOnce(createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'refused' }));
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

  it('sends at most one of two concurrent full refunds with different keys', async () => {
    const env = await setup();

    const results = await Promise.allSettled([
      env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'tab-1' }),
      env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'tab-2' })
    ]);

    expect(env.refundCharge.mock.calls.length).toBeLessThanOrEqual(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(env.refundCharge.mock.calls.length);
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toMatchObject({ code: 'BILLFN_CONFLICT' });
      }
    }
    const live = (await env.refunds()).filter((refund) => refund.status !== 'failed');
    expect(live).toHaveLength(env.refundCharge.mock.calls.length);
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
