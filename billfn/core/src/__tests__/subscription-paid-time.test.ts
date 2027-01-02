import { createHash } from 'node:crypto';
import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it, vi } from 'vitest';
import { PURCHASED_AT_METADATA_KEY } from '../entitlement-source.js';
import { createBillFn } from '../index.js';
import type {
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnRefundAuthorizationInput,
  BillFnSubscription,
  BillFnVerifiedBillingState,
  BillingInterval
} from '../types.js';
import { providerSubscriptionId, subject as paymentOrderSubject, subscriber } from './payment-order-fixture.js';
import { pauseStoreCall } from './refund-fixture.js';

const subject = { principalId: 'account-owner' };
const nov1 = '2026-11-01T00:00:00.000Z';
const nov2 = '2026-11-02T00:00:00.000Z';
const nov3 = '2026-11-03T00:00:00.000Z';
const nov4 = '2026-11-04T00:00:00.000Z';
const dec1 = '2026-12-01T00:00:00.000Z';
const jan1 = '2027-01-01T00:00:00.000Z';

type State = Partial<BillFnVerifiedBillingState>;

const active = { subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true } as const;
/** As a provider names a subscription before it confirmed any payment. */
const unpaid: State = { ...active, paymentConfirmed: false };
const paid = (providerChargeId: string): State => ({ ...active, providerChargeId, paymentConfirmed: true });
/** A package from before the value: it reports the charge and does not say whether it was paid. */
const silent = (providerChargeId: string): State => ({ ...active, providerChargeId });

/** Where core keeps the paid time of a subscription, apart from that of a one-time purchase. */
const RECURRING_PURCHASE_KEY = 'billfnRecurringPurchase';
const legacyProofType = 'billfn.purchase_time.attested';

function legacyProofId({ id, createdAt }: BillFnSubscription, purchasedAt: string | null) {
  const digest = createHash('sha256').update(JSON.stringify([id, createdAt, legacyProofType, purchasedAt])).digest('base64url');
  return `evt_subscription_fact_${digest}`;
}

function setup(beforeVerificationReturns?: (state: State) => Promise<void>) {
  const db = memoryAdapter({ debug: false });
  const month = {
    priceId: 'price-monthly', provider: 'dodo', providerProductId: 'product-monthly',
    currency: 'USD', amount: 1000, kind: 'subscription', interval: 'month'
  } as const;
  const catalog = {
    plans: [{
      productKey: 'app', planKey: 'pro', displayName: 'Pro', features: {}, limits: {},
      prices: [
        month,
        { ...month, priceId: 'price-larger', providerProductId: 'product-larger' },
        { ...month, priceId: 'price-yearly', providerProductId: 'product-yearly', kind: 'one_time' as const, interval: 'year' as const },
        { ...month, priceId: 'price-lifetime', providerProductId: 'product-lifetime', kind: 'one_time' as const, interval: 'lifetime' as const }
      ]
    }]
  };
  let time = nov1;
  let verified: State = unpaid;
  let events: BillFnParsedWebhookEvent[] = [];
  const authorize = vi.fn<(input: BillFnRefundAuthorizationInput) => boolean>(() => true);
  const provider: BillFnProviderAdapter = {
    provider: 'dodo',
    capabilities: {
      createCheckout: true, verifyCheckout: true, cancelSubscription: true, syncSubscription: false,
      restorePurchases: false, webhookIngestion: true, refundCharge: true, importSubscription: true
    },
    createCheckout: async ({ checkoutSessionId }) => ({ status: 'requires_action', providerCheckoutId: `checkout-${checkoutSessionId}` }),
    verifyCheckout: async ({ checkoutSession, price }) => {
      const state: BillFnVerifiedBillingState = {
        subscriptionStatus: 'active', checkoutStatus: 'succeeded',
        ...(price.kind === 'subscription' ? { providerSubscriptionId: `sub-${checkoutSession.checkoutSessionId}` } : {}),
        ...verified, raw: { ...checkoutSession.metadata }
      };
      await beforeVerificationReturns?.(state);
      return state;
    },
    cancelSubscription: async () => null,
    importSubscription: async ({ providerReference }) => ({
      ...active, paymentConfirmed: false, providerSubscriptionId: providerReference, providerProductId: month.providerProductId
    }),
    parseWebhook: async () => events,
    refundCharge: async () => ({ operationStatus: 'applied', providerRefundId: 'refund-example' })
  };
  const config = { db, catalog, providers: { dodo: provider }, auth: { resolveSubject: () => subject }, refunds: { authorize } };
  const instance = (now: () => Date) => createBillFn({ ...config, now });
  const billfn = instance(() => new Date(time));

  async function checkout(interval: BillingInterval = 'month') {
    const response = await billfn.createCheckout({ subject, planKey: 'pro', provider: 'dodo', interval });
    if (!response.ok) throw new Error('checkout failed');
    return response.data.checkoutSession.checkoutSessionId;
  }
  /** Verifies a checkout with this provider answer at this time. */
  async function verify(checkoutSessionId: string, state: State, at: string, by = billfn) {
    time = at;
    verified = state;
    const response = await by.verifyCheckout({ subject, checkoutSessionId });
    if (!response.ok) throw new Error('verification failed');
    return response.data.subscription;
  }
  /** Stores a new monthly subscription from a checkout verified on November 1. */
  const start = async (state: State = unpaid) => verify(await checkout(), state, nov1);
  /** Delivers an event about the subscription at `at`; `occurredAt` is earlier for a late one. */
  async function event(
    subscription: BillFnSubscription, at: string, state: State,
    { occurredAt = at, id = `event-${at}-${state.providerChargeId}`, type = 'payment.succeeded', priceId, by = billfn }:
      Pick<BillFnParsedWebhookEvent, 'occurredAt' | 'priceId'> & { id?: string; type?: string; by?: typeof billfn } = {}
  ) {
    time = at;
    const raw = state.raw ?? {};
    events = [{
      providerEventId: id, type, occurredAt, signatureVerified: true, priceId,
      checkoutReferenceId: typeof raw.checkout_session_id === 'string' ? raw.checkout_session_id : undefined,
      billingState: { ...active, providerSubscriptionId: subscription.providerSubscriptionId, ...state }, raw: { data: raw }
    }];
    expect((await by.handleWebhook({ provider: 'dodo', rawBody: '{}', headers: new Headers() })).ok).toBe(true);
  }
  const oneTimePayment = (subscription: BillFnSubscription, at: string, charge: string, product: string) => event(subscription, at, {
    ...paid(charge), providerSubscriptionId: undefined, autoRenew: false,
    raw: { subscription_id: null, product_cart: [{ product_id: product, quantity: 1 }], checkout_session_id: subscription.providerCheckoutId }
  });
  const row = async (id: string) => {
    const found = await db.findOne<BillFnSubscription>({
      model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: id }], namespace: 'billfn'
    });
    if (!found) throw new Error('subscription missing');
    return found;
  };
  /** Another version of core stores this: it moves the row and leaves the metadata key it does not know as it is. */
  async function olderCoreStores(id: string, data: Partial<BillFnSubscription>) {
    await db.update<BillFnSubscription>({
      model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: id }], data, namespace: 'billfn'
    });
  }
  /** BILL-109's persisted timestamp and event, before purchase marks carried proof of a particular charge. */
  async function storeLegacyDate(subscription: BillFnSubscription, purchasedAt: string | null) {
    const { id: subscriptionId, createdAt, billingAccountId } = subscription;
    const id = legacyProofId(subscription, purchasedAt);
    await db.deleteMany({ model: 'billingEvents', where: [{ field: 'id', operator: 'eq', value: id }], namespace: 'billfn' });
    await db.create({ model: 'billingEvents', data: {
      id, type: legacyProofType, billingAccountId, createdAt, payload: { subscriptionId }
    }, namespace: 'billfn' });
    await olderCoreStores(subscriptionId, { metadata: {
      ...subscription.metadata, [PURCHASED_AT_METADATA_KEY]: { subscriptionId, purchasedAt }
    } });
  }
  /** BILL-109 core moves the row to another charge: it records the charge it drops and leaves the date as it is. */
  async function legacyCoreReplacesCharge(id: string, at: string, data?: Partial<BillFnSubscription>) {
    const { provider, billingAccountId, providerChargeId } = await row(id);
    await db.create({ model: 'replacedProviderReferences', data: {
      id: `replaced-${providerChargeId}`, provider, providerReference: providerChargeId, subscriptionId: id, billingAccountId,
      replacedAt: at, createdAt: at, updatedAt: at
    }, namespace: 'billfn' });
    if (data) await olderCoreStores(id, { ...data, updatedAt: at });
  }
  const list = () => billfn.services.subscriptions.list({ subject });
  const paidTime = async (id: string) => (await list()).find((entry) => entry.id === id)?.purchasedAt;
  async function refundTime(providerChargeId: string) {
    const response = await billfn.router.handle(new Request('https://billing.example.test/billfn/subscriptions/refund', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerChargeId, mode: 'custom', amount: 100 })
    }));
    expect(response.status).toBe(200);
    return authorize.mock.lastCall?.[0].purchasedAt;
  }
  return { db, billfn, instance, checkout, verify, start, event, oneTimePayment, row, olderCoreStores, storeLegacyDate, legacyCoreReplacesCharge, list, paidTime, refundTime };
}

