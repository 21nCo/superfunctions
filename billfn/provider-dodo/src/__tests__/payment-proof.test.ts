import { createHmac } from 'node:crypto';
import { memoryAdapter } from '@superfunctions/db/testing';
import { createBillFn } from '@billfn/core';
import { describe, expect, it } from 'vitest';
import { createDodoProvider } from '../index.js';
import recorded from './fixtures/dodo-api-v1.124.0.json';

const session = recorded.getCheckoutSession.response;
const subscriptionId = recorded.getSubscription.response.subscription_id;
const firstVerifiedAt = '2026-12-20T00:00:00.000Z';
const subject = { principalId: 'user_123' };
const webhookSecret = Buffer.from('test-webhook-secret');

type Patch = Record<string, unknown>;

/** BillFn over Dodo's recorded answers, changed by the patches and carrying the metadata of the checkout BillFn created. */
function store(patches: { subscription?: Patch; payment?: Patch; session?: Patch }) {
  let metadata: Patch = {};
  const answer = (body: Patch, patch?: Patch) => Response.json({ ...body, metadata, ...patch });
  const reads: Record<string, () => Response> = {
    [`/checkouts/${session.id}`]: () => Response.json({ ...session, ...patches.session }),
    [`/payments/${session.payment_id}`]: () => answer(
      metadata.billfn_product_id === 'pdt_nucleus_lifetime' ? recorded.getOneTimePayment.response : recorded.getSubscriptionPayment.response,
      patches.payment
    ),
    [`/subscriptions/${subscriptionId}`]: () => answer(recorded.getSubscription.response, patches.subscription)
  };
  const dodo = createDodoProvider({
    apiKey: 'test-key',
    webhookSecret: `whsec_${webhookSecret.toString('base64')}`,
    fetch: async (url, init) => {
      if (init?.method === 'POST') {
        metadata = (JSON.parse(String(init.body)) as { metadata: Patch }).metadata;
        return Response.json(recorded.createCheckoutSession.response);
      }
      return reads[new URL(String(url)).pathname]?.() ?? new Response('not found', { status: 404 });
    }
  });
  const price = { provider: 'dodo', currency: 'USD', amount: 1200 } as const;
  const billfn = createBillFn({
    db: memoryAdapter({ debug: false }),
    now: () => new Date(firstVerifiedAt),
    providers: { dodo },
    catalog: {
      plans: [{
        productKey: 'nucleus', planKey: 'nucleus', displayName: 'Nucleus', features: {}, limits: {},
        prices: [
          { ...price, priceId: 'price_nucleus_month', providerProductId: 'pdt_nucleus_month', kind: 'subscription', interval: 'month' },
          { ...price, priceId: 'price_nucleus_lifetime', providerProductId: 'pdt_nucleus_lifetime', kind: 'one_time', interval: 'lifetime' }
        ]
      }]
    }
  });
  const list = () => billfn.services.subscriptions.list({ subject });
  async function checkout(interval: 'month' | 'lifetime' = 'month') {
    const created = await billfn.createCheckout({ subject, planKey: 'nucleus', provider: 'dodo', interval });
    if (!created.ok) throw new Error('checkout failed');
    return created.data.checkoutSession.checkoutSessionId;
  }
  /** Verifies a checkout and returns the account's purchases. */
  async function read(checkoutSessionId: string, payload?: Patch) {
    await billfn.verifyCheckout({ subject, checkoutSessionId, ...(payload ? { payload } : {}) });
    return list();
  }
  return {
    checkout,
    list,
    read,
    /** Verifies a new checkout for the first time and returns the account's purchases. */
    async verify(interval?: 'month' | 'lifetime', payload?: Patch) {
      return read(await checkout(interval), payload);
    },
    /** Delivers a signed event about the purchase and returns the account's purchases. */
    async webhook(type: 'subscription.active' | 'payment.succeeded', patch: Patch = {}, occurredAt = firstVerifiedAt) {
      const { paymentSucceededForSubscription, paymentSucceededOneTime } = recorded.webhooks;
      const record = type === 'payment.succeeded'
        ? (metadata.billfn_product_id === 'pdt_nucleus_lifetime' ? paymentSucceededOneTime : paymentSucceededForSubscription).data
        : { ...recorded.getSubscription.response, payload_type: 'Subscription' };
      const rawBody = JSON.stringify({ type, timestamp: occurredAt, data: { ...record, metadata, ...patch } });
      const id = `event-${type}`;
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac('sha256', webhookSecret).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
      const headers = new Headers({ 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` });
      expect(await billfn.handleWebhook({ provider: 'dodo', rawBody, headers })).toMatchObject({ ok: true });
      return list();
    }
  };
}

const canceled = { status: 'cancelled' };

describe('Dodo payment proof', () => {
  it.each([
    ['cancelled', 'canceled'],
    ['expired', 'expired']
  ])('dates a subscription that is already %s when BillFn first stores it', async (status, stored) => {
    expect(await store({ subscription: { status } }).verify()).toMatchObject([{ status: stored, purchasedAt: firstVerifiedAt }]);
  });

  it('dates a one-time purchase that is already refunded when BillFn first stores it', async () => {
    const purchases = await store({ payment: { refund_status: 'full' } }).verify('lifetime');
    expect(purchases).toMatchObject([{ status: 'canceled', purchasedAt: firstVerifiedAt }]);
  });

  it.each<[string, Patch, Patch?]>([
    ['a trial', { total_amount: 0 }, { trial_period_days: 14 }],
    ['a payment of zero', { total_amount: 0 }],
    ['a payment without an amount', { total_amount: null }],
    ['a failed payment', { status: 'failed' }],
    ['a pending payment', { status: 'processing' }],
    ['a payment of another customer', { customer: { customer_id: 'cus_other' } }],
    ['a payment that names no customer', { customer: null }],
    ['a subscription that names no customer', {}, { customer: null }],
    ['a payment and a subscription that name no customer', { customer: null }, { customer: null }],
    ['a payment that also charges another subscription', { subscription_ids: [subscriptionId, 'sub_other'] }],
    ['a payment for several subscriptions', { is_multi_subscription: true }]
  ])('leaves the time unknown for %s', async (_name, payment, subscription) => {
    // The session names the same payment again after a failed one, so no retry replaces it.
    const [purchase, ...others] = await store({ subscription: { ...canceled, ...subscription }, payment }).verify();
    expect(others).toEqual([]);
    expect(purchase).toMatchObject({ status: 'canceled' });
    expect(purchase).not.toHaveProperty('purchasedAt');
  });

  it('leaves the time unknown for a refunded one-time payment of zero', async () => {
    const [purchase] = await store({ payment: { total_amount: 0, refund_status: 'full' } }).verify('lifetime');
    expect(purchase).toMatchObject({ status: 'canceled' });
    expect(purchase).not.toHaveProperty('purchasedAt');
  });

  it.each<[string, Patch]>([
    ['checkout', { checkout_session_id: 'cks_other' }],
    ['billing account', { metadata: { billfn_billing_account_id: 'ba_other' } }],
    ['subscription', { subscription_id: 'sub_other', subscription_ids: ['sub_other'] }]
  ])('stores no purchase from a payment of another %s', async (_name, payment) => {
    const { verify, list } = store({ subscription: canceled, payment });
    await expect(verify()).rejects.toThrow();
    expect(await list()).toEqual([]);
  });

  it('leaves the time unknown when no payment is known', async () => {
    const [purchase] = await store({ subscription: canceled }).verify('month', { subscription_id: subscriptionId });
    expect(purchase).toMatchObject({ status: 'canceled' });
    expect(purchase).not.toHaveProperty('purchasedAt');
  });

  describe('an active subscription', () => {
    const trial = { trial_period_days: 14 };
    const free = { total_amount: 0 };

    it('has no paid time while its trial runs, read at checkout', async () => {
      const purchases = await store({ subscription: trial, payment: free }).verify();
      expect(purchases).toMatchObject([{ status: 'active', autoRenew: true }]);
      expect(purchases[0]).not.toHaveProperty('purchasedAt');
    });

    it.each([
      ['subscription.active', trial, 'payment.succeeded', {}],
      ['payment.succeeded', free, 'subscription.active', trial]
    ] as const)('has no paid time when its trial starts with %s, nor after a later event', async (type, patch, laterType, laterPatch) => {
      const { checkout, webhook } = store({});
      await checkout();
      const started = await webhook(type, patch);
      expect(started).toMatchObject([{ status: 'active', autoRenew: true }]);
      expect(started[0]).not.toHaveProperty('purchasedAt');
      const [purchase] = await webhook(laterType, laterPatch, '2026-12-21T00:00:00.000Z');
      expect(purchase).toMatchObject({ status: 'active' });
      expect(purchase).not.toHaveProperty('purchasedAt');
    });

    it.each(['subscription.active', 'payment.succeeded'] as const)('without a trial is dated at once by %s', async (type) => {
      const { checkout, webhook } = store({});
      await checkout();
      expect(await webhook(type)).toMatchObject([{ status: 'active', purchasedAt: firstVerifiedAt }]);
    });

    it.each<[string, Patch, Patch]>([
      ['without a trial is dated at once at checkout', {}, {}],
      ['without a trial is dated at checkout when its payment is no proof for another reason', {}, { is_multi_subscription: true }],
      ['with a trial is dated by its proven payment', trial, {}]
    ])('%s', async (_name, subscription, payment) => {
      expect(await store({ subscription, payment }).verify()).toMatchObject([{ status: 'active', purchasedAt: firstVerifiedAt }]);
    });

    it.each(['processing', 'failed', 'requires_customer_action', 'example_unknown_status'])(
      'has no paid time when Dodo already names it active while its payment is %s',
      async (status) => {
        const purchases = await store({ payment: { status } }).verify();
        expect(purchases).toMatchObject([{ status: 'active' }]);
        expect(purchases[0]).not.toHaveProperty('purchasedAt');
      }
    );
  });

  describe.each(['month', 'lifetime'] as const)('an active %s purchase', (interval) => {
    const free = { total_amount: 0 };

    it.each(['checkout', 'webhook'] as const)('has no paid time after a payment of zero, seen through the %s first', async (first) => {
      const { checkout, read, webhook } = store({ payment: free });
      const checkoutSessionId = await checkout(interval);
      const readings = [() => read(checkoutSessionId), () => webhook('payment.succeeded', free)];
      for (const reading of first === 'checkout' ? readings : readings.reverse()) {
        const purchases = await reading();
        expect(purchases).toMatchObject([{ status: 'active' }]);
        expect(purchases[0]).not.toHaveProperty('purchasedAt');
      }
    });

    it.each(['checkout', 'webhook'] as const)('is dated by a payment above zero, seen through the %s first', async (first) => {
      const { checkout, read, webhook } = store({});
      const checkoutSessionId = await checkout(interval);
      const purchases = await (first === 'checkout' ? read(checkoutSessionId) : webhook('payment.succeeded'));
      expect(purchases).toMatchObject([{ status: 'active', purchasedAt: firstVerifiedAt }]);
    });
  });
});
