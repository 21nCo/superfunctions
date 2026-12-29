import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it, vi } from 'vitest';
import { createBillFn } from '../index.js';
import type {
  BillFnCatalog,
  BillFnCheckoutSession,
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

function setup({
  ttl = ttlMs,
  enabled = true,
  relative = false,
  supportsExpiry = true,
  retriesPayment = false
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
  const provider: BillFnProviderAdapter = {
    provider: 'dodo',
    capabilities: {
      createCheckout: true,
      verifyCheckout: true,
      cancelSubscription: false,
      syncSubscription: false,
      restorePurchases: false,
      webhookIngestion: true,
      changeSubscription: true,
      checkoutRetriesPayment: retriesPayment,
      ...(supportsExpiry ? { checkoutExpiry: { minMs: 15 * minute, maxMs: 1440 * minute, stepMs: minute, relative } } : {})
    },
    createCheckout,
    verifyCheckout,
    changeSubscription,
    parseWebhook
  };
  function server() {
    return createBillFn({
      db,
      catalog,
      providers: { dodo: provider },
      now: () => new Date(time),
      generateId: (prefix) => `${prefix}-${++id}`,
      checkout: enabled ? { singleOpenCheckout: { ttlMs: ttl } } : undefined
    });
  }
  const billfn = server();
  const checkout = (priceId: string = monthly.priceId, buyer = subject, instance = billfn) =>
    instance.createCheckout({ provider: 'dodo', planKey: priceId === other.priceId ? 'other' : 'pro', priceId, subject: buyer });
  return {
    billfn, db, server, checkout, createCheckout, verifyCheckout, changeSubscription, parseWebhook,
    advance: (ms: number) => { time += ms; },
    now: () => new Date(time).toISOString(),
    rows: <T extends Record<string, unknown>>(model: string) => db.findMany<T>({ model, namespace: 'billfn' }),
    verify: (checkoutSessionId: string) => billfn.verifyCheckout({ subject, checkoutSessionId }),
    webhook: () => billfn.handleWebhook({ provider: 'dodo', rawBody: '{}', headers: new Headers() })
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
    const event: BillFnParsedWebhookEvent = {
      providerEventId: 'test-late-payment',
      type: 'payment.succeeded',
      signatureVerified: true,
      occurredAt: s.now(),
      checkoutReferenceId: expired.providerCheckoutId,
      checkoutReferenceSource: 'provider',
      billingState: stateFor(expired),
      raw: {}
    };
    s.parseWebhook.mockResolvedValue([event]);
    expect(await s.webhook()).toMatchObject({ ok: true });
    expect(await s.webhook()).toMatchObject({ ok: true });
    s.parseWebhook.mockResolvedValue([{ ...event, providerEventId: 'test-other-delivery' }]);
    expect(await s.webhook()).toMatchObject({ ok: true });

    expect(await s.rows('subscriptions')).toHaveLength(1);
    expect(await s.rows('entitlementSnapshots')).toEqual([expect.objectContaining({ status: 'active', features: { sync: true } })]);
    expect((await s.rows('billingEvents')).filter(({ type }) => type === 'checkout.paid_after_expiry')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ checkoutSessionId: expired.checkoutSessionId }) })
    ]);
    await expect(s.checkout()).rejects.toMatchObject({
      ...unavailable, details: { ...unavailable.details, checkoutSessionId: next.checkoutSessionId }
    });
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
