import { memoryAdapter } from '@superfunctions/db/testing';
import { createBillFn } from '@billfn/core';
import { describe, expect, it } from 'vitest';
import { createDodoProvider } from '../index.js';
import recorded from './fixtures/dodo-api-v1.124.0.json';

const session = recorded.getCheckoutSession.response;
const subscriptionId = recorded.getSubscription.response.subscription_id;
const firstVerifiedAt = '2026-12-20T00:00:00.000Z';
const subject = { principalId: 'user_123' };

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
  return {
    /** Verifies a new checkout for the first time and returns the account's purchases. */
    async verify(interval: 'month' | 'lifetime' = 'month', payload?: Patch) {
      const created = await billfn.createCheckout({ subject, planKey: 'nucleus', provider: 'dodo', interval });
      if (!created.ok) throw new Error('checkout failed');
      const { checkoutSessionId } = created.data.checkoutSession;
      await billfn.verifyCheckout({ subject, checkoutSessionId, ...(payload ? { payload } : {}) });
      return billfn.services.subscriptions.list({ subject });
    },
    list: () => billfn.services.subscriptions.list({ subject })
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
});