describe('paid time and charge regressions', () => {
  it('keeps a one-time paid date when the provider later names its first charge', async () => {
    const { checkout, verify, olderCoreStores, paidTime, refundTime } = setup();
    const session = await checkout('year');
    const purchase = await verify(session, { ...unpaid, paymentConfirmed: true, autoRenew: false }, nov1);
    expect(purchase.providerChargeId).toBeFalsy();
    expect(await paidTime(purchase.id)).toBe(nov1);

    await olderCoreStores(purchase.id, { providerChargeId: 'charge-year', updatedAt: nov2 });
    expect(await paidTime(purchase.id)).toBe(nov1);
    expect(await refundTime('charge-year')).toBe(nov1);
  });

  it('attests a pending one-time purchase in the format older workers read', async () => {
    const { db, checkout, verify, row } = setup();
    const purchase = await verify(await checkout('year'), {
      subscriptionStatus: 'pending', checkoutStatus: 'pending', providerChargeId: 'charge-year'
    }, nov1);
    expect((await row(purchase.id)).metadata?.[PURCHASED_AT_METADATA_KEY]).toMatchObject({
      subscriptionId: purchase.id, purchasedAt: null
    });
    const proof = await db.findOne({
      model: 'billingEvents', where: [{ field: 'id', operator: 'eq', value: legacyProofId(purchase, null) }], namespace: 'billfn'
    });
    expect(proof).toMatchObject({ type: legacyProofType, billingAccountId: purchase.billingAccountId });
  });

  it('keeps the one-time date when a failed replacement write leaves the original charge', async () => {
    const { checkout, verify, storeLegacyDate, legacyCoreReplacesCharge, row, paidTime, refundTime } = setup();
    const purchase = await verify(await checkout('year'), { ...paid('charge-year'), autoRenew: false }, nov1);
    await storeLegacyDate(purchase, nov1);
    await legacyCoreReplacesCharge(purchase.id, nov2);

    expect((await row(purchase.id)).providerChargeId).toBe('charge-year');
    expect(await paidTime(purchase.id)).toBe(nov1);
    expect(await refundTime('charge-year')).toBe(nov1);
  });

  it('leaves the paid time absent when an overtaken checkout read proves a charge the row does not hold', async () => {
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { checkout, verify, event, row, paidTime } = setup(async (state) => {
      if (state.providerChargeId === 'charge-retry') {
        paused.resolve();
        await resume.promise;
      }
    });
    const session = await checkout();
    const subscription = await verify(session, { ...unpaid, providerChargeId: 'charge-open' }, nov1);
    const read = verify(session, { ...paid('charge-retry'), replacedUnpaidChargeId: 'charge-open' }, nov2);
    try {
      await Promise.race([paused.promise, read]);
      await event(subscription, nov3, active, { type: 'subscription.active' });
    } finally {
      resume.resolve();
      await read;
    }

    expect((await row(subscription.id)).providerChargeId).toBe('charge-open');
    expect(await paidTime(subscription.id)).toBeUndefined();
  });
});

