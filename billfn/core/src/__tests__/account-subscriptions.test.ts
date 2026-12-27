import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it, vi } from 'vitest';
import { PURCHASED_AT_METADATA_KEY } from '../entitlement-source.js';
import { BILLFN_IMPORT_PENDING_METADATA_KEY, createBillFn } from '../index.js';
import type {
  BillFnCatalog,
  BillFnCheckoutMetadata,
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnRefund,
  BillFnRefundAuthorizationInput,
  BillFnSubscription,
  BillFnVerifiedBillingState,
  BillingInterval
} from '../types.js';
import { pauseStoreCall } from './refund-fixture.js';

const subject = { principalId: 'account-owner' };
const first = '2026-11-01T00:00:00.000Z';
const second = '2026-11-02T00:00:00.000Z';
const third = '2026-11-03T00:00:00.000Z';
const fourth = '2026-11-04T00:00:00.000Z';
const termStart = '2026-12-01T00:00:00.000Z';
const spoofedAt = '2020-01-01T00:00:00.000Z';

function setup() {
  const db = memoryAdapter({ debug: false });
  const month = {
    priceId: 'price-monthly', provider: 'dodo', providerProductId: 'product-monthly',
    currency: 'USD', amount: 1000, kind: 'subscription', interval: 'month'
  } as const;
  const year = {
    ...month, priceId: 'price-yearly', providerProductId: 'product-yearly',
    amount: 10000, kind: 'one_time', interval: 'year'
  } as const;
  const catalog: BillFnCatalog = {
    plans: [{ productKey: 'app', planKey: 'pro', displayName: 'Pro', features: {}, limits: {}, prices: [month, year] }]
  };
  let time = first;
  let webhookEvents: BillFnParsedWebhookEvent[] = [];
  const changeStatus = vi.fn<NonNullable<BillFnProviderAdapter['verifyCheckout']>>(async ({ checkoutSession, price }) => ({
    subscriptionStatus: 'active',
    checkoutStatus: 'succeeded',
    currentPeriodStart: termStart,
    autoRenew: price.kind === 'subscription',
    providerSubscriptionId: price.kind === 'subscription' ? `sub-${checkoutSession.checkoutSessionId}` : undefined,
    providerChargeId: `charge-${checkoutSession.checkoutSessionId}`
  }));
  const refundCharge = vi.fn<NonNullable<BillFnProviderAdapter['refundCharge']>>(async ({ mode }) => ({
    operationStatus: 'applied',
    providerRefundId: 'refund-example',
    raw: { billfnRefundTargetPrice: { planKey: 'false-plan', priceId: 'false-price' } },
    ...(mode === 'full' ? {
      billingState: { subscriptionStatus: 'canceled', checkoutStatus: 'succeeded', autoRenew: false }
    } : {})
  }));
  const provider: BillFnProviderAdapter = {
    provider: 'dodo',
    capabilities: {
      createCheckout: true, verifyCheckout: true, cancelSubscription: true, syncSubscription: false,
      restorePurchases: false, webhookIngestion: true, refundCharge: true, changeSubscription: true,
      importSubscription: true
    },
    async createCheckout({ checkoutSessionId }) {
      return { status: 'requires_action', providerCheckoutId: `checkout-${checkoutSessionId}` };
    },
    async verifyCheckout(input) {
      const state = await changeStatus(input);
      return { ...state, raw: { ...input.checkoutSession.metadata, ...state.raw } };
    },
    async changeSubscription({ subscription }) {
      return {
        operationStatus: 'applied',
        billingState: {
          subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true,
          providerSubscriptionId: subscription.providerSubscriptionId, providerChargeId: 'charge-after-change'
        }
      };
    },
    async cancelSubscription() {
      return null;
    },
    async importSubscription({ providerReference }) {
      return {
        subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerSubscriptionId: providerReference,
        providerProductId: month.providerProductId, providerChargeId: 'charge-imported'
      };
    },
    async parseWebhook() {
      return webhookEvents;
    },
    refundCharge
  };
  const authorize = vi.fn<(input: BillFnRefundAuthorizationInput) => boolean>(() => true);
  const config = { db, catalog, providers: { dodo: provider }, auth: { resolveSubject: () => subject }, refunds: { authorize } };
  const billfn = createBillFn({ ...config, now: () => new Date(time) });
  async function checkout(interval: BillingInterval = 'month', owner = subject, metadata?: BillFnCheckoutMetadata) {
    const response = await billfn.createCheckout({ subject: owner, planKey: 'pro', provider: 'dodo', interval, metadata });
    if (!response.ok) throw new Error('checkout failed');
    return { subject: owner, checkoutSessionId: response.data.checkoutSession.checkoutSessionId };
  }
  async function verify(input: Awaited<ReturnType<typeof checkout>>, instance = billfn) {
    const response = await instance.verifyCheckout(input);
    if (!response.ok) throw new Error('verification failed');
    return response.data.subscription;
  }
  async function event(subscription: BillFnSubscription, id: string, occurredAt: string, state: Partial<BillFnVerifiedBillingState>) {
    webhookEvents = [{
      providerEventId: id, type: 'subscription.updated', occurredAt, signatureVerified: true,
      billingState: {
        subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true,
        providerSubscriptionId: subscription.providerSubscriptionId, providerChargeId: subscription.providerChargeId,
        ...state
      },
      raw: {}
    }];
    const response = await billfn.handleWebhook({ provider: 'dodo', rawBody: '{}', headers: new Headers() });
    expect(response.ok).toBe(true);
  }
  function refund(body: { providerChargeId?: string; idempotencyKey?: string; mode?: 'custom'; amount?: number }) {
    return billfn.router.handle(new Request('https://billing.example.test/billfn/subscriptions/refund', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    }));
  }
  const list = (owner = subject) => billfn.services.subscriptions.list({ subject: owner });
  const setTime = (at: string) => { time = at; };
  return { db, config, billfn, month, year, checkout, verify, event, refund, list, setTime, changeStatus, authorize, refundCharge };
}

