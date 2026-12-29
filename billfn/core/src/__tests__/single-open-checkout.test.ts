import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it, vi } from 'vitest';
import { createBillFn } from '../index.js';
import type {
  BillFnCatalog,
  BillFnCheckoutSession,
  BillFnConfig,
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnVerifiedBillingState
} from '../types.js';
import { pauseStoreCall } from './refund-fixture.js';

const subject = { principalId: 'test-checkout-buyer' };
const start = Date.parse('2026-12-24T09:00:00Z');
const minute = 60_000;
const ttlMs = 15 * minute;
const checkoutUrl = 'https://checkout.example.test/pay';
const monthly = {
  priceId: 'test-monthly',
  providerProductId: 'test-monthly-product',
  provider: 'dodo',
  kind: 'subscription',
  interval: 'month',
  currency: 'USD',
  amount: 1200
} as const;
const yearly = { ...monthly, priceId: 'test-yearly', providerProductId: 'test-yearly-product', interval: 'year' } as const;
const lifetime = { ...monthly, priceId: 'test-lifetime', providerProductId: 'test-lifetime-product', kind: 'one_time', interval: 'lifetime' } as const;
const other = { ...monthly, priceId: 'test-other', providerProductId: 'test-other-product' } as const;
const trialPrice = { ...monthly, trialDays: 7 };
const restrictedPrice = { ...monthly, eligibility: 'test-first-purchase' };
const plan = { productKey: 'test-billing', displayName: 'Pro', planKey: 'pro', features: { sync: true }, limits: {} };
const catalog: BillFnCatalog = {
  plans: [
    { ...plan, prices: [monthly, yearly, lifetime] },
    { ...plan, planKey: 'other', prices: [other] }
  ]
};
const unavailable = { code: 'BILLFN_CHECKOUT_NOT_AVAILABLE', status: 409, details: { reason: 'checkout_open' } };

function stateFor(checkout: BillFnCheckoutSession): BillFnVerifiedBillingState {
  const recurring = checkout.priceId !== lifetime.priceId;
  return {
    subscriptionStatus: 'active',
    checkoutStatus: 'succeeded',
    providerSubscriptionId: recurring ? `subscription-${checkout.checkoutSessionId}` : undefined,
    providerChargeId: `charge-${checkout.checkoutSessionId}`,
    paymentConfirmed: true,
    autoRenew: recurring
  };
}

function paymentEvent(checkout: BillFnCheckoutSession, occurredAt: string): BillFnParsedWebhookEvent {
  return {
    providerEventId: 'test-dated-checkout-payment',
    type: 'payment.succeeded',
    signatureVerified: true,
    occurredAt,
    checkoutReferenceId: checkout.providerCheckoutId,
    checkoutReferenceSource: 'provider',
    billingState: { ...stateFor(checkout), raw: { checkout_session_id: checkout.providerCheckoutId } },
    raw: {}
  };
}

function setup({
  ttl = ttlMs,
  enabled = true,
  relative = false,
  supportsExpiry = true,
  retriesPayment = false,
  price = monthly,
  providerName = 'dodo',
  isPriceEligible
}: {
  ttl?: number;
  enabled?: boolean;
  relative?: boolean;
  supportsExpiry?: boolean;
  retriesPayment?: boolean;
  price?: BillFnCatalog['plans'][number]['prices'][number];
  providerName?: BillFnProviderAdapter['provider'];
  isPriceEligible?: NonNullable<BillFnConfig['checkout']>['isPriceEligible'];
} = {}) {
  const db = memoryAdapter({ debug: false });
  let time = start;
  let id = 0;
  const createCheckout = vi.fn<NonNullable<BillFnProviderAdapter['createCheckout']>>(async ({ checkoutSessionId }) => ({
    status: 'requires_action',
    checkoutUrl,
    providerCheckoutId: `provider-${checkoutSessionId}`
  }));
  const verifyCheckout = vi.fn<NonNullable<BillFnProviderAdapter['verifyCheckout']>>(async ({ checkoutSession }) => stateFor(checkoutSession));
  const changeSubscription = vi.fn<NonNullable<BillFnProviderAdapter['changeSubscription']>>(async ({ subscription }) => ({
    operationStatus: 'applied',
    billingState: {
      subscriptionStatus: 'active',
      checkoutStatus: 'succeeded',
      providerSubscriptionId: subscription.providerSubscriptionId,
      autoRenew: true
    }
  }));
  const parseWebhook = vi.fn<NonNullable<BillFnProviderAdapter['parseWebhook']>>();
  const restorePurchases = vi.fn<NonNullable<BillFnProviderAdapter['restorePurchases']>>();
  const fetchSubscription = vi.fn<NonNullable<BillFnProviderAdapter['fetchSubscription']>>();
  const provider: BillFnProviderAdapter = {
    provider: providerName,
    capabilities: {
      createCheckout: true,
      verifyCheckout: true,
      cancelSubscription: false,
      syncSubscription: providerName === 'apple',
      restorePurchases: true,
      webhookIngestion: true,
      changeSubscription: true,
      checkoutTrialOverride: true,
      checkoutRetriesPayment: retriesPayment,
      ...(supportsExpiry ? { checkoutExpiry: { minMs: 15 * minute, maxMs: 1440 * minute, stepMs: minute, relative } } : {})
    },
    createCheckout,
    verifyCheckout,
    changeSubscription,
    parseWebhook,
    restorePurchases,
    fetchSubscription
  };
  function server() {
    const plans = providerName === 'dodo' && price === monthly
      ? catalog.plans
      : [{ ...plan, prices: (providerName === 'apple' ? [price, yearly] : [price]).map((sold) => ({ ...sold, provider: providerName })) }];
    return createBillFn({
      db,
      catalog: { plans },
      providers: { [providerName]: provider },
      now: () => new Date(time),
      generateId: (prefix) => `${prefix}-${++id}`,
      checkout: enabled ? { singleOpenCheckout: { ttlMs: ttl }, isPriceEligible } : undefined
    });
  }
  const billfn = server();
  const checkout = (priceId: string = monthly.priceId, buyer = subject, instance = billfn) =>
    instance.createCheckout({ provider: providerName, planKey: priceId === other.priceId ? 'other' : 'pro', priceId, subject: buyer });
  return {
    billfn, db, server, checkout, createCheckout, verifyCheckout, changeSubscription, parseWebhook, restorePurchases, fetchSubscription,
    advance: (ms: number) => { time += ms; },
    now: () => new Date(time).toISOString(),
    rows: <T extends Record<string, unknown>>(model: string) => db.findMany<T>({ model, namespace: 'billfn' }),
    verify: (checkoutSessionId: string) => billfn.verifyCheckout({ subject, checkoutSessionId }),
    restore: (priceId: string, purchaseReference: string) =>
      billfn.restorePurchases({ subject, provider: providerName, planKey: 'pro', priceId, purchaseReference }),
    webhook: () => billfn.handleWebhook({ provider: providerName, rawBody: '{}', headers: new Headers() }),
    latePayments: async () => (await db.findMany({ model: 'billingEvents', namespace: 'billfn' }))
      .filter(({ type }) => type === 'checkout.paid_after_expiry')
  };
}

