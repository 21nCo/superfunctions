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
    subscription: BillFnSubscription, id: string, occurredAt: string, state: Partial<BillFnVerifiedBillingState>, priceId?: string,
    checkoutReferenceId?: string
  ) {
    webhookEvents = [{
      providerEventId: id, type: 'subscription.updated', occurredAt, signatureVerified: true, priceId,
      ...(checkoutReferenceId ? { checkoutReferenceId, checkoutReferenceSource: 'provider' } : {}),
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
  function sell(planKey: string) {
    catalog.plans.push({
      ...catalog.plans[0], planKey, prices: [{ ...month, priceId: `price-${planKey}`, providerProductId: `product-${planKey}` }]
    });
  }
  /** Adds a second plan and returns a call that moves the subscription to it while the provider keeps its charge. */
  function sellPlus() {
    sell('plus');
    return async (subscription: BillFnSubscription, duringCall?: () => Promise<void>, targetPriceId = 'price-plus') => {
      changePlan.mockImplementationOnce(async ({ providerSubscriptionId }) => {
        await duringCall?.();
        return {
          operationStatus: 'applied',
          billingState: { subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true, providerSubscriptionId }
        };
      });
      const response = await billfn.changeSubscription({ subject, subscriptionId: subscription.id, targetPriceId });
      expect(response.ok).toBe(true);
    };
  }
  const list = (owner = subject) => billfn.services.subscriptions.list({ subject: owner });
  const setTime = (at: string) => { time = at; };
  return { db, config, billfn, month, year, checkout, verify, event, refund, list, setTime, changeStatus, changePlan, sell, sellPlus, authorize, refundCharge };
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

/** Makes BillFn's reads of the billing events or its writes of a subscription's facts fail until the returned call. */
function breakBillingEvents(db: ReturnType<typeof setup>['db'], failing: 'read' | 'written', failure: Error) {
  const { findOne, create } = { findOne: db.findOne.bind(db), create: db.create.bind(db) };
  const spy = failing === 'read'
    ? vi.spyOn(db, 'findOne').mockImplementation(async (args) => {
        if (args.model === 'billingEvents') throw failure;
        return findOne(args);
      })
    : vi.spyOn(db, 'create').mockImplementation(async (args) => {
        if (String((args.data as { type?: unknown }).type).endsWith('.attested')) throw failure;
        return create(args);
      });
  return () => spy.mockRestore();
}

function expectNoPrice(authorized: BillFnRefundAuthorizationInput | undefined, { providerChargeId }: BillFnSubscription) {
  expect(authorized).toMatchObject({ providerChargeId, currency: 'USD' });
  for (const field of ['planKey', 'priceId', 'priceKind', 'interval']) expect(authorized).not.toHaveProperty(field);
  // The charge is still the one that paid the subscription first, whatever its price was.
  expect(authorized).toHaveProperty('purchasedAt', first);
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

  it.each(['pending', 'failed'] as const)('sets the paid time after an initial %s state and ignores forged metadata', async (status) => {
    const { checkout, verify, event, list, setTime, changeStatus } = setup();
    const input = await checkout('year', subject, { [PURCHASED_AT_METADATA_KEY]: spoofedAt });
    changeStatus.mockResolvedValueOnce({ subscriptionStatus: status, checkoutStatus: 'pending', providerChargeId: 'charge-waiting' });
    const unpaid = await verify(input);
    expect((await list())[0]).toMatchObject({ id: unpaid.id, status, createdAt: first });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');

    setTime(second);
    await event(unpaid, 'event-paid', second, { raw: { [PURCHASED_AT_METADATA_KEY]: spoofedAt } });
    expect((await list())[0]).toMatchObject({ id: unpaid.id, status: 'active', createdAt: first, purchasedAt: second });
    setTime(third);
    await event(unpaid, 'event-paid', second, {});
    await event(unpaid, 'event-paid-again', third, { raw: { [PURCHASED_AT_METADATA_KEY]: fourth } });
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
      subscriptionStatus: 'pending', checkoutStatus: 'pending', providerChargeId: 'unpaid-charge'
    });
    const unpaid = await verify(await checkout('year'));
    setTime(third);
    expect((await billfn.cancelSubscription({ subject, subscriptionId: unpaid.id })).ok).toBe(true);
    expect((await list())[0]).toMatchObject({ id: unpaid.id, status: 'canceled' });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
  });

  it('requires payment proof when Dodo reports a canceled purchase with a linked charge', async () => {
    const { checkout, verify, list, setTime, changeStatus } = setup();
    const input = await checkout('year');
    const binding = { providerChargeId: 'charge-waiting' };
    changeStatus.mockResolvedValueOnce({ ...binding, subscriptionStatus: 'pending', checkoutStatus: 'pending' });
    const unpaid = await verify(input);

    setTime(second);
    changeStatus.mockResolvedValueOnce({
      ...binding, subscriptionStatus: 'canceled', checkoutStatus: 'succeeded',
      raw: { payment_id: binding.providerChargeId, status: 'succeeded' }
    });
    await verify(input);
    expect(await list()).toMatchObject([{ id: unpaid.id, status: 'canceled' }]);
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
  });

  it.each([
    ['an ended term', { subscriptionStatus: 'expired', checkoutStatus: 'failed' }],
    ['a refunded transaction', { subscriptionStatus: 'canceled', checkoutStatus: 'succeeded' }]
  ] as const)('leaves the time unknown for %s in the shape the Apple package answers with', async (_name, state) => {
    const { checkout, verify, list, changeStatus } = setup('apple');
    changeStatus.mockResolvedValueOnce({
      ...state, providerSubscriptionId: 'original-transaction', providerChargeId: 'ended-transaction',
      providerProductId: 'product-yearly', currentPeriodStart: first, currentPeriodEnd: second, autoRenew: false,
      raw: { signedTransactions: ['example-signed-transaction'], status: 'succeeded', payment_id: 'ended-transaction' }
    });
    const ended = await verify(await checkout('year'));
    expect(await list()).toMatchObject([{ id: ended.id, provider: 'apple', status: state.subscriptionStatus }]);
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
  });

  it.each([
    ['another charge', { providerChargeId: 'another-charge' }],
    ['another customer', { raw: { metadata: { billfn_billing_account_id: 'another-account' } } }],
    ['another customer, reported by its refund', { billfnBillingAccountId: 'another-account', subscriptionStatus: 'canceled', paymentConfirmed: true }]
  ] as const)('gives a purchase no time from the payment of %s', async (_name, state) => {
    const { checkout, verify, event, list, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending', providerSubscriptionId: 'sub-waiting', providerChargeId: 'charge-waiting'
    });
    const waiting = await verify(await checkout('year'));
    // Its checkout finds the purchase also when the charge is not the one it waits for.
    const deliver = (id: string, occurredAt: string) =>
      event(waiting, id, occurredAt, { ...state, providerSubscriptionId: undefined }, undefined, waiting.providerCheckoutId);
    await deliver('event-older', '2026-10-01T00:00:00.000Z');
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'pending' }]);
    await deliver('event-newer', second);
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'subscriptionStatus' in state ? state.subscriptionStatus : 'active' }]);
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
  });

  it.each([['month', undefined], ['year', third]] as const)('reads the kind of a %s purchase from the catalog when its row holds none', async (interval, purchasedAt) => {
    const { db, checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({
      subscriptionStatus: 'pending', checkoutStatus: 'pending', providerChargeId: 'charge-waiting',
      providerSubscriptionId: interval === 'month' ? 'sub-waiting' : undefined
    });
    const waiting = await verify(await checkout(interval));
    const where = [{ field: 'id', operator: 'eq' as const, value: waiting.id }];
    await db.update<BillFnSubscription>({
      model: 'subscriptions', where, data: { metadata: { ...waiting.metadata, [PRICE_KIND_METADATA_KEY]: undefined } }, namespace: 'billfn'
    });
    setTime(third);
    await event(waiting, 'event-paid', third, { providerSubscriptionId: undefined });
    const [purchase] = await list();
    expect(purchase).toMatchObject({ id: waiting.id, status: 'active' });
    expect(purchase.purchasedAt).toBe(purchasedAt);
  });

  it('dates a subscription only from a proven first payment, and shows no time once a payment turns it into a one-time purchase', async () => {
    const { db, checkout, verify, event, list, setTime, changeStatus } = setup();
    const paid = await verify(await checkout());
    changeStatus.mockResolvedValueOnce({ subscriptionStatus: 'pending', checkoutStatus: 'pending', providerSubscriptionId: 'sub-waiting', providerChargeId: 'charge-waiting' });
    const waiting = await verify(await checkout());
    const switched = new Set<string>();
    const untimed = async () => {
      for (const entry of await list()) {
        if (entry.id === paid.id && !switched.has(entry.id)) expect(entry.purchasedAt).toBe(first);
        else expect(entry).not.toHaveProperty('purchasedAt');
      }
      for (const row of await db.findMany<BillFnSubscription>({ model: 'subscriptions', where: [], namespace: 'billfn' })) {
        if (row.id === paid.id) expect(row.metadata?.[PURCHASED_AT_METADATA_KEY]).toMatchObject({ purchasedAt: first });
        else expect(row.metadata?.[PURCHASED_AT_METADATA_KEY]).toBeUndefined();
      }
    };
    await untimed();
    for (const subscription of [paid, waiting]) {
      setTime(second);
      await event(subscription, `event-renewed-${subscription.id}`, second, {});
      await untimed();
      switched.add(subscription.id);
      setTime(third);
      await event(subscription, `event-switched-${subscription.id}`, third, { providerSubscriptionId: undefined }, 'price-yearly');
      await untimed();
      setTime(fourth);
      await event(subscription, `event-paid-again-${subscription.id}`, fourth, { providerSubscriptionId: undefined }, 'price-yearly');
      await untimed();
    }
    expect(await list()).toMatchObject([{ priceId: 'price-yearly', priceKind: 'one_time' }, { priceId: 'price-yearly', priceKind: 'one_time' }]);
  });

  it('gives a purchase no time from the payment event of another provider that names the same charge', async () => {
    const { config, checkout, verify, event, list, setTime, changeStatus } = setup();
    const binding = { providerChargeId: 'charge-shared' };
    changeStatus.mockResolvedValueOnce({ ...binding, subscriptionStatus: 'pending', checkoutStatus: 'pending' });
    const waiting = await verify(await checkout('year'));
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
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'pending' }]);
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
    setTime(third);
    await event(waiting, 'event-paid', third, {});
    expect(await list()).toMatchObject([{ id: waiting.id, purchasedAt: third }]);
  });

  it.each([
    ['read', 'canceled'], ['read', 'expired'], ['written', 'canceled'], ['written', 'expired']
  ] as const)('ends the access with the first delivery while billing events cannot be %s, for a %s purchase', async (failing, status) => {
    const { db, billfn, checkout, verify, event, list, setTime, changeStatus } = setup();
    // Its proof comes only with the notice that ends it, so this write has a new fact to record.
    changeStatus.mockResolvedValueOnce({ subscriptionStatus: 'pending', checkoutStatus: 'pending', providerChargeId: 'charge-waiting' });
    const waiting = await verify(await checkout('year'));
    const paid = await verify(await checkout('year'));
    const attested = async () => (await db.findMany<{ type: string }>({ model: 'billingEvents', where: [], namespace: 'billfn' }))
      .filter(({ type }) => type.endsWith('.attested')).length;
    const before = await attested();
    const failure = new Error(`billing events cannot be ${failing}`);
    const repair = breakBillingEvents(db, failing, failure);
    setTime(second);
    await expect(event(waiting, 'event-paid', second, {})).rejects.toThrow(failure);
    await event(paid, 'event-ended', third, { subscriptionStatus: status, paymentConfirmed: true });
    await event(waiting, 'event-ended-unpaid', third, { subscriptionStatus: status, paymentConfirmed: true });
    repair();
    expect(await billfn.getEntitlements(subject)).toMatchObject({ data: { entitlements: { status: 'inactive' } } });
    const entries = await list();
    expect(entries.map((entry) => entry.status)).toEqual([status, status]);
    expect(entries.find(({ id }) => id === paid.id)).toMatchObject({ purchasedAt: first });
    expect(entries.find(({ id }) => id === waiting.id)).not.toHaveProperty('purchasedAt');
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
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerSubscriptionId: provider === 'apple' ? 'original-transaction' : undefined,
      providerChargeId: 'first-transaction', providerProductId: 'product-yearly', paymentConfirmed
    });
    const purchase = await verify(await checkout('year'));
    const [entry] = await list();
    expect(entry).toMatchObject({ id: purchase.id, provider, status: 'active' });
    expect(entry.purchasedAt).toBe(purchasedAt);
  });

  it('keeps the winning paid time when two instances race to record the same payment', async () => {
    const { db, config, billfn, checkout, verify, list, setTime, changeStatus } = setup();
    const input = await checkout('year');
    const paidState = {
      providerChargeId: 'race-charge',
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

  it('leaves imported and forged legacy payment times unknown even after later verified updates', async () => {
    const { db, billfn, checkout, verify, event, list, setTime, refund, authorize } = setup();
    const original = await verify(await checkout('year'));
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
    await event(legacy, 'legacy-paid-again', third, { raw: { [PURCHASED_AT_METADATA_KEY]: spoofedAt } });
    setTime(fourth);
    await event(accepted, 'import-renewed', fourth, { raw: { [PURCHASED_AT_METADATA_KEY]: spoofedAt } });
    const rows = await list();
    expect(rows.map(({ id }) => id)).toEqual([accepted.id, legacy.id]);
    for (const row of rows) expect(row).not.toHaveProperty('purchasedAt');
  });

  it.each([
    ['an older process', undefined],
    ['a provider package that sends no proof', 'active'],
    ['a provider package that sends no proof, after its refund', 'canceled']
  ] as const)('leaves the paid time unknown when %s already stored the purchase as paid', async (_name, status) => {
    const { db, checkout, verify, event, list, setTime, changeStatus } = setup();
    const waiting = { subscriptionStatus: 'pending', checkoutStatus: 'pending', providerChargeId: 'charge-waiting' } as const;
    const inputs = [await checkout('year'), await checkout('year')];
    // One purchase is stored while it waits for its payment, the other one is stored first in its later state.
    changeStatus.mockResolvedValueOnce(waiting);
    const pending = await verify(inputs[0]);
    setTime(second);
    if (status) {
      await event(pending, 'event-paid', second, { subscriptionStatus: status });
      changeStatus.mockResolvedValueOnce({ ...waiting, subscriptionStatus: status, checkoutStatus: 'succeeded', providerChargeId: 'charge-direct' });
      await verify(inputs[1]);
    } else {
      await db.update<BillFnSubscription>({
        model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: pending.id }],
        data: { status: 'active', updatedAt: second }, namespace: 'billfn'
      });
    }
    const undated = async () => {
      const entries = await list();
      expect(entries).toHaveLength(status ? 2 : 1);
      for (const entry of entries) expect(entry).not.toHaveProperty('purchasedAt');
    };
    await undated();

    setTime(third);
    for (const { id, providerChargeId } of await db.findMany<BillFnSubscription>({ model: 'subscriptions', where: [], namespace: 'billfn' })) {
      await event({ ...pending, providerChargeId }, `event-paid-again-${id}`, third, {});
    }
    await undated();
    for (const [index, charge] of ['charge-waiting', 'charge-direct'].entries()) {
      if (index && !status) continue;
      changeStatus.mockResolvedValueOnce({ ...waiting, subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerChargeId: charge, paymentConfirmed: true });
      await verify(inputs[index]);
    }
    await undated();
    setTime(fourth);
    for (const providerChargeId of ['charge-waiting', ...(status ? ['charge-direct'] : [])]) {
      await event({ ...pending, providerChargeId }, `event-refunded-${providerChargeId}`, fourth, { subscriptionStatus: 'canceled', paymentConfirmed: true });
    }
    await undated();
  });

  it('dates a purchase at checkout verification once its payment is through, also when an older event comes after it', async () => {
    const { checkout, verify, event, list, setTime, changeStatus } = setup();
    const input = await checkout('year');
    changeStatus.mockResolvedValueOnce({ subscriptionStatus: 'pending', checkoutStatus: 'pending', providerChargeId: 'charge-waiting' });
    const waiting = await verify(input);
    // A read of the open payment is newer than this event, so the purchase stays as it is until the next verification.
    await event(waiting, 'event-paid', '2026-10-31T00:00:00.000Z', {});
    expect((await list())[0]).toMatchObject({ status: 'pending' });
    expect((await list())[0]).not.toHaveProperty('purchasedAt');
    setTime(second);
    changeStatus.mockResolvedValue({ subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerChargeId: 'charge-waiting', paymentConfirmed: true });
    await verify(input);
    setTime(third);
    await event(waiting, 'event-older', first, { subscriptionStatus: 'pending', checkoutStatus: 'pending' });
    await verify(input);
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'active', purchasedAt: second }]);
  });

  it('gives a purchase that was canceled while its payment was open no time from a payment event that comes after that', async () => {
    const { checkout, verify, event, list, setTime, changeStatus } = setup();
    changeStatus.mockResolvedValueOnce({ subscriptionStatus: 'pending', checkoutStatus: 'pending', providerChargeId: 'charge-waiting' });
    const waiting = await verify(await checkout('year'));
    setTime(third);
    await event(waiting, 'event-canceled', third, { subscriptionStatus: 'canceled' });
    setTime(fourth);
    await event(waiting, 'event-paid', second, {});
    expect(await list()).toMatchObject([{ id: waiting.id, status: 'canceled' }]);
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
      { id: monthly.id, status: 'expired' },
      { id: yearly.id, status: 'canceled', purchasedAt: second }
    ]);
    expect((await list())[0]).toHaveProperty('purchasedAt', first);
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

  it('reauthorizes a stored refund with its original price after a plan change, with the paid time of its charge', async () => {
    const { billfn, checkout, verify, refund, list, setTime, authorize, sellPlus } = setup();
    sellPlus();
    const original = await verify(await checkout());
    const body = { providerChargeId: original.providerChargeId, idempotencyKey: 'partial-refund', mode: 'custom', amount: 100 } as const;
    setTime(second);
    expect((await refund(body)).status).toBe(200);
    setTime(third);
    expect((await billfn.changeSubscription({ subject, subscriptionId: original.id, targetPriceId: 'price-plus' })).ok).toBe(true);
    expect(await list()).toMatchObject([{ id: original.id, planKey: 'plus', priceId: 'price-plus' }]);
    expect((await refund(body)).status).toBe(200);
    const target = { priceId: 'price-monthly', planKey: 'pro', priceKind: 'subscription', interval: 'month' };
    expect(authorize.mock.calls.map(([input]) => input)).toMatchObject([target, target]);
    for (const [input] of authorize.mock.calls) expect(input).toHaveProperty('purchasedAt', first);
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
    expect(await list()).toMatchObject([{ planKey: 'plus', priceId: 'price-plus' }]);

    const amount = { mode: 'custom', amount: 100 } as const;
    expect((await refund({ ...amount, providerChargeId: purchase.providerChargeId })).status).toBe(200);
    expect(authorize.mock.lastCall?.[0]).toMatchObject({
      planKey: 'pro', priceId: 'price-monthly', priceKind: 'subscription', interval: 'month'
    });
    setTime(fourth);
    await event(purchase, 'event-renewed', fourth, { providerChargeId: 'renewal-charge' }, 'price-plus');
    expect((await refund({ ...amount, providerChargeId: 'renewal-charge' })).status).toBe(200);
    expect(authorize.mock.lastCall?.[0]).toMatchObject({ planKey: 'plus', priceId: 'price-plus' });
  });

  it('names no price for a charge when the provider reports another plan without saying which one the charge paid', async () => {
    const { checkout, verify, event, refund, setTime, authorize, sellPlus } = setup();
    const purchase = await verify(await checkout());
    sellPlus();
    setTime(second);
    await event(purchase, 'event-plan-changed', second, {}, 'price-plus');
    expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
    expectNoPrice(authorize.mock.lastCall?.[0], purchase);
  });

  it.each([
    ['written', 'expired'], ['written', 'canceled'], ['read', 'expired']
  ] as const)('names no price for a charge when billing events cannot be %s while an %s notice names another plan', async (failing, status) => {
    const { db, billfn, checkout, verify, event, refund, list, setTime, authorize, sellPlus } = setup();
    const purchase = await verify(await checkout());
    sellPlus();
    setTime(second);
    const repair = breakBillingEvents(db, failing, new Error(`billing events cannot be ${failing}`));
    await event(purchase, 'event-ended', second, { subscriptionStatus: status }, 'price-plus');
    repair();
    expect(await list()).toMatchObject([{ status, priceId: 'price-plus' }]);
    expect(await billfn.getEntitlements(subject)).toMatchObject({ data: { entitlements: { status: 'inactive' } } });
    const partial = { providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 } as const;
    expect((await refund(partial)).status).toBe(200);
    expectNoPrice(authorize.mock.lastCall?.[0], purchase);
    // Later writes that can record it again, with this price and with the first one, leave it unknown.
    for (const [index, priceId] of ['price-plus', 'price-monthly'].entries()) {
      setTime([third, fourth][index]);
      await event(purchase, `event-later-${index}`, [third, fourth][index], {}, priceId);
      expect((await refund(partial)).status).toBe(200);
      expectNoPrice(authorize.mock.lastCall?.[0], purchase);
    }
  });

  it.each(['written', 'read'] as const)('keeps the known price of a charge when billing events cannot be %s while an expiry names another plan', async (failing) => {
    const { db, checkout, verify, event, refund, list, setTime, authorize, sellPlus } = setup();
    const purchase = await verify(await checkout('year'));
    await sellPlus()(purchase);
    setTime(second);
    const repair = breakBillingEvents(db, failing, new Error(`billing events cannot be ${failing}`));
    await event(purchase, 'event-expired', second, { subscriptionStatus: 'expired' }, 'price-monthly');
    repair();
    expect(await list()).toMatchObject([{ status: 'expired', priceId: 'price-monthly' }]);
    expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
    expect(authorize.mock.lastCall?.[0]).toMatchObject({ planKey: 'pro', priceId: 'price-yearly', priceKind: 'one_time', interval: 'year' });
  });

  it('gives access back at once when the price of a charge is unknown and cannot be recorded', async () => {
    const { db, billfn, checkout, verify, event, refund, list, setTime, authorize, sellPlus } = setup();
    const purchase = await verify(await checkout());
    sellPlus();
    const create = db.create.bind(db);
    vi.spyOn(db, 'create').mockImplementation(async (args) => {
      if ((args.data as { type?: unknown }).type === 'billfn.charge_price.attested') throw new Error('billing events cannot be written');
      return create(args);
    });
    setTime(second);
    await event(purchase, 'event-expired', second, { subscriptionStatus: 'expired' }, 'price-plus');
    setTime(third);
    await event(purchase, 'event-active', third, {}, 'price-plus');
    expect(await list()).toMatchObject([{ status: 'active', priceId: 'price-plus' }]);
    expect(await billfn.getEntitlements(subject)).toMatchObject({ data: { entitlements: { status: 'active' } } });
    expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
    expectNoPrice(authorize.mock.lastCall?.[0], purchase);
  });

  it('gives access back at once when the price of a charge is unknown and billing events cannot be read', async () => {
    const { db, billfn, checkout, verify, event, list, setTime, sellPlus } = setup();
    const purchase = await verify(await checkout());
    sellPlus();
    setTime(second);
    await event(purchase, 'event-expired', second, { subscriptionStatus: 'expired' }, 'price-plus');
    const repair = breakBillingEvents(db, 'read', new Error('billing events cannot be read'));
    setTime(third);
    await event(purchase, 'event-active', third, {}, 'price-plus');
    repair();
    expect(await list()).toMatchObject([{ status: 'active', priceId: 'price-plus' }]);
    expect(await billfn.getEntitlements(subject)).toMatchObject({ data: { entitlements: { status: 'active' } } });
  });

  it('stores a plan change the provider made when the price of its charge cannot be recorded, and names none for a refund', async () => {
    const { db, checkout, verify, refund, list, setTime, authorize, changePlan, sellPlus, refundCharge } = setup();
    const purchase = await verify(await checkout());
    const changeToPlus = sellPlus();
    const repair = breakBillingEvents(db, 'written', new Error('billing events cannot be written'));
    setTime(second);
    await changeToPlus(purchase);
    repair();
    expect(changePlan).toHaveBeenCalledTimes(1);
    expect(await list()).toMatchObject([{ status: 'active', planKey: 'plus', priceId: 'price-plus' }]);
    // The host is asked without a price and can refuse; nothing is then sent to the provider.
    authorize.mockReturnValueOnce(false);
    expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).ok).toBe(false);
    expectNoPrice(authorize.mock.lastCall?.[0], purchase);
    expect(refundCharge).not.toHaveBeenCalled();
  });

  it('stores a plan change the provider made when the recorded price of its charge cannot be read, and keeps that price', async () => {
    const { db, checkout, verify, refund, list, setTime, authorize, sell, sellPlus } = setup();
    const purchase = await verify(await checkout());
    const change = sellPlus();
    sell('max');
    await change(purchase);
    const repair = breakBillingEvents(db, 'read', new Error('billing events cannot be read'));
    setTime(second);
    await change(purchase, undefined, 'price-max');
    repair();
    expect(await list()).toMatchObject([{ status: 'active', planKey: 'max', priceId: 'price-max' }]);
    expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
    expect(authorize.mock.lastCall?.[0]).toMatchObject({ planKey: 'pro', priceId: 'price-monthly' });
  });

  it('names no price for a charge when the provider reports a third plan while BillFn changes to another', async () => {
    const { checkout, verify, event, refund, list, setTime, authorize, sell, sellPlus } = setup();
    const purchase = await verify(await checkout());
    const changeToPlus = sellPlus();
    sell('max');
    setTime(second);
    await changeToPlus(purchase, () => event(purchase, 'event-other-plan', second, {}, 'price-max'));
    expect(await list()).toMatchObject([{ planKey: 'plus', priceId: 'price-plus' }]);
    expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
    expectNoPrice(authorize.mock.lastCall?.[0], purchase);
  });

  it('names no price for a charge when the provider reports a third plan and then the one BillFn changes to', async () => {
    const { checkout, verify, event, refund, list, setTime, authorize, sell, sellPlus } = setup();
    const purchase = await verify(await checkout());
    const changeToPlus = sellPlus();
    sell('max');
    setTime(third);
    await changeToPlus(purchase, async () => {
      await event(purchase, 'event-other-plan', second, {}, 'price-max');
      await event(purchase, 'event-asked-plan', third, {}, 'price-plus');
    });
    expect(await list()).toMatchObject([{ planKey: 'plus', priceId: 'price-plus' }]);
    expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
    expectNoPrice(authorize.mock.lastCall?.[0], purchase);
  });

  it('names no price for a charge whose stored price lost its proof, also after later plan changes', async () => {
    const { db, checkout, verify, event, refund, setTime, authorize, sellPlus } = setup();
    const purchase = await verify(await checkout());
    const changeToPlus = sellPlus();
    await changeToPlus(purchase);
    await db.deleteMany({
      model: 'billingEvents', where: [{ field: 'type', operator: 'eq', value: 'billfn.charge_price.attested' }], namespace: 'billfn'
    });
    const refundNamesNoPrice = async () => {
      expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
      expectNoPrice(authorize.mock.lastCall?.[0], purchase);
    };
    await refundNamesNoPrice();
    setTime(second);
    await event(purchase, 'event-changed-back', second, {}, 'price-monthly');
    await refundNamesNoPrice();
    setTime(third);
    await changeToPlus(purchase);
    await refundNamesNoPrice();
  });

  it('names the price of a purchase that an earlier version stored without a charge price', async () => {
    const { db, checkout, verify, event, refund, setTime, authorize } = setup();
    const purchase = await verify(await checkout());
    await db.update<BillFnSubscription>({
      model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: purchase.id }], data: { metadata: {} }, namespace: 'billfn'
    });
    const refundNamesPrice = async () => {
      expect((await refund({ providerChargeId: purchase.providerChargeId, mode: 'custom', amount: 100 })).status).toBe(200);
      expect(authorize.mock.lastCall?.[0]).toMatchObject({ planKey: 'pro', priceId: 'price-monthly', priceKind: 'subscription', interval: 'month' });
    };
    await refundNamesPrice();
    setTime(second);
    await event(purchase, 'event-updated', second, {});
    await refundNamesPrice();
  });

  it('names no price for a charge whose stored price provider or checkout metadata planted before this version', async () => {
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
    expectNoPrice(authorize.mock.lastCall?.[0], purchase);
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
    const target = { priceId: 'price-monthly', planKey: 'pro', priceKind: 'subscription', interval: 'month' };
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
    expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({ planKey: 'pro', priceId: 'price-monthly' }));
  });
});
