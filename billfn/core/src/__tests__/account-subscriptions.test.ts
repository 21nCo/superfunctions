import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it, vi } from 'vitest';
import { PRICE_KIND_METADATA_KEY, PURCHASED_AT_METADATA_KEY } from '../entitlement-source.js';
import { BILLFN_IMPORT_PENDING_METADATA_KEY, createBillFn } from '../index.js';
import type {
  BillFnCatalog,
  BillFnCheckoutMetadata,
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnProviderOperationResult,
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

function setup(providerName: 'dodo' | 'apple' = 'dodo') {
  const db = memoryAdapter({ debug: false });
  const month = {
    priceId: 'price-monthly', provider: providerName, providerProductId: 'product-monthly',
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
    providerChargeId: `charge-${checkoutSession.checkoutSessionId}`,
    paymentConfirmed: true
  }));
  const refundCharge = vi.fn<NonNullable<BillFnProviderAdapter['refundCharge']>>(async ({ mode }) => ({
    operationStatus: 'applied',
    providerRefundId: 'refund-example',
    raw: { billfnRefundTargetPrice: { planKey: 'false-plan', priceId: 'false-price' } },
    ...(mode === 'full' ? {
      billingState: { subscriptionStatus: 'canceled', checkoutStatus: 'succeeded', autoRenew: false }
    } : {})
  }));
  const changePlan = vi.fn<(subscription: BillFnSubscription) => Promise<BillFnProviderOperationResult>>(async (subscription) => ({
    operationStatus: 'applied',
    billingState: {
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true,
      providerSubscriptionId: subscription.providerSubscriptionId, providerChargeId: 'charge-after-change'
    }
  }));
  const provider: BillFnProviderAdapter = {
    provider: providerName,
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
    changeSubscription: ({ subscription }) => changePlan(subscription),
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
  const config = { db, catalog, providers: { [providerName]: provider }, auth: { resolveSubject: () => subject }, refunds: { authorize } };
  const billfn = createBillFn({ ...config, now: () => new Date(time) });
  async function checkout(interval: BillingInterval = 'month', owner = subject, metadata?: BillFnCheckoutMetadata) {
    const response = await billfn.createCheckout({ subject: owner, planKey: 'pro', provider: providerName, interval, metadata });
    if (!response.ok) throw new Error('checkout failed');
    return { subject: owner, checkoutSessionId: response.data.checkoutSession.checkoutSessionId };
  }
  async function verify(input: Awaited<ReturnType<typeof checkout>>, instance = billfn) {
    const response = await instance.verifyCheckout(input);
    if (!response.ok) throw new Error('verification failed');
    return response.data.subscription;
  }
  /** Delivers an event about the subscription: a proven payment, unless the state names another status. */
  async function event(
    subscription: BillFnSubscription, id: string, occurredAt: string, state: Partial<BillFnVerifiedBillingState>, priceId?: string
  ) {
    webhookEvents = [{
      providerEventId: id, type: 'subscription.updated', occurredAt, signatureVerified: true, priceId,
      billingState: {
        subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true,
        providerSubscriptionId: subscription.providerSubscriptionId, providerChargeId: subscription.providerChargeId,
        ...(state.subscriptionStatus ? {} : { paymentConfirmed: true }),
        ...state
      },
      raw: {}
    }];
    const response = await billfn.handleWebhook({ provider: providerName, rawBody: '{}', headers: new Headers() });
    expect(response.ok).toBe(true);
  }
  function refund(body: { providerChargeId?: string; idempotencyKey?: string; mode?: 'custom'; amount?: number }) {
    return billfn.router.handle(new Request('https://billing.example.test/billfn/subscriptions/refund', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    }));
  }
  /** Adds a second plan and returns a call that moves the subscription to it while the provider keeps its charge. */
  function sellPlus() {
    catalog.plans.push({
      ...catalog.plans[0], planKey: 'plus', prices: [{ ...month, priceId: 'price-plus', providerProductId: 'product-plus' }]
    });
    return async (subscription: BillFnSubscription, duringCall?: () => Promise<void>) => {
      changePlan.mockImplementationOnce(async ({ providerSubscriptionId }) => {
        await duringCall?.();
        return {
          operationStatus: 'applied',
          billingState: { subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true, providerSubscriptionId }
        };
      });
      const response = await billfn.changeSubscription({ subject, subscriptionId: subscription.id, targetPriceId: 'price-plus' });
      expect(response.ok).toBe(true);
    };
  }
  const list = (owner = subject) => billfn.services.subscriptions.list({ subject: owner });
  const setTime = (at: string) => { time = at; };
  return { db, config, billfn, month, year, checkout, verify, event, refund, list, setTime, changeStatus, changePlan, sellPlus, authorize, refundCharge };
}