describe('paid time of a subscription that renews', () => {
  describe('stays unknown when the first payment was not seen', () => {
    it.each([
      ['no charge', unpaid],
      ['the open first charge', { ...unpaid, providerChargeId: 'charge-first' }],
      ['a free charge', { ...active, providerChargeId: 'charge-free', paymentConfirmed: 'nothing_charged' }]
    ] as const)('because an older version of core handled it, after a state with %s', async (_name, state) => {
      const { start, event, olderCoreStores, paidTime } = setup();
      const { id, ...subscription } = await start(state);
      await olderCoreStores(id, { status: 'active', providerChargeId: 'charge-first', updatedAt: nov2 });
      await event({ id, ...subscription }, dec1, paid('charge-renewal'));
      expect(await paidTime(id)).toBeUndefined();
      await event({ id, ...subscription }, jan1, paid('charge-second-renewal'));
      expect(await paidTime(id)).toBeUndefined();
    });

    it('because an older version of core moved the charge on before the notice of the first payment came', async () => {
      const { start, event, olderCoreStores, paidTime } = setup();
      const subscription = await start();
      await event(subscription, nov3, active, { type: 'subscription.active' });
      await olderCoreStores(subscription.id, { providerChargeId: 'charge-renewal', updatedAt: nov4 });
      await event(subscription, dec1, paid('charge-first'), { occurredAt: nov2 });
      expect(await paidTime(subscription.id)).toBeUndefined();
      await event(subscription, jan1, paid('charge-second-renewal'));
      expect(await paidTime(subscription.id)).toBeUndefined();
    });

    it.each([
      ['from the start', silent('charge-first')],
      ['after a state that said unpaid', unpaid]
    ])('because the provider package sent no proof for it, %s', async (_name, state) => {
      const { start, event, paidTime } = setup();
      const subscription = await start(state);
      await event(subscription, nov2, silent('charge-first'));
      await event(subscription, dec1, paid('charge-renewal'));
      expect(await paidTime(subscription.id)).toBeUndefined();
    });

    it('because an older version of core moved a failed purchase to active', async () => {
      const { start, event, olderCoreStores, paidTime } = setup();
      const subscription = await start({
        subscriptionStatus: 'failed', checkoutStatus: 'failed', providerChargeId: 'charge-first', paymentConfirmed: 'nothing_charged'
      });
      await olderCoreStores(subscription.id, { status: 'active', updatedAt: nov2 });
      await event(subscription, dec1, paid('charge-renewal'));
      expect(await paidTime(subscription.id)).toBeUndefined();
    });

    it('because the row was stored before this version', async () => {
      const { start, event, olderCoreStores, paidTime } = setup();
      const subscription = await start(paid('charge-first'));
      await olderCoreStores(subscription.id, { metadata: {} });
      await event(subscription, nov2, unpaid);
      await event(subscription, dec1, paid('charge-renewal'));
      expect(await paidTime(subscription.id)).toBeUndefined();
    });

    it('because the subscription was imported', async () => {
      const { billfn, checkout, verify, event, paidTime } = setup();
      // Another purchase creates the account.
      const { billingAccountId } = await verify(await checkout('year'), paid('charge-year'), nov1);
      const imported = await billfn.services.subscriptions.import({
        billingAccountId, planKey: 'pro', provider: 'dodo', providerSubscriptionId: 'sub-imported', operator: { id: 'test-operator' }
      });
      if (!imported.ok) throw new Error('import failed');
      const { subscription } = imported.data;
      await event(subscription, dec1, paid('charge-renewal'));
      await event(subscription, jan1, paid('charge-second-renewal'));
      expect(await paidTime(subscription.id)).toBeUndefined();
    });
  });

  it('is the time of the first payment for a subscription that is active before it', async () => {
    const { start, event, paidTime } = setup();
    const subscription = await start({ ...unpaid, providerChargeId: 'charge-first' });
    expect(await paidTime(subscription.id)).toBeUndefined();
    await event(subscription, nov2, unpaid);
    await event(subscription, nov3, paid('charge-first'));
    expect(await paidTime(subscription.id)).toBe(nov3);
  });

  describe.each<[string, State]>([
    ['pending', { subscriptionStatus: 'pending', checkoutStatus: 'pending', paymentConfirmed: false }],
    ['failed', { subscriptionStatus: 'failed', checkoutStatus: 'failed', paymentConfirmed: false }],
    ['failed with a declined charge', { subscriptionStatus: 'failed', checkoutStatus: 'failed', paymentConfirmed: 'nothing_charged' }]
  ])('for a subscription first stored as %s', (_name, state) => {
    const first = { ...state, providerChargeId: 'charge-first' };

    it.each([
      ['says that nothing is paid yet', unpaid],
      ['does not speak of a payment', active]
    ])('comes with the paid charge after an active notice that %s', async (_notice, notice) => {
      const { start, event, row, paidTime } = setup();
      const { id, ...subscription } = await start(first);
      const before = (await row(id)).metadata?.[RECURRING_PURCHASE_KEY];
      expect(before).toMatchObject({ purchasedAt: null, providerChargeId: 'charge-first', waiting: true });
      await event({ id, ...subscription }, nov2, notice, { type: 'subscription.active' });
      expect((await row(id)).metadata?.[RECURRING_PURCHASE_KEY]).toEqual({ ...before as object, waiting: false });
      expect(await paidTime(id)).toBeUndefined();
      await event({ id, ...subscription }, nov3, paid('charge-first'));
      await event({ id, ...subscription }, dec1, paid('charge-renewal'));
      expect(await paidTime(id)).toBe(nov3);
    });

    it('comes with the paid charge before the active notice', async () => {
      const { start, event, paidTime } = setup();
      const subscription = await start(first);
      await event(subscription, nov2, paid('charge-first'));
      await event(subscription, nov3, unpaid, { type: 'subscription.active' });
      expect(await paidTime(subscription.id)).toBe(nov2);
    });

    it('stays unknown when an older version of core stored the active notice', async () => {
      const { start, event, olderCoreStores, row, paidTime } = setup();
      const subscription = await start(first);
      await olderCoreStores(subscription.id, { status: 'active', updatedAt: nov2 });
      expect((await row(subscription.id)).metadata?.[RECURRING_PURCHASE_KEY]).toMatchObject({ waiting: true });
      await event(subscription, nov3, paid('charge-first'));
      expect(await paidTime(subscription.id)).toBeUndefined();
    });
  });

  it('stays unknown when another charge than the open one is paid after the active notice', async () => {
    const { start, event, paidTime } = setup();
    const subscription = await start({ ...unpaid, subscriptionStatus: 'pending', checkoutStatus: 'pending', providerChargeId: 'charge-first' });
    await event(subscription, nov2, unpaid, { type: 'subscription.active' });
    await event(subscription, dec1, paid('charge-renewal'));
    expect(await paidTime(subscription.id)).toBeUndefined();
  });

  it('is set at once when the first payment is proven at checkout, also for one that already ended', async () => {
    const { start, paidTime } = setup();
    for (const subscriptionStatus of ['active', 'canceled', 'expired'] as const) {
      const subscription = await start({ ...paid(`charge-${subscriptionStatus}`), subscriptionStatus });
      expect(await paidTime(subscription.id)).toBe(nov1);
    }
  });

  it('is missing after a failed first charge and comes with the charge that replaces it', async () => {
    const { checkout, verify, event, paidTime } = setup();
    const session = await checkout();
    const failed = await verify(session, {
      subscriptionStatus: 'failed', checkoutStatus: 'failed', providerChargeId: 'charge-failed', paymentConfirmed: 'nothing_charged'
    }, nov1);
    expect(await paidTime(failed.id)).toBeUndefined();
    const retried = await verify(session, { ...unpaid, providerChargeId: 'charge-retry' }, nov2);
    expect(retried.id).toBe(failed.id);
    expect(await paidTime(failed.id)).toBeUndefined();
    await event(retried, nov3, paid('charge-retry'));
    expect(await paidTime(failed.id)).toBe(nov3);
  });

  it.each([
    ['a trial', { subscriptionStatus: 'trialing', checkoutStatus: 'succeeded', paymentConfirmed: false }],
    ['a payment of zero', { ...active, providerChargeId: 'charge-free', paymentConfirmed: 'nothing_charged' }]
  ] as const)('comes with the first real charge after %s', async (_name, state) => {
    const { start, event, paidTime } = setup();
    const subscription = await start(state);
    await event(subscription, nov2, state);
    // A read that only knows that nothing is paid yet does not reopen the free charge.
    await event(subscription, nov3, { ...unpaid, providerChargeId: 'providerChargeId' in state ? state.providerChargeId : undefined });
    expect(await paidTime(subscription.id)).toBeUndefined();
    await event(subscription, dec1, paid('charge-real'));
    expect(await paidTime(subscription.id)).toBe(dec1);
    await event(subscription, jan1, paid('charge-renewal'));
    expect(await paidTime(subscription.id)).toBe(dec1);
  });

  describe('with a renewal notice that names its charge before the payment event does', () => {
    /** A customer whose trial's free payment is stored; the provider then names and proves charges of the subscription. */
    async function afterTrial() {
      const env = await subscriber(false, false);
      const named = (state: State) => ({ subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true, providerSubscriptionId, ...state }) as const;
      env.verify = async () => named({ providerChargeId: 'charge-free', paymentConfirmed: 'nothing_charged' });
      await env.verifyCheckout();
      const send = (type: string) => async (at: string, state: State) => {
        env.now = at;
        await env.deliver(named(state), at, type);
        return (await env.billfn.services.subscriptions.list({ subject: paymentOrderSubject }))[0].purchasedAt;
      };
      return { stored: env.stored, renewed: send('subscription.renewed'), succeeded: send('payment.succeeded') };
    }

    it('comes with the proof of that charge, and the next renewal does not move it', async () => {
      const { stored, renewed, succeeded } = await afterTrial();
      expect(await renewed(nov2, silent('charge-first'))).toBeUndefined();
      expect((await stored()).providerChargeId).toBe('charge-first');
      // A repeated notice, and one that names no charge, leave the charge open.
      expect(await renewed(nov3, silent('charge-first'))).toBeUndefined();
      expect(await renewed(nov3, active)).toBeUndefined();
      expect(await succeeded(nov4, paid('charge-first'))).toBe(nov4);
      expect(await renewed(dec1, silent('charge-second'))).toBe(nov4);
      expect(await succeeded(jan1, paid('charge-second'))).toBe(nov4);
    });

    it('is the time of the payment event when that comes first', async () => {
      const { renewed, succeeded } = await afterTrial();
      expect(await succeeded(nov2, paid('charge-first'))).toBe(nov2);
      expect(await renewed(nov3, silent('charge-first'))).toBe(nov2);
    });

    it.each([['the notice', true], ['the payment', false]])('stays unknown when that proof never comes and the next renewal does, %s first', async (_name, noticeFirst) => {
      const { stored, renewed, succeeded } = await afterTrial();
      await renewed(nov2, silent('charge-first'));
      if (noticeFirst) await renewed(dec1, silent('charge-second'));
      expect(await succeeded(dec1, paid('charge-second'))).toBeUndefined();
      expect(await renewed(jan1, silent('charge-second'))).toBeUndefined();
      expect((await stored()).providerChargeId).toBe('charge-second');
      expect(await succeeded(jan1, paid('charge-first'))).toBeUndefined();
    });
  });

  it('dates a productless payment without a separate subscription event or a plan change', async () => {
    const { start, event, list } = setup();
    const subscription = await start();
    await event(subscription, nov2, paid('charge-first'));
    expect(await list()).toMatchObject([{ id: subscription.id, priceId: subscription.priceId, purchasedAt: nov2 }]);
  });

  it.each(['provider order', 'payment delivered first'] as const)('does not move with a renewal, a repeated or late event, a refund, a plan change or the end (%s)', async (order) => {
    const { start, event, list, paidTime, refundTime } = setup();
    const subscription = await start();
    await event(subscription, nov2, paid('charge-first'), { id: 'event-first' });
    const unmoved = async () => expect(await paidTime(subscription.id)).toBe(nov2);
    await event(subscription, nov3, paid('charge-first'), { id: 'event-first', occurredAt: nov2 });
    await event(subscription, nov3, paid('charge-first'), { id: 'event-first-again' });
    await unmoved();
    expect(await refundTime('charge-first')).toBeUndefined();
    await unmoved();
    const renew = () => event(subscription, dec1, paid('charge-renewal'));
    if (order === 'payment delivered first') await renew();
    await event(subscription, order === 'provider order' ? nov4 : dec1, {
      ...unpaid, raw: { product_id: 'product-larger' }
    }, { type: 'subscription.plan_changed', occurredAt: nov4 });
    await unmoved();
    if (order === 'provider order') await renew();
    expect(await list()).toMatchObject([{ priceId: 'price-larger' }]);
    await event(subscription, dec1, unpaid, { id: 'event-late', occurredAt: nov1 });
    await unmoved();
    await event(subscription, jan1, { subscriptionStatus: 'canceled' });
    expect(await list()).toMatchObject([{ status: 'canceled' }]);
    await unmoved();
  });

  it('comes from a payment event that a newer state overtook, and changes nothing else', async () => {
    const { start, event, row, paidTime } = setup();
    const subscription = await start();
    await event(subscription, nov3, { subscriptionStatus: 'expired', checkoutStatus: 'failed' });
    const before = await row(subscription.id);
    await event(subscription, nov4, paid('charge-first'), { occurredAt: nov2 });
    expect(await paidTime(subscription.id)).toBe(nov4);
    expect(await row(subscription.id)).toMatchObject({ status: 'expired', canceledAt: before.canceledAt, providerChargeId: 'charge-first' });
    const dated = await row(subscription.id);
    await event(subscription, dec1, paid('charge-first'), { id: 'event-late-again', occurredAt: nov2 });
    expect(await row(subscription.id)).toEqual(dated);
  });

  it('comes from an overtaken payment also after a free charge, and a later renewal does not take its place', async () => {
    const { start, event, row, paidTime } = setup();
    const subscription = await start({ ...active, providerChargeId: 'charge-free', paymentConfirmed: 'nothing_charged' });
    await event(subscription, nov3, active);
    const { updatedAt } = await row(subscription.id);
    await event(subscription, nov4, paid('charge-real'), { occurredAt: nov2 });
    expect(await paidTime(subscription.id)).toBe(nov4);
    // An ended subscription is ordered by this time, so recording the payment moves it by the smallest step only.
    expect(Date.parse((await row(subscription.id)).updatedAt) - Date.parse(updatedAt)).toBe(1);
    await event(subscription, dec1, paid('charge-renewal'));
    expect(await paidTime(subscription.id)).toBe(nov4);
  });

  it('lists the time of the first positive charge that arrived after a newer state update, and gives refunds none', async () => {
    const { start, event, row, paidTime, refundTime } = setup();
    const subscription = await start({ ...active, providerChargeId: 'charge-free', paymentConfirmed: 'nothing_charged' });
    await event(subscription, nov3, active);
    await event(subscription, nov4, paid('charge-real'), { occurredAt: nov2 });

    expect(await row(subscription.id)).toMatchObject({ providerChargeId: 'charge-real', status: 'active' });
    expect(await paidTime(subscription.id)).toBe(nov4);
    expect(await refundTime('charge-real')).toBeUndefined();
  });

  it('keeps the current unpaid charge when a zero payment from the trial arrives late', async () => {
    const { start, event, row, paidTime } = setup();
    const subscription = await start();
    await event(subscription, nov3, { ...unpaid, providerChargeId: 'charge-first' });
    await event(subscription, nov4, { ...active, providerChargeId: 'charge-free', paymentConfirmed: 'nothing_charged' }, { occurredAt: nov2 });
    expect((await row(subscription.id)).providerChargeId).toBe('charge-first');
    await event(subscription, dec1, paid('charge-first'));
    expect(await paidTime(subscription.id)).toBe(dec1);
  });

  it('does not date a charge from another provider checkout', async () => {
    const { start, event, paidTime } = setup();
    const subscription = await start({ ...unpaid, providerChargeId: 'charge-first' });
    const proof = paid('charge-first');
    await event(subscription, nov2, { ...proof, paymentProviderCheckoutId: 'checkout-other' });
    expect(await paidTime(subscription.id)).toBeUndefined();
    await event(subscription, nov3, { ...proof, paymentProviderCheckoutId: subscription.providerCheckoutId });
    expect(await paidTime(subscription.id)).toBe(nov3);
  });

  it('stays listed beside a one-time time that another writer left in the row, and refunds get neither', async () => {
    const { start, event, row, olderCoreStores, paidTime, refundTime } = setup();
    const subscription = await start(paid('charge-first'));
    const { id } = subscription;
    const { metadata } = await row(id);
    await olderCoreStores(id, {
      metadata: { ...metadata, [PURCHASED_AT_METADATA_KEY]: { subscriptionId: id, purchasedAt: nov3 } }
    });
    expect(await paidTime(id)).toBe(nov1);
    expect(await refundTime('charge-first')).toBeUndefined();
    await event(subscription, dec1, paid('charge-renewal'));
    expect(await paidTime(id)).toBe(nov1);
    expect(await refundTime('charge-renewal')).toBeUndefined();
  });

  it('stays unknown when an overtaken event names a charge without saying whether it was paid', async () => {
    const { start, event, paidTime } = setup();
    const subscription = await start({ ...active, providerChargeId: 'charge-free', paymentConfirmed: 'nothing_charged' });
    await event(subscription, nov3, active);
    await event(subscription, nov4, silent('charge-first'), { occurredAt: nov2 });
    await event(subscription, dec1, paid('charge-renewal'));
    expect(await paidTime(subscription.id)).toBeUndefined();
  });

  it('stays unknown after a late notice that names another billing account', async () => {
    const { start, event, paidTime } = setup();
    const purchase = await start({ ...active, providerChargeId: 'charge-free', paymentConfirmed: 'nothing_charged' });
    await event(purchase, nov3, active);
    await event(purchase, nov4, {
      ...paid('charge-other'),
      raw: { metadata: { billfn_billing_account_id: 'test-other-account' } }
    }, { occurredAt: nov2 });
    expect(await paidTime(purchase.id)).toBeUndefined();
    await event(purchase, dec1, paid('charge-first'));
    expect(await paidTime(purchase.id)).toBeUndefined();
  });

  it('does not treat claimed proof from a pending state as an unpaid mark', async () => {
    const { start, event, row, paidTime } = setup();
    const purchase = await start({
      ...paid('charge-first'), subscriptionStatus: 'pending', checkoutStatus: 'pending'
    });
    expect((await row(purchase.id)).metadata?.[PURCHASED_AT_METADATA_KEY]).toBeUndefined();
    await event(purchase, nov2, paid('charge-first'));
    expect(await paidTime(purchase.id)).toBeUndefined();
  });

  it.each([false, true])('dates a retry that replaced the marked unpaid charge (webhook first: %s)', async (byWebhook) => {
    const { checkout, verify, event, paidTime } = setup();
    const session = await checkout();
    const purchase = await verify(session, { ...unpaid, providerChargeId: 'charge-first' }, nov1);
    const replacement = { ...paid('charge-retry'), replacedUnpaidChargeId: 'charge-first' };
    if (byWebhook) await event(purchase, nov2, { ...replacement, paymentProviderCheckoutId: purchase.providerCheckoutId });
    else await verify(session, replacement, nov2);
    expect(await paidTime(purchase.id)).toBe(nov2);
  });

  it.each<[string, State]>([
    ['is still processing', unpaid],
    ['was declined at first', { ...active, paymentConfirmed: 'nothing_charged' }]
  ])('comes from a checkout retry that %s when it is first seen', async (_name, state) => {
    const { checkout, verify, event, paidTime } = setup();
    const session = await checkout();
    const purchase = await verify(session, { ...unpaid, providerChargeId: 'charge-first' }, nov1);
    await verify(session, { ...state, providerChargeId: 'charge-retry', replacedUnpaidChargeId: 'charge-first' }, nov2);
    expect(await paidTime(purchase.id)).toBeUndefined();
    await verify(session, paid('charge-retry'), nov3);
    expect(await paidTime(purchase.id)).toBe(nov3);
    await event(purchase, dec1, paid('charge-renewal'));
    expect(await paidTime(purchase.id)).toBe(nov3);
  });

  it('stays unknown when an unpaid retry replaced another charge than the open one', async () => {
    const { checkout, verify, paidTime } = setup();
    const session = await checkout();
    const purchase = await verify(session, { ...unpaid, providerChargeId: 'charge-first' }, nov1);
    await verify(session, { ...unpaid, providerChargeId: 'charge-retry', replacedUnpaidChargeId: 'charge-other' }, nov2);
    await verify(session, paid('charge-retry'), nov3);
    expect(await paidTime(purchase.id)).toBeUndefined();
  });

  it.each<[string, State]>([
    ['names no subscription', { providerSubscriptionId: undefined }],
    ['names another billing account', { raw: { metadata: { billfn_billing_account_id: 'another-account' } } }]
  ])('does not come from a payment that %s', async (_name, state) => {
    const { start, event, paidTime } = setup();
    const subscription = await start({ ...unpaid, providerChargeId: 'charge-first' });
    await event(subscription, nov2, { ...paid('charge-first'), ...state });
    expect(await paidTime(subscription.id)).toBeUndefined();
    await event(subscription, nov3, paid('charge-first'));
    expect(await paidTime(subscription.id)).toBe(nov3);
  });

  it('is one time when two processes store the same payment', async () => {
    const { db, instance, checkout, verify, paidTime } = setup();
    const session = await checkout();
    const subscription = await verify(session, { ...unpaid, providerChargeId: 'charge-first' }, nov1);
    const pause = pauseStoreCall(({ model, data }) => model === 'subscriptions' && data?.status === 'active');
    const updateMany = db.updateMany.bind(db);
    vi.spyOn(db, 'updateMany').mockImplementation(async (args) => {
      await pause.hook(args);
      return updateMany(args);
    });
    await pause.around(() => verify(session, paid('charge-first'), nov2), async () => {
      await verify(session, paid('charge-first'), nov2, instance(() => new Date(nov3)));
    });
    expect(await paidTime(subscription.id)).toBe(nov3);
  });

  it('ignores a time or a mark that provider metadata names', async () => {
    const { start, event, paidTime } = setup();
    const subscription = await start(silent('charge-first'));
    for (const [at, purchasedAt] of [[nov2, '2020-01-01T00:00:00.000Z'], [nov3, null]] as const) {
      await event(subscription, at, {
        ...silent('charge-first'),
        raw: { [PURCHASED_AT_METADATA_KEY]: { subscriptionId: subscription.id, purchasedAt, priceKind: 'subscription', providerChargeId: 'charge-first' } }
      });
    }
    await event(subscription, dec1, paid('charge-first'));
    expect(await paidTime(subscription.id)).toBeUndefined();
  });

  it('ignores a mark that an older version of core copied from provider metadata', async () => {
    const { start, event, olderCoreStores, paidTime } = setup();
    const subscription = await start(silent('charge-first'));
    const planted = { subscriptionId: subscription.id, priceKind: 'subscription', providerChargeId: 'charge-first' };
    await olderCoreStores(subscription.id, { metadata: { [PURCHASED_AT_METADATA_KEY]: { ...planted, purchasedAt: nov1 } } });
    expect(await paidTime(subscription.id)).toBeUndefined();
    await olderCoreStores(subscription.id, { metadata: { [PURCHASED_AT_METADATA_KEY]: { ...planted, purchasedAt: null } } });
    await event(subscription, dec1, paid('charge-renewal'));
    expect(await paidTime(subscription.id)).toBeUndefined();
  });

  it.each(['a renewal', 'an overtaken plan change', 'an overtaken first charge', 'an overtaken checkout read'])('keeps the stored record when core writes %s', async (write) => {
    // Written like a record of an earlier run, so this also holds for a version of core that does not know the key.
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { checkout, verify, event, row, olderCoreStores } = setup(async (state) => {
      if (state.providerChargeId === 'charge-read') {
        paused.resolve();
        await resume.promise;
      }
    });
    const session = await checkout();
    const subscription = await verify(session, active, nov1);
    const { id, providerSubscriptionId, metadata } = subscription;
    const record = { purchasedAt: nov1, providerSubscriptionId, providerChargeId: 'charge-first', chargeOpen: false, waiting: false };
    await olderCoreStores(id, { metadata: { ...metadata, [RECURRING_PURCHASE_KEY]: record } });
    const before = await row(id);
    if (write === 'a renewal') {
      await event(subscription, dec1, silent('charge-renewal'));
      expect((await row(id)).providerChargeId).toBe('charge-renewal');
    } else if (write === 'an overtaken checkout read') {
      const read = verify(session, silent('charge-read'), nov2);
      try {
        await Promise.race([paused.promise, read]);
        await event(subscription, nov3, active, { type: 'subscription.active' });
      } finally {
        resume.resolve();
        await read;
      }
      expect((await row(id)).providerChargeId).toBe('charge-read');
    } else {
      await event(subscription, nov3, active, { type: 'subscription.active' });
      if (write === 'an overtaken plan change') {
        await event(subscription, nov4, { ...active, raw: { product_id: 'product-larger' } }, { type: 'subscription.plan_changed', occurredAt: nov2 });
        expect((await row(id)).priceId).toBe('price-larger');
      } else {
        await event(subscription, nov4, silent('charge-first'), { occurredAt: nov2, type: 'payment.updated' });
        expect((await row(id)).providerChargeId).toBe('charge-first');
      }
    }
    const after = await row(id);
    expect(after.updatedAt).not.toBe(before.updatedAt);
    expect(after.metadata?.[RECURRING_PURCHASE_KEY]).toEqual(record);
  });

  it('never shows the time of one kind of price on the other, in either direction', async () => {
    const { start, checkout, verify, event, oneTimePayment, row, list } = setup();
    const monthly = await start(paid('charge-month'));
    const yearly = await verify(await checkout('year'), { ...paid('charge-year'), autoRenew: false }, nov2);
    const entry = async (id: string) => (await list()).find((purchase) => purchase.id === id);
    expect(await entry(monthly.id)).toMatchObject({ priceKind: 'subscription', purchasedAt: nov1 });
    expect(await entry(yearly.id)).toMatchObject({ priceKind: 'one_time', purchasedAt: nov2 });

    await oneTimePayment(monthly, nov3, 'charge-later-year', 'product-yearly');
    const renewing = { ...yearly, providerSubscriptionId: 'sub-after-year' };
    await event(renewing, nov4, { ...silent('charge-year'), raw: { product_id: 'product-monthly' } }, { type: 'subscription.active' });
    await event(renewing, dec1, paid('charge-later-month'));
    expect(await entry(monthly.id)).toMatchObject({ priceKind: 'one_time' });
    expect(await entry(monthly.id)).not.toHaveProperty('purchasedAt');
    expect(await entry(yearly.id)).toMatchObject({ priceKind: 'subscription' });
    expect(await entry(yearly.id)).not.toHaveProperty('purchasedAt');
    // Each row still holds only the time it was first stored with, under the key of that kind.
    const [first, second] = [(await row(monthly.id)).metadata, (await row(yearly.id)).metadata];
    expect(first?.[RECURRING_PURCHASE_KEY]).toMatchObject({ purchasedAt: nov1 });
    expect(first?.[PURCHASED_AT_METADATA_KEY]).toBeUndefined();
    expect(second?.[PURCHASED_AT_METADATA_KEY]).toMatchObject({ purchasedAt: nov2 });
    expect(second?.[RECURRING_PURCHASE_KEY]).toBeUndefined();
  });

  it('comes with the first payment also after a late notice that the active subscription was waiting for it', async () => {
    const { start, event, paidTime } = setup();
    const subscription = await start();
    await event(subscription, nov3, unpaid, { type: 'subscription.active' });
    await event(subscription, nov3, { ...unpaid, subscriptionStatus: 'pending', checkoutStatus: 'pending' }, {
      type: 'subscription.updated', id: 'event-late-pending', occurredAt: nov2
    });
    await event(subscription, nov4, paid('charge-first'));
    expect(await paidTime(subscription.id)).toBe(nov4);
  });

  it('does not hold up a late notice that takes access away when billing events cannot be read', async () => {
    const { db, start, event, row, paidTime } = setup();
    const subscription = await start();
    await event(subscription, nov3, active, { type: 'subscription.active' });
    const findOne = db.findOne.bind(db);
    const broken = vi.spyOn(db, 'findOne').mockImplementation(async (args) => {
      if (args.model === 'billingEvents') throw new Error('billing events cannot be read');
      return findOne(args);
    });
    await event(subscription, nov4, {
      ...unpaid, subscriptionStatus: 'expired', checkoutStatus: 'failed', raw: { product_id: 'product-larger' }
    }, { type: 'subscription.plan_changed', occurredAt: nov2 });
    broken.mockRestore();
    expect(await row(subscription.id)).toMatchObject({ status: 'active', priceId: 'price-larger' });
    await event(subscription, dec1, paid('charge-first'));
    expect(await paidTime(subscription.id)).toBe(dec1);
  });

  it('is listed for a running monthly subscription beside that of a later yearly purchase', async () => {
    const { start, event, checkout, verify, list } = setup();
    const monthly = await start();
    await event(monthly, nov2, paid('charge-month'));
    const yearly = await verify(await checkout('year'), { ...paid('charge-year'), autoRenew: false }, nov3);
    await event(monthly, dec1, paid('charge-renewal'));
    expect(await list()).toMatchObject([
      { id: monthly.id, priceKind: 'subscription', status: 'active', purchasedAt: nov2 },
      { id: yearly.id, priceKind: 'one_time', status: 'active', purchasedAt: nov3 }
    ]);
  });

  it('does not go to the refund check, neither with the charge that set it nor with a renewal', async () => {
    const { start, event, paidTime, refundTime } = setup();
    const subscription = await start(paid('charge-first'));
    expect(await refundTime('charge-first')).toBeUndefined();
    await event(subscription, dec1, paid('charge-renewal'));
    expect(await refundTime('charge-renewal')).toBeUndefined();
    expect(await paidTime(subscription.id)).toBe(nov1);
  });

  it.each([false, true])('does not show a one-time date while the purchase is a subscription, and keeps it for the one-time price (BILL-109 date: %s)', async (legacy) => {
    const { checkout, verify, event, oneTimePayment, row, list, paidTime, refundTime, storeLegacyDate } = setup();
    const purchase = await verify(await checkout('year'), { ...paid('charge-year'), autoRenew: false }, nov1);
    if (legacy) await storeLegacyDate(purchase, nov1);
    expect(await paidTime(purchase.id)).toBe(nov1);
    const subscription = { ...purchase, providerSubscriptionId: 'sub-after-year' };
    const stored = (await row(purchase.id)).metadata?.[PURCHASED_AT_METADATA_KEY];

    await event(subscription, nov2, {
      ...active, providerChargeId: 'charge-year', raw: { product_id: 'product-monthly' }
    }, { type: 'subscription.active' });
    expect(await list()).toMatchObject([{ id: purchase.id, priceKind: 'subscription' }]);
    expect(await paidTime(purchase.id)).toBeUndefined();
    expect(await refundTime('charge-year')).toBeUndefined();
    await event(subscription, nov3, paid('charge-month'));
    expect(await paidTime(purchase.id)).toBeUndefined();

    await oneTimePayment(subscription, nov4, 'charge-second-year', 'product-yearly');
    expect(await list()).toMatchObject([{ id: purchase.id, priceKind: 'one_time' }]);
    // The time was written once and shows again with a one-time price.
    expect(await paidTime(purchase.id)).toBe(nov1);
    expect(await refundTime('charge-second-year')).toBe(nov1);
    expect((await row(purchase.id)).metadata?.[PURCHASED_AT_METADATA_KEY]).toEqual(stored);
  });

  it.each([
    ['the original charge', 'charge-year'],
    ['a replacement charge', 'charge-lifetime']
  ])('passes the stored one-time paid time for a newly reported one-time price on %s', async (_label, charge) => {
    const { checkout, verify, oneTimePayment, row, storeLegacyDate, refundTime } = setup();
    const purchase = await verify(await checkout('year'), {
      ...paid('charge-year'), providerSubscriptionId: 'sub-year', autoRenew: false
    }, nov1);
    await storeLegacyDate(purchase, nov1);

    await oneTimePayment(purchase, nov2, charge, 'product-lifetime');

    expect(await row(purchase.id)).toMatchObject({ priceId: 'price-lifetime', providerChargeId: charge });
    expect(await refundTime(charge)).toBe(nov1);
  });

  it.each([
    ['a new recurring charge', 'price-monthly', undefined, undefined],
    ['a new recurring charge and an in-order plan change', 'price-monthly', 'in order', undefined],
    ['a new recurring charge and a late plan change', 'price-monthly', 'late', undefined],
    ['the original one-time price', 'price-yearly', undefined, nov1],
    ['a charge whose purchase became a subscription', 'price-yearly', 'activation', undefined]
  ] as const)('gives refunds the stored one-time time only while the price is one-time (%s)', async (_label, priceId, update, expected) => {
    const { checkout, verify, event, row, olderCoreStores, storeLegacyDate, refundTime } = setup();
    const purchase = await verify(await checkout('year'), {
      ...active, paymentConfirmed: true, providerSubscriptionId: 'sub-year', autoRenew: false
    }, nov1);
    expect(purchase.providerChargeId).toBeFalsy();
    await storeLegacyDate(purchase, nov1);
    const { metadata } = await row(purchase.id);
    const charge = 'charge-after-payment';
    const planChanged = update === 'in order' || update === 'late';
    const updatedAt = update === 'late' ? nov4 : nov2;
    await olderCoreStores(purchase.id, {
      priceId, providerChargeId: charge, updatedAt,
      metadata: {
        ...metadata, billfnPriceKind: priceId === 'price-monthly' ? 'subscription' : 'one_time',
        ...(planChanged ? { billfnPlanOccurredAt: nov2, billfnProviderEventOccurredAt: updatedAt } : {})
      }
    });
    if (update === 'activation') {
      await event(purchase, nov3, {
        ...active, providerChargeId: charge, raw: { product_id: 'product-monthly' }
      }, { type: 'subscription.active' });
    } else if (planChanged) {
      await event(purchase, update === 'late' ? dec1 : nov3, {
        ...unpaid, raw: { product_id: 'product-larger' }
      }, { type: 'subscription.plan_changed', occurredAt: nov3 });
    }
    const current = await row(purchase.id);
    const updatedPrice = update === 'activation' ? 'price-monthly' : 'price-larger';
    expect(current).toMatchObject({ priceId: update ? updatedPrice : priceId, providerSubscriptionId: 'sub-year', providerChargeId: charge });
    expect(current.metadata?.billfnChargePrice).toEqual(update ? expect.objectContaining({ providerChargeId: charge }) : undefined);
    if (planChanged) {
      expect(current.metadata?.billfnChargePrice).not.toHaveProperty('priceKind');
      expect(current.metadata?.billfnProviderEventOccurredAt).toBe(update === 'late' ? nov4 : nov3);
    }
    expect(await refundTime(charge)).toBe(expected);
  });

  it('hides a BILL-109 date only while BILL-109 core keeps the purchase as a subscription', async () => {
    const { checkout, verify, event, row, storeLegacyDate, legacyCoreReplacesCharge, paidTime, refundTime } = setup();
    const purchase = await verify(await checkout('year'), { ...paid('charge-year'), autoRenew: false }, nov1);
    await storeLegacyDate(purchase, nov1);
    const { metadata } = await row(purchase.id);
    const kind = (billfnPriceKind: string) => ({ metadata: { ...metadata, billfnPriceKind } });
    await legacyCoreReplacesCharge(purchase.id, nov2, {
      priceId: 'price-monthly', providerSubscriptionId: 'sub-after-year', providerChargeId: 'charge-month', ...kind('subscription')
    });
    expect(await paidTime(purchase.id)).toBeUndefined();
    await legacyCoreReplacesCharge(purchase.id, nov3, { priceId: 'price-yearly', providerChargeId: 'charge-second-year', ...kind('one_time') });
    expect(await paidTime(purchase.id)).toBe(nov1);
    expect(await refundTime('charge-second-year')).toBe(nov1);
    // A write of this version keeps the date as it is.
    await event({ ...purchase, providerSubscriptionId: 'sub-after-year' }, nov4, paid('charge-third-year'), { priceId: 'price-yearly' });
    expect(await paidTime(purchase.id)).toBe(nov1);
    expect((await row(purchase.id)).metadata?.[PURCHASED_AT_METADATA_KEY]).toEqual({ subscriptionId: purchase.id, purchasedAt: nov1 });
  });

  it('keeps showing a BILL-109 date and gives it to refunds when a charge was replaced before the payment', async () => {
    const { checkout, verify, storeLegacyDate, legacyCoreReplacesCharge, paidTime, refundTime } = setup();
    const session = await checkout('year');
    const purchase = await verify(session, {
      subscriptionStatus: 'failed', checkoutStatus: 'failed', autoRenew: false, providerChargeId: 'charge-declined'
    }, nov1);
    await legacyCoreReplacesCharge(purchase.id, nov2, { status: 'active', providerChargeId: 'charge-year' });
    await storeLegacyDate(purchase, nov3);
    expect(await paidTime(purchase.id)).toBe(nov3);
    expect(await refundTime('charge-year')).toBe(nov3);
  });

  it('keeps a BILL-109 unpaid one-time marker eligible after another pending verification', async () => {
    const { checkout, verify, paidTime, storeLegacyDate } = setup();
    const session = await checkout('year');
    const pending = { ...unpaid, autoRenew: false, providerChargeId: 'charge-year',
      subscriptionStatus: 'pending', checkoutStatus: 'pending' } as const;
    const purchase = await verify(session, pending, nov1);
    await storeLegacyDate(purchase, null);
    await verify(session, pending, nov2);
    await verify(session, { ...paid('charge-year'), autoRenew: false }, nov3);
    expect(await paidTime(purchase.id)).toBe(nov3);
  });
});