async function opened(result: ReturnType<ReturnType<typeof setup>['checkout']>) {
  const reply = await result;
  if (!reply.ok) throw new Error('Expected a checkout');
  return reply.data.checkoutSession;
}

describe('one open checkout per billing account', () => {
  it.each([monthly.priceId, other.priceId, lifetime.priceId])('admits only one of two requests for monthly and %s', async (priceId) => {
    const s = setup();
    const secondServer = s.server();
    const pause = pauseStoreCall(({ model }) => model === 'billingAccounts');
    const updateMany = s.db.updateMany.bind(s.db);
    vi.spyOn(s.db, 'updateMany').mockImplementation(async (args) => {
      await pause.hook(args);
      return updateMany(args);
    });

    await expect(pause.around(() => s.checkout(), async () => {
      await opened(s.checkout(priceId, subject, secondServer));
    })).rejects.toMatchObject(unavailable);
    expect(s.createCheckout).toHaveBeenCalledTimes(1);
    expect(await s.rows('checkoutSessions')).toHaveLength(1);
    expect(await s.rows('billingEvents')).toHaveLength(0);
  });

  it('reports the pending reservation without a link and returns its link once available', async () => {
    const s = setup();
    const pause = pauseStoreCall(({ model }) => model === 'checkoutSessions');
    const create = s.db.create.bind(s.db);
    vi.spyOn(s.db, 'create').mockImplementation(async (args) => {
      await pause.hook(args);
      return create(args);
    });
    const pending = await opened(pause.around(() => s.checkout(), async () => {
      const refusal = await s.checkout().catch((error: unknown) => error);
      expect(refusal).toMatchObject(unavailable);
      expect(refusal).toHaveProperty('details.checkoutSessionId', expect.any(String));
      expect(refusal).not.toHaveProperty('details.checkoutUrl');
      expect(await s.rows('checkoutSessions')).toHaveLength(0);
      expect(s.createCheckout).not.toHaveBeenCalled();
    }));
    await expect(s.checkout(other.priceId)).rejects.toMatchObject({
      ...unavailable,
      details: { ...unavailable.details, checkoutSessionId: pending.checkoutSessionId, checkoutUrl }
    });
  });

  it('keeps the reservation until the purchase has been stored, then admits another checkout', async () => {
    const s = setup();
    const first = await opened(s.checkout());
    const pause = pauseStoreCall(({ model }) => model === 'subscriptions');
    const create = s.db.create.bind(s.db);
    vi.spyOn(s.db, 'create').mockImplementation(async (args) => {
      await pause.hook(args);
      return create(args);
    });
    await pause.around(() => s.verify(first.checkoutSessionId), async () => {
      await expect(s.checkout()).rejects.toMatchObject(unavailable);
      expect(await s.rows('subscriptions')).toHaveLength(0);
    });
    expect(await s.rows('subscriptions')).toHaveLength(1);
    expect((await opened(s.checkout())).checkoutSessionId).not.toBe(first.checkoutSessionId);
  });

  it('admits the next checkout and suppresses a second trial if settlement stops after storing the purchase', async () => {
    const s = setup({ price: trialPrice });
    const first = await opened(s.checkout());
    const updateMany = s.db.updateMany.bind(s.db);
    const interrupted = vi.spyOn(s.db, 'updateMany').mockImplementation(async (args) => {
      if (args.model === 'checkoutSessions') throw new Error('test checkout finalization interruption');
      return updateMany(args);
    });
    await expect(s.verify(first.checkoutSessionId)).rejects.toThrow('test checkout finalization interruption');
    interrupted.mockRestore();
    expect(await s.rows('subscriptions')).toHaveLength(1);
    expect(await s.rows('checkoutSessions')).toEqual([expect.objectContaining({ status: 'requires_action' })]);

    const next = await opened(s.checkout());
    expect(s.createCheckout.mock.calls.map(([input]) => input.applyTrial)).toEqual([true, false]);
    await s.verify(first.checkoutSessionId);
    await expect(s.checkout()).rejects.toMatchObject({ details: { checkoutSessionId: next.checkoutSessionId } });
  });

  it('checks trial use after another checkout pays immediately before admission', async () => {
    const s = setup({ price: trialPrice });
    const first = await opened(s.checkout());
    const pause = pauseStoreCall(({ model }) => model === 'billingAccounts');
    const findOne = s.db.findOne.bind(s.db);
    let accountReads = 0;
    const admission = vi.spyOn(s.db, 'findOne').mockImplementation(async (args) => {
      // The first read resolves the account. The second reads its reservation at admission.
      if (args.model === 'billingAccounts' && ++accountReads === 2) await pause.hook(args);
      return findOne(args);
    });
    await opened(pause.around(() => s.checkout(), async () => {
      admission.mockRestore();
      await s.verify(first.checkoutSessionId);
    }));
    expect(s.createCheckout.mock.calls.map(([input]) => input.applyTrial)).toEqual([true, false]);
  });

  it('checks restricted price eligibility under the reservation and frees it on refusal', async () => {
    const pause = pauseStoreCall(() => true);
    const isPriceEligible = vi.fn().mockImplementationOnce(async () => {
      await pause.hook({ model: 'eligibility' });
      return false;
    }).mockResolvedValue(true);
    const s = setup({ price: restrictedPrice, isPriceEligible });
    const refusal = pause.around(() => s.checkout(), async () => {
      await expect(s.checkout()).rejects.toMatchObject(unavailable);
      expect(isPriceEligible).toHaveBeenCalledTimes(1);
    });
    await expect(refusal).rejects.toMatchObject({ code: 'BILLFN_PRICE_NOT_ELIGIBLE' });
    expect(await s.rows('checkoutSessions')).toHaveLength(0);
    await opened(s.checkout());
  });

  it('releases the account after a terminal failed checkout', async () => {
    const s = setup();
    const first = await opened(s.checkout());
    s.verifyCheckout.mockResolvedValueOnce({ subscriptionStatus: 'failed', checkoutStatus: 'failed', autoRenew: false });
    await s.verify(first.checkoutSessionId);
    await opened(s.checkout());
    expect(s.createCheckout).toHaveBeenCalledTimes(2);
  });

  it('releases the account after the provider rejects creation', async () => {
    const s = setup();
    s.createCheckout.mockRejectedValueOnce(new Error('test checkout refused'));
    await expect(s.checkout()).rejects.toThrow('test checkout refused');
    await opened(s.checkout());
    expect(await s.rows('checkoutSessions')).toEqual([
      expect.objectContaining({ status: 'failed' }),
      expect.objectContaining({ status: 'requires_action' })
    ]);
  });

  it('keeps a retryable payment failure reserved until the link expires', async () => {
    const s = setup({ retriesPayment: true });
    const first = await opened(s.checkout());
    s.verifyCheckout.mockResolvedValueOnce({ subscriptionStatus: 'failed', checkoutStatus: 'failed', autoRenew: false });
    await s.verify(first.checkoutSessionId);
    await expect(s.checkout()).rejects.toMatchObject(unavailable);
    s.advance(ttlMs);
    await opened(s.checkout());
  });

  it('recovers when the process stopped after admission and before the provider call', async () => {
    const s = setup();
    const pause = pauseStoreCall(
      ({ model }) => model === 'checkoutSessions',
      ({ model }) => {
        if (model === 'checkoutSessions') throw new Error('test interruption');
      }
    );
    const create = s.db.create.bind(s.db);
    const spy = vi.spyOn(s.db, 'create').mockImplementation(async (args) => {
      await pause.hook(args);
      return create(args);
    });
    await expect(pause.around(() => s.checkout(), async () => {
      await expect(s.checkout()).rejects.toMatchObject(unavailable);
      expect(s.createCheckout).not.toHaveBeenCalled();
    })).rejects.toThrow('test interruption');
    s.advance(ttlMs);
    spy.mockRestore();
    await opened(s.checkout());
    expect(s.createCheckout).toHaveBeenCalledTimes(1);
  });

  it('does not send an expired reservation to the provider if its owner resumes', async () => {
    const s = setup();
    const pause = pauseStoreCall(({ model }) => model === 'checkoutSessions');
    const create = s.db.create.bind(s.db);
    vi.spyOn(s.db, 'create').mockImplementation(async (args) => {
      await pause.hook(args);
      return create(args);
    });
    await expect(pause.around(() => s.checkout(), async () => {
      s.advance(ttlMs);
      await opened(s.checkout(other.priceId));
    })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(s.createCheckout).toHaveBeenCalledTimes(1);
  });

  it('records a late paid checkout once, grants access, and keeps the newer reservation', async () => {
    const s = setup({ supportsExpiry: false });
    const expired = await opened(s.checkout(lifetime.priceId));
    expect(s.createCheckout.mock.calls[0]?.[0].expiry).toBeUndefined();
    s.advance(ttlMs);
    const next = await opened(s.checkout(other.priceId));
    expect(await s.rows('checkoutSessions')).toContainEqual(expect.objectContaining({
      checkoutSessionId: expired.checkoutSessionId, status: 'expired'
    }));
    const event = paymentEvent(expired, s.now());
    s.parseWebhook.mockResolvedValue([event]);
    expect(await s.webhook()).toMatchObject({ ok: true });
    expect(await s.webhook()).toMatchObject({ ok: true });
    s.parseWebhook.mockResolvedValue([{ ...event, providerEventId: 'test-other-delivery' }]);
    expect(await s.webhook()).toMatchObject({ ok: true });

    expect(await s.rows('subscriptions')).toHaveLength(1);
    expect(await s.rows('entitlementSnapshots')).toEqual([expect.objectContaining({ status: 'active', features: { sync: true } })]);
    expect(await s.latePayments()).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ checkoutSessionId: expired.checkoutSessionId }) })
    ]);
    await expect(s.checkout()).rejects.toMatchObject({
      ...unavailable, details: { ...unavailable.details, checkoutSessionId: next.checkoutSessionId }
    });
  });

  it.each([false, true])('uses the StoreKit purchase date at verification (late: %s)', async (late) => {
    const s = setup({ providerName: 'apple', supportsExpiry: false });
    const checkout = await opened(s.checkout());
    s.advance(ttlMs + 2 * minute);
    const purchasedAt = new Date(start + ttlMs + (late ? minute : -minute)).toISOString();
    const paid = stateFor(checkout);
    s.verifyCheckout.mockResolvedValue({
      ...paid, providerChargeId: paid.providerSubscriptionId, currentPeriodStart: purchasedAt, paymentConfirmed: undefined
    });
    await s.verify(checkout.checkoutSessionId);
    await s.verify(checkout.checkoutSessionId);
    expect(await s.latePayments()).toEqual(late ? [expect.objectContaining({
      payload: expect.objectContaining({ occurredAt: purchasedAt })
    })] : []);
  });

  it('does not report the first observed StoreKit renewal as the checkout payment', async () => {
    const s = setup({ providerName: 'apple', supportsExpiry: false });
    const checkout = await opened(s.checkout());
    const paid = stateFor(checkout);
    s.advance(ttlMs + minute);
    s.verifyCheckout.mockResolvedValue({
      ...paid, providerChargeId: 'test-storekit-renewal', currentPeriodStart: s.now(), paymentConfirmed: undefined
    });
    await expect(s.verify(checkout.checkoutSessionId)).resolves.toMatchObject({
      ok: true, data: { subscription: { providerChargeId: 'test-storekit-renewal' } }
    });
    expect(await s.latePayments()).toEqual([]);
  });

  it.each([false, true])('links an original Dodo payment after a charge-free subscription update (late: %s)', async (late) => {
    const s = setup();
    const checkout = await opened(s.checkout());
    const paid = stateFor(checkout);
    const occurredAt = new Date(start + ttlMs + (late ? minute : -minute)).toISOString();
    s.advance(ttlMs + 2 * minute);
    const initialPayment = paymentEvent(checkout, occurredAt);
    s.parseWebhook.mockResolvedValueOnce([{
      ...initialPayment,
      providerEventId: 'test-dodo-subscription-active',
      type: 'subscription.active',
      occurredAt: s.now(),
      billingState: { ...paid, providerChargeId: undefined, paymentConfirmed: undefined }
    }]);
    await expect(s.webhook()).resolves.toMatchObject({ ok: true });

    s.advance(minute);
    const renewal = {
      ...initialPayment,
      providerEventId: 'test-dodo-renewal',
      occurredAt: s.now(),
      checkoutReferenceId: undefined,
      checkoutReferenceSource: undefined,
      billingState: { ...paid, providerChargeId: 'test-dodo-renewal-charge', raw: { checkout_session_id: null } }
    };
    // An on-time original may arrive before a renewal or after it was the first charge we saw.
    if (late) {
      s.parseWebhook.mockResolvedValueOnce([renewal]);
      await expect(s.webhook()).resolves.toMatchObject({ ok: true });
      expect(await s.latePayments()).toEqual([]);
    }
    s.parseWebhook.mockResolvedValueOnce([initialPayment]);
    await expect(s.webhook()).resolves.toMatchObject({ ok: true });
    if (!late) {
      s.parseWebhook.mockResolvedValueOnce([renewal]);
      await expect(s.webhook()).resolves.toMatchObject({ ok: true });
    }
    s.parseWebhook.mockResolvedValueOnce([{ ...initialPayment, providerEventId: 'test-dodo-payment-redelivery' }]);
    await expect(s.webhook()).resolves.toMatchObject({ ok: true });

    expect(await s.rows('checkoutSessions')).toEqual([
      expect.objectContaining({ providerChargeId: paid.providerChargeId })
    ]);
    expect(await s.rows('subscriptions')).toEqual([
      expect.objectContaining({ status: 'active', providerChargeId: 'test-dodo-renewal-charge' })
    ]);
    expect(await s.latePayments()).toEqual(late ? [
      expect.objectContaining({ payload: expect.objectContaining({ occurredAt }) })
    ] : []);
  });

  it.each([monthly.priceId, lifetime.priceId])('releases the reservation when a Dodo restore stores the %s purchase', async (priceId) => {
    const s = setup();
    const checkout = await opened(s.checkout(priceId));
    const paid = stateFor(checkout);
    const purchaseReference = (paid.providerSubscriptionId ?? paid.providerChargeId)!;
    s.restorePurchases.mockResolvedValue([{
      ...paid,
      providerChargeId: priceId === monthly.priceId ? undefined : paid.providerChargeId,
      raw: priceId === monthly.priceId
        ? { metadata: { billfn_checkout_session_id: checkout.checkoutSessionId } }
        : { checkout_session_id: checkout.providerCheckoutId }
    }]);
    const create = s.db.create.bind(s.db);
    const store = vi.spyOn(s.db, 'create').mockImplementation(async (args) => {
      const row = await create(args);
      if (args.model === 'subscriptions') {
        store.mockRestore();
        throw new Error('test interrupted restore after purchase write');
      }
      return row;
    });
    await expect(s.restore(priceId, purchaseReference)).rejects.toThrow('test interrupted restore after purchase write');
    await expect(s.checkout(other.priceId)).resolves.toMatchObject({ ok: true });
  });

  it.each([undefined, 'test-other-checkout'])('keeps the reservation when a Dodo restore names no matching native checkout (%s)', async (nativeId) => {
    const s = setup();
    const checkout = await opened(s.checkout(lifetime.priceId));
    s.restorePurchases.mockResolvedValue([{
      ...stateFor(checkout),
      providerChargeId: 'test-other-payment',
      raw: {
        checkout_session_id: nativeId,
        metadata: { billfn_checkout_session_id: checkout.checkoutSessionId }
      }
    }]);
    await expect(s.restore(lifetime.priceId, 'test-other-payment')).resolves.toMatchObject({ ok: true });
    await expect(s.checkout()).rejects.toMatchObject(unavailable);
  });

  it('records a dated settlement after undated verification and ignores a later renewal charge', async () => {
    const s = setup();
    const first = await opened(s.checkout());
    const paid = stateFor(first);
    s.advance(ttlMs + minute);
    const occurredAt = s.now();
    s.advance(minute);
    await s.verify(first.checkoutSessionId);
    expect(await s.latePayments()).toEqual([]);

    const event = paymentEvent(first, occurredAt);
    s.parseWebhook.mockResolvedValueOnce([{ ...event, providerEventId: 'test-renewal', occurredAt: s.now(),
      checkoutReferenceId: undefined, billingState: { ...paid, providerChargeId: 'test-renewal-charge' }
    }]);
    expect(await s.webhook()).toMatchObject({ ok: true });
    expect(await s.latePayments()).toEqual([]);
    s.parseWebhook.mockResolvedValue([event]);
    expect(await s.webhook()).toMatchObject({ ok: true });
    expect(await s.webhook()).toMatchObject({ ok: true });
    expect(await s.latePayments()).toEqual([expect.objectContaining({ payload: expect.objectContaining({ occurredAt }) })]);
  });

  it('audits the payment notice when verification writes the purchase during webhook processing', async () => {
    const s = setup();
    const first = await opened(s.checkout());
    s.advance(ttlMs + minute);
    await opened(s.checkout(other.priceId));
    const event = paymentEvent(first, s.now());
    s.parseWebhook.mockResolvedValue([event]);

    const pause = pauseStoreCall(() => true);
    const findOne = s.db.findOne.bind(s.db);
    let subscriptionReads = 0;
    const noticeRead = vi.spyOn(s.db, 'findOne').mockImplementation(async (args) => {
      // The webhook first looks up the subscription by its two provider references. Pause its next read at write time.
      if (args.model === 'subscriptions' && ++subscriptionReads === 3) await pause.hook(args);
      return findOne(args);
    });
    await expect(pause.around(() => s.webhook(), async () => {
      noticeRead.mockRestore();
      s.advance(minute);
      await s.verify(first.checkoutSessionId);
      expect(await s.latePayments()).toEqual([]);
    })).resolves.toMatchObject({ ok: true });
    expect(await s.latePayments()).toEqual([expect.objectContaining({
      payload: expect.objectContaining({ occurredAt: event.occurredAt })
    })]);
  });

  it('finishes a paid checkout from its older payment notice after verification stops', async () => {
    const s = setup();
    const checkout = await opened(s.checkout());
    s.advance(ttlMs + minute);
    const payment = paymentEvent(checkout, s.now());
    s.advance(minute);
    s.verifyCheckout.mockResolvedValue({ ...stateFor(checkout), providerChargeId: undefined });
    const updateMany = s.db.updateMany.bind(s.db);
    const interrupted = vi.spyOn(s.db, 'updateMany').mockImplementation(async (args) => {
      if (args.model === 'checkoutSessions') throw new Error('test checkout finalization interruption');
      return updateMany(args);
    });
    await expect(s.verify(checkout.checkoutSessionId)).rejects.toThrow('test checkout finalization interruption');
    interrupted.mockRestore();

    s.parseWebhook.mockResolvedValueOnce([payment]);
    await expect(s.webhook()).resolves.toMatchObject({ ok: true });
    expect(await s.rows('checkoutSessions')).toEqual([
      expect.objectContaining({ status: 'succeeded', providerChargeId: payment.billingState?.providerChargeId })
    ]);
    expect(await s.latePayments()).toEqual([expect.objectContaining({
      payload: expect.objectContaining({ occurredAt: payment.occurredAt })
    })]);
  });

  it('audits an older payment notice that races the settlement of a replaced checkout', async () => {
    const s = setup();
    const expired = await opened(s.checkout());
    s.advance(ttlMs + minute);
    const next = await opened(s.checkout(other.priceId));
    const payment = paymentEvent(expired, s.now());
    s.advance(minute);
    s.parseWebhook.mockResolvedValueOnce([{
      ...payment,
      providerEventId: 'test-dodo-subscription-active',
      type: 'subscription.active',
      occurredAt: s.now(),
      billingState: { ...stateFor(expired), providerChargeId: undefined, paymentConfirmed: undefined }
    }]).mockResolvedValue([payment]);
    // Stop the activation once its purchase is stored and its checkout is not.
    const pause = pauseStoreCall(({ model }) => model === 'checkoutSessions');
    const updateMany = s.db.updateMany.bind(s.db);
    vi.spyOn(s.db, 'updateMany').mockImplementation(async (args) => {
      await pause.hook(args);
      return updateMany(args);
    });
    await expect(pause.around(() => s.webhook(), async () => {
      expect(await s.rows('subscriptions')).toHaveLength(1);
      await expect(s.webhook()).resolves.toMatchObject({ ok: true });
    })).resolves.toMatchObject({ ok: true });
    await expect(s.webhook()).resolves.toMatchObject({ ok: true });

    expect(await s.rows('checkoutSessions')).toContainEqual(expect.objectContaining({
      checkoutSessionId: expired.checkoutSessionId, status: 'succeeded', providerChargeId: payment.billingState?.providerChargeId
    }));
    expect(await s.latePayments()).toEqual([expect.objectContaining({
      payload: expect.objectContaining({ checkoutSessionId: expired.checkoutSessionId, occurredAt: payment.occurredAt })
    })]);
    await expect(s.checkout()).rejects.toMatchObject({ details: { checkoutSessionId: next.checkoutSessionId } });
  });

  describe('StoreKit purchases', () => {
    const month = 30 * 24 * 60 * minute;
    const at = (ms: number) => new Date(start + ms).toISOString();
    /** A StoreKit subscription read. A renewal, a return after a lapse and an upgrade keep the original ID. */
    function storeKit(purchasedAt: number, charge = 'test-original', overrides: Partial<BillFnVerifiedBillingState> = {}) {
      return {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerSubscriptionId: 'test-original',
        providerChargeId: charge,
        providerProductId: monthly.providerProductId,
        currentPeriodStart: at(purchasedAt),
        currentPeriodEnd: at(purchasedAt + month),
        autoRenew: true,
        ...overrides
      } satisfies BillFnVerifiedBillingState;
    }
    const apple = () => setup({ providerName: 'apple', supportsExpiry: false });
    type Setup = ReturnType<typeof apple>;
    /** Buys through a first checkout one minute after the start, then opens another at `openedAt`. */
    async function openedAfterPurchase(s: Setup, openedAt: number, bought = storeKit(minute), priceId: string = monthly.priceId) {
      const first = await opened(s.checkout());
      s.advance(minute);
      s.verifyCheckout.mockResolvedValueOnce(bought);
      await s.verify(first.checkoutSessionId);
      s.advance(openedAt - minute);
      return opened(s.checkout(priceId));
    }
    const notice = (type: string, billingState: BillFnVerifiedBillingState, occurredAt: string): BillFnParsedWebhookEvent => ({
      providerEventId: `test-storekit-${type}`, type, signatureVerified: true, occurredAt, billingState, raw: {}
    });
    async function expectHeld(s: Setup, checkout: BillFnCheckoutSession) {
      expect(await statusOf(s, checkout)).toBe('requires_action');
      await expect(s.checkout()).rejects.toMatchObject({
        ...unavailable, details: { ...unavailable.details, checkoutSessionId: checkout.checkoutSessionId }
      });
    }
    async function expectSettled(s: Setup, checkout: BillFnCheckoutSession) {
      expect(await statusOf(s, checkout)).toBe('succeeded');
      await opened(s.checkout());
    }
    const statusOf = async (s: Setup, checkout: BillFnCheckoutSession) =>
      (await s.rows<BillFnCheckoutSession>('checkoutSessions'))
        .find(({ checkoutSessionId }) => checkoutSessionId === checkout.checkoutSessionId)?.status;

    it.each([
      ['the earlier purchase', storeKit(minute)],
      ['the earlier purchase after it lapsed', storeKit(minute, 'test-original', { subscriptionStatus: 'expired', checkoutStatus: 'failed' })],
      ['a renewal during the open checkout', storeKit(minute + month, 'test-renewal')]
    ])('keeps an open checkout reserved when verified or restored with %s', async (_name, state) => {
      const s = apple();
      const next = await openedAfterPurchase(s, month);
      s.advance(2 * minute);
      s.verifyCheckout.mockResolvedValue(state);
      s.restorePurchases.mockResolvedValue([state]);
      await expect(s.verify(next.checkoutSessionId)).resolves.toMatchObject({
        ok: true, data: { subscription: { providerChargeId: state.providerChargeId } }
      });
      await expect(s.restore(monthly.priceId, 'test-original')).resolves.toMatchObject({ ok: true });
      await expectHeld(s, next);
    });

    it('does not settle a newer checkout with the transaction that paid the expired one', async () => {
      const s = apple();
      const expired = await opened(s.checkout());
      s.advance(ttlMs);
      const next = await opened(s.checkout());
      s.advance(minute);
      s.verifyCheckout.mockResolvedValue(storeKit(ttlMs + minute));
      await s.verify(expired.checkoutSessionId);
      await s.verify(next.checkoutSessionId);
      expect(await statusOf(s, expired)).toBe('succeeded');
      expect(await statusOf(s, next)).toBe('requires_action');
      await expect(s.checkout()).rejects.toMatchObject(unavailable);
      expect(await s.latePayments()).toEqual([expect.objectContaining({
        payload: expect.objectContaining({ checkoutSessionId: expired.checkoutSessionId })
      })]);
    });

    it.each(['verify', 'restore', 'notice'] as const)('settles the checkout of a returning subscriber by %s', async (path) => {
      const s = apple();
      const lapsed = storeKit(minute, 'test-original', { autoRenew: false });
      const next = await openedAfterPurchase(s, month + 2 * minute, lapsed);
      s.advance(minute);
      const returned = storeKit(month + 3 * minute, 'test-return');
      s.verifyCheckout.mockResolvedValue(returned);
      s.restorePurchases.mockResolvedValue([returned]);
      s.parseWebhook.mockResolvedValue([notice('SUBSCRIBED.RESUBSCRIBE', returned, s.now())]);
      if (path === 'verify') await s.verify(next.checkoutSessionId);
      else if (path === 'restore') await s.restore(monthly.priceId, 'test-return');
      else await s.webhook();
      await expectSettled(s, next);
    });

    it.each(['first purchase', 'return'] as const)('keeps a newer checkout reserved when a delayed %s is restored before it is verified', async (kind) => {
      const s = apple();
      const openedAt = kind === 'return' ? month + 2 * minute : 0;
      const expired = kind === 'return'
        ? await openedAfterPurchase(s, openedAt, storeKit(minute, 'test-original', { autoRenew: false }))
        : await opened(s.checkout());
      s.advance(ttlMs);
      const next = await opened(s.checkout());
      s.advance(minute);
      const delayed = storeKit(openedAt + ttlMs + minute, kind === 'return' ? 'test-return' : 'test-original');
      const type = kind === 'return' ? 'SUBSCRIBED.RESUBSCRIBE' : 'SUBSCRIBED.INITIAL_BUY';
      s.parseWebhook.mockResolvedValue([notice(type, delayed, s.now())]);
      s.restorePurchases.mockResolvedValue([delayed]);
      s.verifyCheckout.mockResolvedValue(delayed);
      await s.webhook();
      s.advance(minute);
      await expect(s.restore(monthly.priceId, 'test-original')).resolves.toMatchObject({
        ok: true, data: { subscription: { status: 'active', providerChargeId: delayed.providerChargeId }, entitlements: { features: { sync: true } } }
      });
      await expectHeld(s, next);
      await s.verify(expired.checkoutSessionId);
      expect(await statusOf(s, expired)).toBe('succeeded');
      await s.restore(monthly.priceId, 'test-original');
      await expectHeld(s, next);
    });

    it.each(['verify', 'restore', 'older notice', 'newer notice'] as const)(
      'settles the checkout by %s after a sync stored its purchase', async (path) => {
        const s = apple();
        // Without the lapse stored, only Apple's signed notice tells the return from a renewal.
        const lapsed = storeKit(minute, 'test-original', { autoRenew: path.endsWith('notice') });
        const next = await openedAfterPurchase(s, month + 2 * minute, lapsed);
        s.advance(minute);
        const returned = storeKit(month + 3 * minute, 'test-return');
        const signedAt = s.now();
        s.advance(minute);
        s.fetchSubscription.mockResolvedValue(returned);
        await expect(s.billfn.syncSubscription({ subject })).resolves.toMatchObject({
          data: { subscription: { providerChargeId: 'test-return' } }
        });
        await expectHeld(s, next);
        s.advance(minute);
        s.verifyCheckout.mockResolvedValue(returned);
        s.restorePurchases.mockResolvedValue([returned]);
        s.parseWebhook.mockResolvedValue([notice('SUBSCRIBED.RESUBSCRIBE', returned, path === 'older notice' ? signedAt : s.now())]);
        if (path === 'verify') await s.verify(next.checkoutSessionId);
        else if (path === 'restore') await s.restore(monthly.priceId, 'test-return');
        else await s.webhook();
        await expectSettled(s, next);
      }
    );

    it('keeps the checkout reserved when a sync stored a renewal', async () => {
      const s = apple();
      const next = await openedAfterPurchase(s, month);
      s.advance(2 * minute);
      const renewed = storeKit(minute + month, 'test-renewal');
      s.fetchSubscription.mockResolvedValue(renewed);
      await s.billfn.syncSubscription({ subject });
      s.verifyCheckout.mockResolvedValue(renewed);
      s.restorePurchases.mockResolvedValue([renewed]);
      s.parseWebhook.mockResolvedValue([notice('DID_RENEW', renewed, s.now())]);
      await s.verify(next.checkoutSessionId);
      await s.restore(monthly.priceId, 'test-renewal');
      await s.webhook();
      await expectHeld(s, next);
    });

    describe('upgrades', () => {
      const upgradedAt = 11 * minute;
      const upgrade = storeKit(upgradedAt, 'test-upgrade', { providerProductId: yearly.providerProductId });
      async function openedUpgrade(abandoned = false) {
        const s = apple();
        let next = await openedAfterPurchase(s, 10 * minute, storeKit(minute), yearly.priceId);
        let paidAt = upgradedAt;
        if (abandoned) {
          s.advance(ttlMs);
          next = await opened(s.checkout(yearly.priceId));
          paidAt += ttlMs;
        }
        s.advance(minute);
        const state = { ...upgrade, currentPeriodStart: at(paidAt), currentPeriodEnd: at(paidAt + month) };
        s.verifyCheckout.mockResolvedValue(state);
        s.restorePurchases.mockResolvedValue([state]);
        s.parseWebhook.mockResolvedValue([notice('DID_CHANGE_RENEWAL_PREF.UPGRADE', state, s.now())]);
        s.advance(minute);
        return { s, next };
      }

      it.each(['notice', 'verify', 'restore'] as const)('settles the checkout when the %s comes first', async (first) => {
        const { s, next } = await openedUpgrade();
        const steps = { notice: () => s.webhook(), verify: () => s.verify(next.checkoutSessionId), restore: () => s.restore(yearly.priceId, 'test-upgrade') };
        await steps[first]();
        expect(await statusOf(s, next)).toBe('succeeded');
        expect(await s.rows('subscriptions')).toEqual([expect.objectContaining({ priceId: yearly.priceId, providerChargeId: 'test-upgrade' })]);
        const later = await opened(s.checkout());
        for (const step of [steps.notice, steps.verify, steps.restore]) await step();
        await expectHeld(s, later);
      });

      it.each(['before', 'during'] as const)('lets verification name the paid checkout when a notice arrives %s it', async (when) => {
        // The abandoned checkout for the same product leaves the notice unable to tell which one was paid.
        const { s, next } = await openedUpgrade(true);
        if (when === 'before') {
          await s.webhook();
          await expectHeld(s, next);
        } else {
          const verified = await s.verifyCheckout.getMockImplementation()!({} as never);
          s.verifyCheckout.mockImplementation(async () => {
            const [event] = await s.parseWebhook({} as never);
            s.advance(minute);
            s.parseWebhook.mockResolvedValue([{ ...event!, occurredAt: s.now() }]);
            await s.webhook();
            return verified;
          });
        }
        await s.verify(next.checkoutSessionId);
        await expectSettled(s, next);
      });

      it.each(['verify', 'sync'] as const)('settles a second purchase of the same price after a refund, stored first by %s', async (first) => {
        const s = apple();
        const next = await openedAfterPurchase(s, 10 * minute, storeKit(minute, 'test-original', { subscriptionStatus: 'canceled', autoRenew: false }));
        s.advance(2 * minute);
        const again = storeKit(upgradedAt, 'test-again');
        s.verifyCheckout.mockResolvedValue(again);
        s.fetchSubscription.mockResolvedValue(again);
        if (first === 'sync') {
          const [row] = await s.rows<{ id: string }>('subscriptions');
          await s.billfn.syncSubscription({ subject, subscriptionId: row!.id });
        }
        await s.verify(next.checkoutSessionId);
        await expectSettled(s, next);
      });
    });

    it.each([false, true])('settles the reserved checkout from a first restore and audits it once (late: %s)', async (late) => {
      const s = apple();
      const checkout = await opened(s.checkout());
      const purchasedAt = late ? ttlMs + minute : minute;
      s.advance(purchasedAt + minute);
      s.restorePurchases.mockResolvedValue([storeKit(purchasedAt)]);
      const updateMany = s.db.updateMany.bind(s.db);
      const interrupted = vi.spyOn(s.db, 'updateMany').mockImplementation(async (args) => {
        if (args.model === 'checkoutSessions') throw new Error('test interrupted restore after purchase write');
        return updateMany(args);
      });
      await expect(s.restore(monthly.priceId, 'test-original')).rejects.toThrow('test interrupted restore after purchase write');
      interrupted.mockRestore();
      expect(await s.rows('subscriptions')).toHaveLength(1);
      await s.restore(monthly.priceId, 'test-original');
      await s.restore(monthly.priceId, 'test-original');
      expect(await statusOf(s, checkout)).toBe('succeeded');
      expect(await s.latePayments()).toEqual(late ? [expect.objectContaining({
        payload: expect.objectContaining({ checkoutSessionId: checkout.checkoutSessionId, occurredAt: at(purchasedAt) })
      })] : []);
      await opened(s.checkout());
    });
  });

  it('keeps an unrelated one-time Dodo payment from taking the checkout charge', async () => {
    const s = setup();
    const checkout = await opened(s.checkout(lifetime.priceId));
    s.verifyCheckout.mockResolvedValue({
      ...stateFor(checkout),
      providerChargeId: 'test-other-payment',
      paymentConfirmed: undefined,
      raw: { checkout_session_id: null, subscription_id: null }
    });
    await expect(s.verify(checkout.checkoutSessionId)).resolves.toMatchObject({ ok: true });
    await expect(s.checkout()).rejects.toMatchObject(unavailable);

    s.advance(ttlMs + minute);
    const payment = paymentEvent(checkout, s.now());
    s.parseWebhook.mockResolvedValueOnce([payment]);
    await expect(s.webhook()).resolves.toMatchObject({ ok: true });
    expect(await s.rows('checkoutSessions')).toEqual([
      expect.objectContaining({ providerChargeId: payment.billingState?.providerChargeId })
    ]);
    expect(await s.latePayments()).toEqual([expect.objectContaining({
      payload: expect.objectContaining({ occurredAt: payment.occurredAt })
    })]);
  });

  it('sends the expiry and covers the full relative provider lifetime before returning its link', async () => {
    const s = setup({ relative: true });
    const pause = pauseStoreCall(() => true);
    const create = s.createCheckout.getMockImplementation()!;
    s.createCheckout.mockImplementationOnce(async (input) => {
      await pause.hook({ model: 'provider' });
      return create(input);
    });
    const first = await opened(pause.around(() => s.checkout(), async () => {
      s.advance(minute);
      await expect(s.checkout()).rejects.toMatchObject(unavailable);
    }));
    expect(s.createCheckout.mock.calls[0]?.[0].expiry).toEqual({ ttlMs, expiresAt: new Date(start + ttlMs).toISOString() });
    expect(first.expiresAt).toBe(new Date(start + ttlMs + minute).toISOString());
    s.advance(ttlMs - minute);
    await expect(s.checkout()).rejects.toMatchObject(unavailable);
    s.advance(minute);
    await opened(s.checkout());
  });

  it('keeps a slow provider response private after a different checkout takes the reservation', async () => {
    const s = setup({ relative: true });
    const pause = pauseStoreCall(() => true);
    const create = s.createCheckout.getMockImplementation()!;
    s.createCheckout.mockImplementationOnce(async (input) => {
      await pause.hook({ model: 'provider' });
      return create(input);
    });
    const result = await opened(pause.around(() => s.checkout(), async () => {
      s.advance(ttlMs);
      await opened(s.checkout(other.priceId));
    }));
    expect(result).toMatchObject({ status: 'expired' });
    expect(result.checkoutUrl).toBeUndefined();
    await expect(s.checkout()).rejects.toMatchObject(unavailable);
  });

  it.each([0, -1, 15.5 * minute, 14 * minute, 1441 * minute, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects unsupported lifetime %s at startup',
    (ttl) => expect(() => setup({ ttl })).toThrow(expect.objectContaining({ code: 'BILLFN_VALIDATION_ERROR' }))
  );

  it('allows other accounts and plan changes while an account has an open checkout', async () => {
    const s = setup();
    const first = await opened(s.checkout());
    await s.verify(first.checkoutSessionId);
    const next = await opened(s.checkout(other.priceId));
    await opened(s.checkout(monthly.priceId, { principalId: 'test-other-buyer' }));
    expect(await s.billfn.changeSubscription({ subject, targetPriceId: yearly.priceId })).toMatchObject({ ok: true });
    expect(s.changeSubscription).toHaveBeenCalledTimes(1);
    expect(s.createCheckout).toHaveBeenCalledTimes(3);
    await expect(s.checkout()).rejects.toMatchObject({
      ...unavailable, details: { ...unavailable.details, checkoutSessionId: next.checkoutSessionId }
    });
  });

  it('does not reserve or send expiry without the setting', async () => {
    const s = setup({ enabled: false });
    await Promise.all([opened(s.checkout()), opened(s.checkout())]);
    expect(s.createCheckout).toHaveBeenCalledTimes(2);
    expect(s.createCheckout.mock.calls.every(([input]) => input.expiry === undefined)).toBe(true);
  });
});