/** Holds the first write that stores a subscription in this status while the test lets another one win. */
function pauseSubscriptionWrite(db: ReturnType<typeof setup>['db'], status: BillFnSubscription['status']) {
  const pause = pauseStoreCall(({ model, data }) => model === 'subscriptions' && data?.status === status);
  const updateMany = db.updateMany.bind(db);
  vi.spyOn(db, 'updateMany').mockImplementation(async (args) => {
    await pause.hook(args);
    return updateMany(args);
  });
  return pause;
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

  it('returns empty for a subject the host resolves to no account and propagates a resolver failure', async () => {
    const { config } = setup();
    const resolve = vi.fn(async (): Promise<null> => null);
    const billfn = createBillFn({ ...config, billingAccountResolver: { resolve } });
    expect(await billfn.services.subscriptions.list({ subject })).toEqual([]);
    const failure = new Error('resolver failed');
    resolve.mockRejectedValueOnce(failure);
    await expect(billfn.services.subscriptions.list({ subject })).rejects.toBe(failure);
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
      paymentConfirmed: true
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

  it('records late payment proof only for the bound subscription and keeps the newer terminal state', async () => {
    const { db, checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending',
      providerSubscriptionId: 'subscription-waiting', providerChargeId: 'charge-waiting'
    });
    const unpaid = await verify(await checkout());
    setTime(third);
    await event(unpaid, 'event-canceled', third, { subscriptionStatus: 'canceled', checkoutStatus: 'failed' });

    setTime(fourth);
    await event(unpaid, 'unrelated-payment', second, { providerSubscriptionId: 'another-subscription' });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
    await event(unpaid, 'event-paid', second, {});
    await event(unpaid, 'event-paid', second, {});
    expect(await list()).toMatchObject([{ id: unpaid.id, status: 'canceled', purchasedAt: fourth }]);
    const stored = await db.findOne<BillFnSubscription>({
      model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: unpaid.id }], namespace: 'billfn'
    });
    expect(stored?.providerChargeId).toBe(unpaid.providerChargeId);
  });

  it.each([
    ['an ended term', { subscriptionStatus: 'expired', checkoutStatus: 'failed' }],
    ['a refunded transaction', { subscriptionStatus: 'canceled', checkoutStatus: 'succeeded' }]
  ] as const)('leaves the time unknown for %s in the shape the Apple package answers with', async (_name, state) => {
    const { checkout, verify, list, changeStatus } = setup('apple');
    changeStatus.mockResolvedValueOnce({
      ...state, providerSubscriptionId: 'original-transaction', providerChargeId: 'ended-transaction',
      providerProductId: 'product-monthly', currentPeriodStart: first, currentPeriodEnd: second, autoRenew: false,
      raw: { signedTransactions: ['example-signed-transaction'], status: 'succeeded', payment_id: 'ended-transaction' }
    });
    const ended = await verify(await checkout());
    expect(await list()).toMatchObject([{ id: ended.id, provider: 'apple', status: state.subscriptionStatus }]);
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
  });

  it.each([
    ['a payment that names the first charge', { providerChargeId: 'first-charge' }, 'first-charge', true],
    ['an activation that names no charge', {}, undefined, true],
    ['a payment whose price is no longer sold', { providerChargeId: 'first-charge' }, undefined, false]
  ] as const)('dates a canceled purchase without a charge from %s', async (_name, state, charge, sold) => {
    const { db, checkout, verify, event, list, setTime, changeStatus, config } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending', providerSubscriptionId: 'subscription-waiting'
    });
    const waiting = await verify(await checkout());
    setTime(third);
    await event(waiting, 'event-canceled', third, { subscriptionStatus: 'canceled' });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');

    if (!sold) config.catalog.plans[0].prices.shift();
    setTime(fourth);
    await event(waiting, 'event-paid', second, state);
    setTime('2026-11-05T00:00:00.000Z');
    await event(waiting, 'event-paid-again', second, state);
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'canceled', purchasedAt: fourth }]);
    const [stored] = await db.findMany<BillFnSubscription>({ model: 'subscriptions', where: [], namespace: 'billfn' });
    expect(stored.providerChargeId ?? undefined).toBe(charge);
  });

  it('keeps the access of another purchase when a late payment dates an expired one', async () => {
    const { billfn, checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending', providerSubscriptionId: 'sub-expired', providerChargeId: 'charge-expired'
    });
    const expired = await verify(await checkout());
    await event(expired, 'event-expired', second, { subscriptionStatus: 'expired' });
    const running = await verify(await checkout());
    const ending = { autoRenew: false, currentPeriodStart: first, currentPeriodEnd: second };
    await event(running, 'event-not-renewing', second, ending);
    setTime(third);
    await event(expired, 'event-paid', first, {});
    expect((await list()).find(({ id }) => id === expired.id)).toMatchObject({ status: 'expired', purchasedAt: third });
    await event(running, 'event-repeated', third, ending);
    expect(await billfn.getEntitlements(subject)).toMatchObject({ data: { entitlements: { status: 'active' } } });
  });

  it('dates the purchase from a live read that a newer cancellation overtook', async () => {
    const { checkout, verify, event, list, setTime, changeStatus } = setup();
    const input = await checkout();
    const binding = { providerSubscriptionId: 'subscription-waiting' };
    changeStatus.mockResolvedValueOnce({ ...binding, subscriptionStatus: 'pending', checkoutStatus: 'pending' });
    const waiting = await verify(input);
    setTime(second);
    changeStatus.mockImplementationOnce(async () => {
      await event(waiting, 'event-canceled', third, { subscriptionStatus: 'canceled' });
      return { ...binding, subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerChargeId: 'first-charge', paymentConfirmed: true };
    });
    expect(await verify(input)).toMatchObject({ status: 'canceled', providerChargeId: 'first-charge' });
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'canceled', purchasedAt: second }]);
  });

  it.each(['pending', 'trialing', 'paused'] as const)('dates a %s purchase that a plan change makes active from its next proven payment', async (status) => {
    const { checkout, verify, event, list, setTime, changeStatus, sellPlus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: status, checkoutStatus: 'pending', providerSubscriptionId: 'subscription-waiting'
    });
    const unpaid = await verify(await checkout());
    const changeToPlus = sellPlus();
    setTime(second);
    await changeToPlus(unpaid);
    setTime(third);
    await event(unpaid, 'event-renewed', third, { providerChargeId: 'renewal-charge' });
    expect(await list()).toMatchObject([{ id: unpaid.id, status: 'active', priceId: 'price-plus', purchasedAt: third }]);
  });

  it('dates a plan change that answers with a proven payment and leaves one without proof unknown', async () => {
    const { billfn, checkout, verify, list, setTime, changeStatus, changePlan, sellPlus } = setup();
    sellPlus();
    for (const paymentConfirmed of [undefined, true]) {
      const reference = `subscription-${paymentConfirmed}`;
      changeStatus.mockResolvedValueOnce({ subscriptionStatus: 'pending', checkoutStatus: 'pending', providerSubscriptionId: reference });
      setTime(first);
      const unpaid = await verify(await checkout());
      changePlan.mockResolvedValueOnce({
        operationStatus: 'applied',
        billingState: {
          subscriptionStatus: 'paused', checkoutStatus: 'succeeded', providerSubscriptionId: reference,
          providerChargeId: `charge-${paymentConfirmed}`, paymentConfirmed
        }
      });
      setTime(second);
      await billfn.changeSubscription({ subject, subscriptionId: unpaid.id, targetPriceId: 'price-plus' });
      const entry = (await list()).find(({ id }) => id === unpaid.id);
      expect(entry).toMatchObject({ status: 'paused' });
      expect(entry?.purchasedAt).toBe(paymentConfirmed ? second : undefined);
    }
  });

  it('leaves an active trial undated and dates it from its first proven charge, which later payments keep', async () => {
    const { checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true, providerSubscriptionId: 'sub-trial', providerChargeId: 'charge-of-zero'
    });
    const trial = await verify(await checkout());
    expect(await list()).toMatchObject([{ id: trial.id, status: 'active', autoRenew: true }]);
    setTime(second);
    await event(trial, 'event-updated', second, { paymentConfirmed: undefined });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
    setTime(third);
    await event(trial, 'event-after-trial', third, { providerChargeId: 'charge-after-trial' });
    setTime(fourth);
    await event(trial, 'event-after-trial', third, { providerChargeId: 'charge-after-trial' });
    await event(trial, 'event-renewed', fourth, { providerChargeId: 'charge-of-renewal' });
    expect(await list()).toMatchObject([{ id: trial.id, status: 'active', purchasedAt: third }]);
  });

  it('dates an active purchase from an older payment event that arrives after a newer one', async () => {
    const { checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerSubscriptionId: 'sub-waiting', providerChargeId: 'charge-of-zero'
    });
    const waiting = await verify(await checkout());
    await event(waiting, 'event-updated', third, { paymentConfirmed: undefined });
    setTime(fourth);
    await event(waiting, 'event-paid', second, { providerChargeId: 'first-charge' });
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'active', purchasedAt: fourth }]);
  });

  it.each([
    ['another subscription', { providerSubscriptionId: 'another-subscription' }],
    ['another customer', { raw: { metadata: { billfn_billing_account_id: 'another-account' } } }]
  ])('gives an active purchase no time from the payment of %s', async (_name, state) => {
    const { checkout, verify, event, list, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerSubscriptionId: 'sub-waiting', providerChargeId: 'charge-waiting'
    });
    const waiting = await verify(await checkout());
    await event(waiting, 'event-older', '2026-10-01T00:00:00.000Z', state);
    await event(waiting, 'event-newer', second, state);
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'active' }]);
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
  });

  it.each([
    ['month', 'newer', undefined],
    ['month', 'older', undefined],
    ['year', 'newer', fourth],
    ['year', 'older', fourth]
  ] as const)('reads a %s purchase from the catalog when its row holds no price kind, for a %s payment that names no subscription', async (interval, order, purchasedAt) => {
    const { db, checkout, verify, event, list, setTime, changeStatus } = setup();
    const references = { providerSubscriptionId: interval === 'month' ? 'sub-waiting' : undefined, providerChargeId: 'charge-waiting' };
    changeStatus.mockResolvedValueOnce({ ...references, subscriptionStatus: 'active', checkoutStatus: 'succeeded' });
    const waiting = await verify(await checkout(interval));
    await event(waiting, 'event-updated', second, { paymentConfirmed: undefined });
    const where = [{ field: 'id', operator: 'eq' as const, value: waiting.id }];
    const row = await db.findOne<BillFnSubscription>({ model: 'subscriptions', where, namespace: 'billfn' });
    await db.update<BillFnSubscription>({
      model: 'subscriptions', where, data: { metadata: { ...row?.metadata, [PRICE_KIND_METADATA_KEY]: undefined } }, namespace: 'billfn'
    });
    setTime(fourth);
    await event(waiting, 'event-paid', order === 'newer' ? third : first, { providerSubscriptionId: undefined });
    const [purchase] = await list();
    expect(purchase).toMatchObject({ id: waiting.id, status: 'active' });
    expect(purchase.purchasedAt).toBe(purchasedAt);
  });

  it.each(['year', 'month'] as const)('keeps the access of an account with a newer %s purchase when a payment names no subscription', async (interval) => {
    const { billfn, checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true, currentPeriodStart: first,
      currentPeriodEnd: '2026-12-15T00:00:00.000Z', providerSubscriptionId: 'sub-waiting', providerChargeId: 'charge-waiting'
    });
    const waiting = await verify(await checkout());
    setTime(second);
    const newer = await verify(await checkout(interval));
    const undated = async () => (await list()).find(({ id }) => id === waiting.id);
    const active = { data: { entitlements: { status: 'active', planKey: 'pro' } } };
    setTime(third);
    // As the Dodo package reports such a payment; BILL-133 covers its renewal intent.
    await event(waiting, 'event-unnamed', third, { providerSubscriptionId: undefined, autoRenew: false });
    expect(await undated()).toMatchObject({ status: 'active' });
    expect(await undated()).not.toHaveProperty('purchasedAt');
    expect(await billfn.getEntitlements(subject)).toMatchObject(active);
    setTime(fourth);
    await event(waiting, 'event-paid', fourth, {});
    expect(await undated()).toMatchObject({ status: 'active', autoRenew: true, purchasedAt: fourth });
    expect((await list()).find(({ id }) => id === newer.id)).toMatchObject({ status: 'active', purchasedAt: second });
    expect(await billfn.getEntitlements(subject)).toMatchObject(active);
  });

  it('gives a purchase no time from the payment event of another provider that names the same references', async () => {
    const { config, checkout, verify, event, list, setTime, changeStatus } = setup();
    const binding = { providerSubscriptionId: 'sub-shared', providerChargeId: 'charge-shared' };
    changeStatus.mockResolvedValueOnce({ ...binding, subscriptionStatus: 'active', checkoutStatus: 'succeeded' });
    const waiting = await verify(await checkout());
    const other: BillFnProviderAdapter = {
      ...config.providers.dodo,
      provider: 'stripe',
      parseWebhook: async () => [{
        providerEventId: 'event-of-other-provider', type: 'payment.succeeded', occurredAt: second, signatureVerified: true,
        billingState: { ...binding, subscriptionStatus: 'active', checkoutStatus: 'succeeded', paymentConfirmed: true }, raw: {}
      }]
    };
    const billfn = createBillFn({ ...config, providers: { ...config.providers, stripe: other }, now: () => new Date(second) });
    expect(await billfn.handleWebhook({ provider: 'stripe', rawBody: '{}', headers: new Headers() })).toMatchObject({ ok: true });
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'active' }]);
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
    setTime(third);
    await event(waiting, 'event-paid', third, {});
    expect(await list()).toMatchObject([{ id: waiting.id, purchasedAt: third }]);
  });

  it.each(['canceled', 'expired'] as const)('ends the access with the first %s event while billing events cannot be read', async (status) => {
    const { db, billfn, checkout, verify, event, list, setTime } = setup();
    const purchase = await verify(await checkout());
    const attested = async () => (await db.findMany<{ type: string }>({ model: 'billingEvents', where: [], namespace: 'billfn' }))
      .filter(({ type }) => type.endsWith('.attested')).length;
    const before = await attested();
    const findOne = db.findOne.bind(db);
    const read = vi.spyOn(db, 'findOne').mockImplementation(async (args) => {
      if (args.model === 'billingEvents') throw new Error('billing events cannot be read');
      return findOne(args);
    });
    setTime(second);
    await expect(event(purchase, 'event-renewed', second, { providerChargeId: 'renewal-charge' })).rejects.toThrow('cannot be read');
    await event(purchase, 'event-ended', third, { subscriptionStatus: status, paymentConfirmed: true });
    read.mockRestore();
    expect(await billfn.getEntitlements(subject)).toMatchObject({ data: { entitlements: { status: 'inactive' } } });
    expect(await list()).toMatchObject([{ id: purchase.id, status, purchasedAt: first }]);
    expect(await attested()).toBe(before);
  });

  it.each([
    ['apple', undefined, undefined],
    ['apple', true, first],
    ['dodo', undefined, undefined],
    ['dodo', true, first]
  ] as const)('dates an active %s purchase with paymentConfirmed %s as %s', async (provider, paymentConfirmed, purchasedAt) => {
    const { checkout, verify, list, changeStatus } = setup(provider);
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true, providerSubscriptionId: 'original-transaction',
      providerChargeId: 'first-transaction', providerProductId: 'product-monthly', paymentConfirmed
    });
    const purchase = await verify(await checkout());
    const [entry] = await list();
    expect(entry).toMatchObject({ id: purchase.id, provider, status: 'active' });
    expect(entry.purchasedAt).toBe(purchasedAt);
  });

  it.each([true, false])('gives an ended Apple purchase no late time from an active state without proof, price still sold: %s', async (sold) => {
    const { checkout, verify, event, list, setTime, changeStatus, config } = setup('apple');
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending', providerSubscriptionId: 'original-transaction',
      providerChargeId: 'first-transaction', providerProductId: 'product-monthly'
    });
    const waiting = await verify(await checkout());
    setTime(third);
    await event(waiting, 'event-expired', third, { subscriptionStatus: 'expired' });
    if (!sold) config.catalog.plans[0].prices.shift();
    setTime(fourth);
    await event(waiting, 'event-active', second, { paymentConfirmed: undefined });
    expect((await list())[0]).toMatchObject({ status: 'expired' });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
    await event(waiting, 'event-proven', second, { paymentConfirmed: true });
    expect((await list())[0]).toMatchObject({ status: 'expired', purchasedAt: fourth });
  });

  it('keeps the winning paid time when two instances race to record the same payment', async () => {
    const { db, config, billfn, checkout, verify, list, setTime, changeStatus } = setup();
    const input = await checkout();
    const paidState = {
      providerSubscriptionId: 'race-subscription', providerChargeId: 'race-charge',
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', paymentConfirmed: true
    } as const;
    changeStatus.mockResolvedValueOnce({ ...paidState, subscriptionStatus: 'pending', checkoutStatus: 'pending' });
    const pending = await verify(input);
    changeStatus.mockResolvedValue(paidState);
    const pause = pauseSubscriptionWrite(db, 'active');
    const secondProcess = createBillFn({ ...config, now: () => new Date(third) });
    setTime(second);
    await pause.around(() => verify(input, billfn), async () => {
      expect((await verify(input, secondProcess)).id).toBe(pending.id);
    });
    expect(await list()).toMatchObject([{ id: pending.id, status: 'active', purchasedAt: third }]);
  });

  it('keeps the winning late time when two processes date the same ended purchase, and barely moves its version', async () => {
    const { db, checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending', providerSubscriptionId: 'sub-late', providerChargeId: 'charge-late'
    });
    const late = await verify(await checkout());
    setTime(second);
    await event(late, 'event-expired', second, { subscriptionStatus: 'expired' });
    const pause = pauseSubscriptionWrite(db, 'expired');
    setTime(third);
    await pause.around(() => event(late, 'event-paid', first, {}), async () => {
      setTime(fourth);
      await event(late, 'event-paid-again', first, {});
    });
    expect(await list()).toMatchObject([{ id: late.id, status: 'expired', purchasedAt: fourth }]);
    const [stored] = await db.findMany<BillFnSubscription>({ model: 'subscriptions', where: [], namespace: 'billfn' });
    expect(stored.updatedAt).toBe('2026-11-02T00:00:00.001Z');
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

  it('sends no refund when the price the purchase has now is gone, although its charge paid one still sold', async () => {
    const { config, checkout, verify, refund, sellPlus, refundCharge } = setup();
    const changeToPlus = sellPlus();
    const subscription = await verify(await checkout());
    await changeToPlus(subscription);
    config.catalog.plans.pop();
    const response = await refund({ providerChargeId: subscription.providerChargeId });
    expect(response.ok).toBe(false);
    expect(refundCharge).not.toHaveBeenCalled();
  });

  it('keeps the original paid time through a plan change and reauthorizes a stored refund with its original price', async () => {
    const { billfn, checkout, verify, refund, list, setTime, authorize, sellPlus } = setup();
    sellPlus();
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

  it('authorizes a first refund with the price its charge paid after a plan change that kept the charge', async () => {
    const { checkout, verify, event, refund, list, setTime, authorize, sellPlus } = setup();
    const purchase = await verify(await checkout());
    const changeToPlus = sellPlus();
    setTime(second);
    // The provider announces the new price before its answer to the change arrives.
    await changeToPlus(purchase, () => event(purchase, 'event-plan-changed', second, {}, 'price-plus'));
    setTime(third);
    await event(purchase, 'event-updated', third, { raw: { billfnChargePrice: { priceId: 'false-price' } } }, 'price-plus');
    expect(await list()).toMatchObject([{ planKey: 'plus', priceId: 'price-plus', purchasedAt: first }]);

    const amount = { mode: 'custom', amount: 100 } as const;
    expect((await refund({ ...amount, providerChargeId: purchase.providerChargeId })).status).toBe(200);
    expect(authorize.mock.lastCall?.[0]).toMatchObject({
      planKey: 'pro', priceId: 'price-monthly', priceKind: 'subscription', interval: 'month', purchasedAt: first
    });
    setTime(fourth);
    await event(purchase, 'event-renewed', fourth, { providerChargeId: 'renewal-charge' }, 'price-plus');
    expect((await refund({ ...amount, providerChargeId: 'renewal-charge' })).status).toBe(200);
    expect(authorize.mock.lastCall?.[0]).toMatchObject({ planKey: 'plus', priceId: 'price-plus', purchasedAt: first });
  });

  it('names no price for a charge when the provider reports another plan without saying which one the charge paid', async () => {
    const { checkout, verify, event, refund, setTime, authorize, sellPlus } = setup();
    const purchase = await verify(await checkout());
    sellPlus();
    setTime(second);
    await event(purchase, 'event-plan-changed', second, {}, 'price-plus');
    expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
    const authorized = authorize.mock.lastCall?.[0];
    expect(authorized).toMatchObject({ providerChargeId: purchase.providerChargeId, purchasedAt: first });
    for (const field of ['planKey', 'priceId', 'priceKind', 'interval']) expect(authorized).not.toHaveProperty(field);
  });

  it('ignores a charge price that provider or checkout metadata planted before this version', async () => {
    const { db, checkout, verify, refund, authorize } = setup();
    const purchase = await verify(await checkout());
    await db.update<BillFnSubscription>({
      model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: purchase.id }], namespace: 'billfn',
      data: {
        metadata: {
          ...purchase.metadata,
          billfnChargePrice: { providerChargeId: purchase.providerChargeId, planKey: 'false-plan', priceId: 'false-price' }
        }
      }
    });
    expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
    expect(authorize.mock.lastCall?.[0]).toMatchObject({ planKey: 'pro', priceId: 'price-monthly', purchasedAt: first });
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
    authorize.mockClear();
    await refund(body);
    expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({ planKey: 'pro', priceId: 'price-monthly', purchasedAt: first }));
  });
});