describe('account subscriptions', () => {
  it('lists every accepted purchase by most recent change and exposes only the summary fields', async () => {
    const { checkout, verify, list, setTime, billfn, config, month } = setup();
    const monthly = await verify(await checkout());
    setTime(second);
    const yearly = await verify(await checkout('year'));
    setTime(third);
    await verify(await checkout('month', { principalId: 'other-account' }));

    expect(await list()).toStrictEqual([
      {
        id: yearly.id, planKey: 'pro', priceId: 'price-yearly', priceKind: 'one_time', interval: 'year',
        provider: 'dodo', status: 'active', autoRenew: false, currentPeriodStart: termStart,
        currentPeriodEnd: undefined, cancelAt: undefined, canceledAt: undefined, createdAt: second, purchasedAt: second
      },
      {
        id: monthly.id, planKey: 'pro', priceId: 'price-monthly', priceKind: 'subscription', interval: 'month',
        provider: 'dodo', status: 'active', autoRenew: true, currentPeriodStart: termStart,
        currentPeriodEnd: undefined, cancelAt: undefined, canceledAt: undefined, createdAt: first, purchasedAt: first
      }
    ]);
    expect((await billfn.subscriptionProvider.getActiveSubscription(subject))?.id).toBe(yearly.id);

    const catalog = { plans: [{ ...config.catalog.plans[0], prices: [{ ...month, kind: 'one_time' as const }] }] };
    const retired = createBillFn({ ...config, catalog });
    const [formerYear, formerMonth] = await retired.services.subscriptions.list({ subject });
    expect(formerYear).toMatchObject({ id: yearly.id, priceKind: 'one_time', purchasedAt: second });
    expect(formerYear).not.toHaveProperty('interval');
    expect(formerMonth).toMatchObject({ id: monthly.id, priceKind: 'subscription', interval: 'month' });
  });

  it('returns empty for a missing account without writing and propagates a failed subscription read', async () => {
    const { db, list, checkout, verify } = setup();
    expect(await list()).toEqual([]);
    expect(await db.findMany({ model: 'billingAccounts', where: [], namespace: 'billfn' })).toEqual([]);
    await verify(await checkout());
    const failure = new Error('subscription read failed');
    vi.spyOn(db, 'findMany').mockRejectedValueOnce(failure);
    await expect(list()).rejects.toBe(failure);
  });

  it.each(['pending', 'failed', 'trialing'] as const)('sets the paid time after an initial %s state and ignores forged metadata', async (status) => {
    const { checkout, verify, event, list, setTime, changeStatus } = setup();
    const input = await checkout('month', subject, { [PURCHASED_AT_METADATA_KEY]: spoofedAt });
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: status, checkoutStatus: 'pending', providerSubscriptionId: 'subscription-waiting'
    });
    const unpaid = await verify(input);
    expect((await list())[0]).toMatchObject({ id: unpaid.id, status, createdAt: first });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');

    setTime(second);
    await event(unpaid, 'event-paid', second, { providerChargeId: 'first-charge', raw: { [PURCHASED_AT_METADATA_KEY]: spoofedAt } });
    expect((await list())[0]).toMatchObject({ id: unpaid.id, status: 'active', createdAt: first, purchasedAt: second });
    setTime(third);
    await event(unpaid, 'event-renewed', third, { providerChargeId: 'renewal-charge', raw: { [PURCHASED_AT_METADATA_KEY]: fourth } });
    await event(unpaid, 'event-renewed', third, { providerChargeId: 'renewal-charge' });
    await event(unpaid, 'event-late', first, { subscriptionStatus: 'pending', checkoutStatus: 'pending' });
    expect((await list())[0]).toMatchObject({ id: unpaid.id, status: 'active', purchasedAt: second });
  });

  it('recognizes a verified charge in a later state and does not treat canceling an unpaid checkout as payment', async () => {
    const { checkout, verify, list, setTime, billfn, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'canceled', checkoutStatus: 'succeeded', providerChargeId: 'charge-already-refunded',
      raw: { payment_id: 'charge-already-refunded', status: 'succeeded' }
    });
    const reversed = await verify(await checkout('year'));
    expect((await list())[0]).toMatchObject({ id: reversed.id, status: 'canceled', purchasedAt: first });

    setTime(second);
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending',
      providerSubscriptionId: 'unpaid-sub', providerChargeId: 'unpaid-charge'
    });
    const unpaid = await verify(await checkout());
    setTime(third);
    expect((await billfn.cancelSubscription({ subject, subscriptionId: unpaid.id })).ok).toBe(true);
    expect((await list())[0]).toMatchObject({ id: unpaid.id, status: 'canceled' });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
  });

  it('requires payment proof when Dodo reports a canceled subscription with a linked charge', async () => {
    const { checkout, verify, list, setTime, changeStatus } = setup();
    const input = await checkout();
    const binding = { providerSubscriptionId: 'subscription-waiting', providerChargeId: 'charge-waiting' };
    changeStatus.mockResolvedValueOnce({ ...binding, subscriptionStatus: 'pending', checkoutStatus: 'pending' });
    const unpaid = await verify(input);

    setTime(second);
    changeStatus.mockResolvedValueOnce({
      ...binding, subscriptionStatus: 'canceled', checkoutStatus: 'succeeded',
      raw: { subscription_id: binding.providerSubscriptionId, status: 'cancelled' }
    });
    await verify(input);
    expect(await list()).toMatchObject([{ id: unpaid.id, status: 'canceled' }]);
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
  });

  it('records late payment proof only for the bound charge and keeps the newer terminal state', async () => {
    const { db, checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending',
      providerSubscriptionId: 'subscription-waiting', providerChargeId: 'charge-waiting'
    });
    const unpaid = await verify(await checkout());
    setTime(third);
    await event(unpaid, 'event-canceled', third, { subscriptionStatus: 'canceled', checkoutStatus: 'failed' });

    setTime(fourth);
    await event(unpaid, 'unrelated-payment', second, { providerChargeId: 'another-charge' });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
    await event(unpaid, 'event-paid', second, {});
    await event(unpaid, 'event-paid', second, {});
    expect(await list()).toMatchObject([{ id: unpaid.id, status: 'canceled', purchasedAt: fourth }]);
    const stored = await db.findOne<BillFnSubscription>({
      model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: unpaid.id }], namespace: 'billfn'
    });
    expect(stored?.providerChargeId).toBe(unpaid.providerChargeId);
  });

  it('keeps the winning paid time when two instances race to record the same payment', async () => {
    const { db, config, billfn, checkout, verify, list, setTime, changeStatus } = setup();
    const input = await checkout();
    const paidState = {
      providerSubscriptionId: 'race-subscription', providerChargeId: 'race-charge',
      subscriptionStatus: 'active', checkoutStatus: 'succeeded'
    } as const;
    changeStatus.mockResolvedValueOnce({ ...paidState, subscriptionStatus: 'pending', checkoutStatus: 'pending' });
    const pending = await verify(input);
    changeStatus.mockResolvedValue(paidState);
    const pause = pauseStoreCall(({ model, data }) => model === 'subscriptions' && data?.status === 'active');
    const updateMany = db.updateMany.bind(db);
    vi.spyOn(db, 'updateMany').mockImplementation(async (args) => {
      await pause.hook(args);
      return updateMany(args);
    });
    const secondProcess = createBillFn({ ...config, now: () => new Date(third) });
    setTime(second);
    await pause.around(() => verify(input, billfn), async () => {
      expect((await verify(input, secondProcess)).id).toBe(pending.id);
    });
    expect(await list()).toMatchObject([{ id: pending.id, status: 'active', purchasedAt: third }]);
  });

  it('leaves imported and forged legacy payment times unknown even after later verified updates', async () => {
    const { db, billfn, checkout, verify, event, list, setTime, refund, authorize } = setup();
    const original = await verify(await checkout());
    const legacy = await db.update<BillFnSubscription>({
      model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: original.id }],
      data: { metadata: { [PURCHASED_AT_METADATA_KEY]: { subscriptionId: original.id, purchasedAt: spoofedAt } } },
      namespace: 'billfn'
    });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
    expect((await refund({ providerChargeId: legacy.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
    expect(authorize.mock.lastCall?.[0]).not.toHaveProperty('purchasedAt');
    setTime(second);
    const imported = await billfn.services.subscriptions.import({
      billingAccountId: legacy.billingAccountId, planKey: 'pro', provider: 'dodo',
      providerSubscriptionId: 'imported-sub', operator: { id: 'test-operator' }
    });
    if (!imported.ok) throw new Error('import failed');
    const accepted = imported.data.subscription;
    await db.create<BillFnSubscription>({
      model: 'subscriptions', namespace: 'billfn', data: {
        ...accepted, id: 'pending-import', providerSubscriptionId: 'import-in-progress', providerChargeId: undefined,
        metadata: { [BILLFN_IMPORT_PENDING_METADATA_KEY]: true }
      }
    });
    setTime(third);
    await event(legacy, 'legacy-renewed', third, { raw: { [PURCHASED_AT_METADATA_KEY]: spoofedAt } });
    setTime(fourth);
    await event(accepted, 'import-renewed', fourth, { raw: { [PURCHASED_AT_METADATA_KEY]: spoofedAt } });
    const rows = await list();
    expect(rows.map(({ id }) => id)).toEqual([accepted.id, legacy.id]);
    for (const row of rows) expect(row).not.toHaveProperty('purchasedAt');
  });

  it('leaves the paid time unknown when an older process already stored the purchase as active', async () => {
    const { db, checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending', providerSubscriptionId: 'older-process-subscription'
    });
    const pending = await verify(await checkout());
    await db.update<BillFnSubscription>({
      model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: pending.id }],
      data: { status: 'active', updatedAt: second }, namespace: 'billfn'
    });
    setTime(third);
    await event(pending, 'event-renewed', third, { providerChargeId: 'renewal-charge' });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
  });

  it('keeps ended and refunded purchases and authorizes against the named charge on every attempt', async () => {
    const { checkout, verify, event, refund, list, setTime, authorize, refundCharge } = setup();
    const monthly = await verify(await checkout());
    setTime(second);
    const yearly = await verify(await checkout('year'));
    setTime(third);
    await event(monthly, 'event-expired', third, { subscriptionStatus: 'expired', checkoutStatus: 'failed' });
    const body = { providerChargeId: yearly.providerChargeId, idempotencyKey: 'yearly-refund' };
    const response = await refund(body);
    expect(response.status).toBe(200);
    const { data } = await response.json() as { data: { refund: BillFnRefund } };
    expect(data.refund.metadata ?? {}).not.toHaveProperty('billfnRefundTargetPrice');
    setTime(fourth);
    await event(monthly, 'event-still-expired', fourth, { subscriptionStatus: 'expired', checkoutStatus: 'failed' });
    expect((await refund(body)).status).toBe(200);

    expect(await list()).toMatchObject([
      { id: monthly.id, status: 'expired', purchasedAt: first },
      { id: yearly.id, status: 'canceled', purchasedAt: second }
    ]);
    const target = {
      subscriptionId: yearly.id, providerChargeId: yearly.providerChargeId, planKey: 'pro',
      priceId: 'price-yearly', priceKind: 'one_time', interval: 'year', purchasedAt: second
    };
    expect(authorize.mock.calls.map(([input]) => input)).toMatchObject([target, target]);
    expect(refundCharge).toHaveBeenCalledTimes(1);
  });

  it('can still refund a charge when the currency lookup finds the price under a different provider', async () => {
    const { config, month, checkout, verify, refund, authorize } = setup();
    const subscription = await verify(await checkout());
    config.catalog.plans[0].prices[0] = { ...month, provider: 'apple' };
    const response = await refund({ providerChargeId: subscription.providerChargeId, mode: 'custom', amount: 100 });
    expect(response.status).toBe(200);
    expect(authorize.mock.lastCall?.[0]).toMatchObject({ priceId: month.priceId, priceKind: 'subscription', currency: 'USD' });
    expect(authorize.mock.lastCall?.[0]).not.toHaveProperty('interval');
  });

  it('keeps the original paid time through a plan change and reauthorizes a stored refund with its original price', async () => {
    const { billfn, checkout, verify, refund, list, setTime, authorize, config, month } = setup();
    config.catalog.plans.push({
      ...config.catalog.plans[0], planKey: 'plus', prices: [{ ...month, priceId: 'price-plus', providerProductId: 'product-plus' }]
    });
    const original = await verify(await checkout());
    const body = { providerChargeId: original.providerChargeId, idempotencyKey: 'partial-refund', mode: 'custom', amount: 100 } as const;
    setTime(second);
    expect((await refund(body)).status).toBe(200);
    setTime(third);
    expect((await billfn.changeSubscription({ subject, subscriptionId: original.id, targetPriceId: 'price-plus' })).ok).toBe(true);
    expect(await list()).toMatchObject([{ id: original.id, planKey: 'plus', priceId: 'price-plus', purchasedAt: first }]);
    expect((await refund(body)).status).toBe(200);
    const target = { priceId: 'price-monthly', planKey: 'pro', priceKind: 'subscription', interval: 'month', purchasedAt: first };
    expect(authorize.mock.calls.map(([input]) => input)).toMatchObject([target, target]);
  });

  it('reauthorizes a keyed refund against its reserved purchase before admission and after it is abandoned', async () => {
    const { db, checkout, verify, event, refund, setTime, authorize, refundCharge } = setup();
    const purchase = await verify(await checkout());
    const body = { providerChargeId: purchase.providerChargeId, idempotencyKey: 'paused-refund' };
    const pause = pauseStoreCall(({ model }) => model === 'refunds');
    const create = db.create.bind(db);
    vi.spyOn(db, 'create').mockImplementation(async (args) => {
      const row = await create(args);
      await pause.hook(args);
      return row;
    });

    await pause.around(() => refund(body), async () => {
      setTime(second);
      await event(purchase, 'event-renewed', second, { providerChargeId: 'renewal-charge' });
      await refund(body);
    });
    await refund(body);
    const target = { priceId: 'price-monthly', planKey: 'pro', priceKind: 'subscription', interval: 'month', purchasedAt: first };
    expect(authorize.mock.calls.map(([input]) => input)).toMatchObject([target, target, target]);
    expect(refundCharge).not.toHaveBeenCalled();
  });

  it('keeps the keyed purchase when a full refund is recorded as never sent because partials cover the charge', async () => {
    const { db, checkout, verify, event, refund, setTime, authorize, refundCharge } = setup();
    const purchase = await verify(await checkout());
    const partial = { providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 1000 } as const;
    expect((await refund(partial)).status).toBe(200);
    refundCharge.mockImplementationOnce(async ({ recordChargeTotal }) => {
      await recordChargeTotal?.(1000);
      throw new Error('the amount check should have refused the full refund');
    });
    const body = { providerChargeId: purchase.providerChargeId, idempotencyKey: 'covered-refund' };
    expect((await refund(body)).status).toBe(409);
    expect(await db.findMany<BillFnRefund>({ model: 'refunds', where: [], namespace: 'billfn' })).toContainEqual(
      expect.objectContaining({ idempotencyKey: body.idempotencyKey, status: 'failed' })
    );
    setTime(second);
    await event(purchase, 'event-renewed', second, { providerChargeId: 'renewal-charge' });
    await refund(body);
    expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({ planKey: 'pro', priceId: 'price-monthly', purchasedAt: first }));
  });
});
