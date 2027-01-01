import { createHmac } from 'node:crypto';
import { memoryAdapter } from '@superfunctions/db/testing';
import { createBillFn } from '@billfn/core';
import { describe, expect, it } from 'vitest';
import { createDodoProvider } from '../index.js';
import recorded from './fixtures/dodo-api-v1.124.0.json';

const session = recorded.getCheckoutSession.response;
const subscriptionId = recorded.getSubscription.response.subscription_id;
const firstVerifiedAt = '2026-12-20T00:00:00.000Z';
const day21 = '2026-12-21T00:00:00.000Z';
const day22 = '2026-12-22T00:00:00.000Z';
const subject = { principalId: 'user_123' };
const webhookSecret = Buffer.from('test-webhook-secret');

type Patch = Record<string, unknown>;

/** BillFn over Dodo's recorded answers, changed by the patches and carrying the metadata of the checkout BillFn created. */
function store(patches: { subscription?: Patch; payment?: Patch; session?: Patch }) {
  let metadata: Patch = {};
  let now: string = firstVerifiedAt;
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
    now: () => new Date(now),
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
    /** The billing account the checkout was created for. */
    accountId: () => String(metadata.billfn_billing_account_id),
    checkout,
    list,
    read,
    setTime: (at: string) => { now = at; },
    /** Verifies a new checkout for the first time and returns the account's purchases. */
    async verify(interval?: 'month' | 'lifetime', payload?: Patch) {
      return read(await checkout(interval), payload);
    },
    /** Delivers an event about the purchase, signed with the secret, and returns the account's purchases. */
    async webhook(type: 'subscription.active' | 'payment.succeeded' | 'payment.failed' | 'refund.succeeded', patch: Patch = {}, occurredAt: string = firstVerifiedAt, secret = webhookSecret) {
      now = occurredAt;
      const { paymentSucceededForSubscription, paymentSucceededOneTime } = recorded.webhooks;
      if (type === 'refund.succeeded') patch = { ...recorded.webhooks.refundSucceeded.data, payment_id: session.payment_id, ...patch };
      const record = type === 'refund.succeeded' ? {} : type.startsWith('payment.')
        ? { customer: recorded.getSubscription.response.customer, ...(metadata.billfn_product_id === 'pdt_nucleus_lifetime' ? paymentSucceededOneTime : paymentSucceededForSubscription).data }
        : { ...recorded.getSubscription.response, payload_type: 'Subscription' };
      const rawBody = JSON.stringify({ type, timestamp: occurredAt, data: { ...record, metadata, ...patch } });
      const id = `event-${type}-${occurredAt}`;
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac('sha256', secret).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
      const headers = new Headers({ 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` });
      expect(await billfn.handleWebhook({ provider: 'dodo', rawBody, headers })).toMatchObject({ ok: true });
      return list();
    }
  };
}

describe('Dodo payment proof', () => {
  it.each<[string, Patch, string]>([
    ['is active', {}, 'active'],
    ['is already refunded', { refund_status: 'full' }, 'canceled']
  ])('dates a one-time purchase that %s when BillFn first stores it', async (_name, payment, status) => {
    expect(await store({ payment }).verify('lifetime')).toMatchObject([{ status, purchasedAt: firstVerifiedAt }]);
  });

  it.each<[string, Patch, string]>([
    ['a payment of zero', { total_amount: 0 }, 'active'],
    ['a refunded payment of zero', { total_amount: 0, refund_status: 'full' }, 'canceled'],
    ['a payment without an amount', { total_amount: null }, 'active'],
    ['a failed payment', { status: 'failed' }, 'failed'],
    ['a pending payment', { status: 'processing' }, 'pending']
  ])('leaves the time unknown for %s', async (_name, payment, status) => {
    const [purchase, ...others] = await store({ payment }).verify('lifetime');
    expect(others).toEqual([]);
    expect(purchase).toMatchObject({ status });
    expect(purchase).not.toHaveProperty('purchasedAt');
  });

  it.each<[string, Patch]>([
    ['checkout', { checkout_session_id: 'cks_other' }],
    ['billing account', { metadata: { billfn_billing_account_id: 'ba_other' } }]
  ])('stores no purchase from a payment of another %s', async (_name, payment) => {
    const { verify, list } = store({ payment });
    await expect(verify('lifetime')).rejects.toThrow();
    expect(await list()).toEqual([]);
  });

  it.each<[string, Patch, string | undefined]>([
    ['this checkout', {}, firstVerifiedAt],
    ['another checkout', { checkout_session_id: 'cks_other' }, undefined],
    ['no checkout', { checkout_session_id: null }, undefined]
  ])('dates a purchase verified with a named payment of %s only when the payment was made through it', async (_name, payment, purchasedAt) => {
    const [purchase] = await store({ payment }).verify('lifetime', { payment_id: session.payment_id });
    expect(purchase).toMatchObject({ status: 'active' });
    expect(purchase.purchasedAt).toBe(purchasedAt);
  });

  it.each(['checkout', 'webhook'] as const)('dates a purchase whose payment was open from the %s that sees it succeed', async (through) => {
    const payment: Patch = { status: 'processing' };
    const { checkout, read, webhook, setTime } = store({ payment });
    const checkoutSessionId = await checkout('lifetime');
    expect((await read(checkoutSessionId))[0]).not.toHaveProperty('purchasedAt');
    if (through === 'webhook') {
      expect(await webhook('payment.succeeded', {}, day21)).toMatchObject([{ status: 'active', purchasedAt: day21 }]);
    }
    payment.status = 'succeeded';
    if (through === 'checkout') {
      setTime(day21);
      expect(await read(checkoutSessionId)).toMatchObject([{ status: 'active', purchasedAt: day21 }]);
    }
    expect(await webhook('payment.succeeded', {}, day22)).toMatchObject([{ status: 'active', purchasedAt: day21 }]);
  });

  it('gives no time to an event with a wrong signature', async () => {
    const { verify, webhook, list } = store({ payment: { status: 'processing' } });
    await verify('lifetime');
    await expect(webhook('payment.succeeded', {}, day21, Buffer.from('test-other-secret'))).rejects.toThrow('signature');
    expect(await list()).toMatchObject([{ status: 'pending' }]);
    expect(await webhook('payment.succeeded', {}, day22)).toMatchObject([{ purchasedAt: day22 }]);
  });

  it('dates the payment that succeeded after a declined one', async () => {
    const payment: Patch = { status: 'failed' };
    const { checkout, read, webhook } = store({ payment });
    const checkoutSessionId = await checkout('lifetime');
    expect(await read(checkoutSessionId)).toMatchObject([{ status: 'failed' }]);
    const purchases = await webhook('payment.succeeded', { payment_id: 'pay_retry' }, day21);
    expect(purchases.filter(({ status }) => status === 'active')).toMatchObject([{ purchasedAt: day21 }]);
    expect(purchases.filter(({ status }) => status === 'failed').every((purchase) => !('purchasedAt' in purchase))).toBe(true);
    // Dodo can also let the same payment succeed after a first decline.
    expect((await webhook('payment.succeeded', {}, day22)).map(({ status, purchasedAt }) => [status, purchasedAt]))
      .toEqual([['active', day22], ['active', day21]]);
  });

  it.each<[string, Patch, string | undefined]>([
    ['the same account', {}, day21],
    ['no account', { metadata: {} }, day21],
    ['another account', { metadata: { billfn_billing_account_id: 'ba_other' } }, undefined]
  ])('dates a purchase from a refund notice without metadata only when the payment does not name another account: %s', async (_name, named, purchasedAt) => {
    const payment: Patch = { status: 'processing' };
    const { verify, webhook } = store({ payment });
    await verify('lifetime');
    Object.assign(payment, { status: 'succeeded', refund_status: 'full' }, named);
    const [purchase] = await webhook('refund.succeeded', { metadata: {} }, day21);
    expect(purchase).toMatchObject({ status: 'canceled' });
    expect(purchase.purchasedAt).toBe(purchasedAt);
  });

  it.each(['checkout', 'webhook'] as const)('dates a subscription when its first payment is proven, seen through the %s first', async (first) => {
    const { checkout, read, webhook } = store({});
    const checkoutSessionId = await checkout();
    const readings = [() => read(checkoutSessionId), () => webhook('payment.succeeded'), () => webhook('subscription.active')];
    // As the Dodo package reports a payment that names no subscription: like a one-time purchase.
    const unnamed = () => webhook('payment.succeeded', { subscription_id: null, subscription_ids: [] }, day21);
    let firstPaymentSeen = first === 'checkout';
    for (const reading of [...(first === 'checkout' ? readings : readings.reverse()), unnamed]) {
      const [purchase, ...others] = await reading();
      expect(others).toEqual([]);
      expect(purchase).toMatchObject({ status: 'active', priceKind: 'subscription' });
      if (firstPaymentSeen) expect(purchase).toHaveProperty('purchasedAt', firstVerifiedAt);
      else expect(purchase).not.toHaveProperty('purchasedAt');
      firstPaymentSeen = true;
    }
  });
});

describe('Dodo payment proof of a subscription', () => {
  const free = { total_amount: 0 };
  const trial = { trial_period_days: 14 };
  const dec23 = '2026-12-23T00:00:00.000Z';
  /** The record after a renewal: its billing period no longer starts at its creation. */
  const renewed = { previous_billing_date: '2026-12-17T09:01:00Z', next_billing_date: '2027-01-17T09:01:00Z' };
  const undated = (purchases: Awaited<ReturnType<ReturnType<typeof store>['list']>>, status = 'active') => {
    expect(purchases).toMatchObject([{ status, priceKind: 'subscription' }]);
    expect(purchases[0]).not.toHaveProperty('purchasedAt');
  };

  it.each([
    ['active', 'active'],
    ['cancelled', 'canceled'],
    ['expired', 'expired']
  ])('dates a subscription that is %s when BillFn first stores it from its succeeded payment', async (status, stored) => {
    expect(await store({ subscription: { status } }).verify()).toMatchObject([{ status: stored, purchasedAt: firstVerifiedAt }]);
  });

  it.each<[string, Patch, Patch?]>([
    ['a payment of zero', free],
    ['a payment without an amount', { total_amount: null }],
    ['a failed payment', { status: 'failed' }],
    ['a pending payment', { status: 'processing' }],
    ['a payment of another customer', { customer: { customer_id: 'cus_other' } }],
    ['a payment that names no customer', { customer: null }],
    ['a payment and a subscription that name no customer', { customer: null }, { customer: null }],
    ['a payment that also charges another subscription', { subscription_ids: [subscriptionId, 'sub_other'] }],
    ['a payment for several subscriptions', { is_multi_subscription: true }]
  ])('leaves the time of an ended subscription unknown for %s', async (_name, payment, subscription) => {
    undated(await store({ subscription: { status: 'cancelled', ...subscription }, payment }).verify(), 'canceled');
  });

  it.each<[string, Patch]>([
    ['checkout', { checkout_session_id: 'cks_other' }],
    ['billing account', { metadata: { billfn_billing_account_id: 'ba_other' } }],
    ['subscription', { subscription_id: 'sub_other', subscription_ids: ['sub_other'] }]
  ])('stores no subscription from a payment of another %s', async (_name, payment) => {
    const { verify, list } = store({ payment });
    await expect(verify()).rejects.toThrow();
    expect(await list()).toEqual([]);
  });

  it.each(['processing', 'requires_customer_action', 'failed'])('dates one that is active while its payment is %s from the event of that payment', async (status) => {
    const { verify, webhook } = store({ payment: { status } });
    undated(await verify());
    undated(await webhook('subscription.active', {}, day21));
    expect(await webhook('payment.succeeded', {}, day22)).toMatchObject([{ status: 'active', purchasedAt: day22 }]);
    expect(await webhook('payment.succeeded', { payment_id: 'pay_renewal' }, dec23)).toMatchObject([{ purchasedAt: day22 }]);
  });

  it('leaves the time unknown when another payment than the open one succeeds', async () => {
    const { verify, webhook } = store({ payment: { status: 'processing' } });
    await verify();
    undated(await webhook('payment.succeeded', { payment_id: 'pay_renewal' }, day21));
  });

  it('dates one that its event names active first, and not from a declined payment', async () => {
    const { checkout, webhook } = store({});
    await checkout();
    undated(await webhook('subscription.active'));
    undated(await webhook('payment.failed', { status: 'failed' }, day21));
    expect(await webhook('payment.succeeded', {}, day22)).toMatchObject([{ status: 'active', purchasedAt: day22 }]);
  });

  it('dates one verified by its subscription id, also from a payment event older than that read', async () => {
    const { verify, webhook } = store({});
    undated(await verify('month', { subscription_id: subscriptionId }));
    expect(await webhook('payment.succeeded', {}, '2026-12-19T00:00:00.000Z')).toMatchObject([{ status: 'active', purchasedAt: '2026-12-19T00:00:00.000Z' }]);
  });

  it.each(['checkout', 'webhook'] as const)('dates a trial, seen through the %s first, from its first charge above zero', async (first) => {
    const { checkout, read, webhook } = store({ subscription: trial, payment: free });
    const checkoutSessionId = await checkout();
    undated(await (first === 'checkout' ? read(checkoutSessionId) : webhook('subscription.active', trial)));
    undated(await webhook('payment.succeeded', free));
    undated(await webhook('subscription.active', { ...trial, ...renewed }, day21));
    expect(await webhook('payment.succeeded', { payment_id: 'pay_first_charge' }, day22)).toMatchObject([{ purchasedAt: day22 }]);
    expect(await webhook('payment.succeeded', { payment_id: 'pay_renewal' }, dec23)).toMatchObject([{ purchasedAt: day22 }]);
  });

  it.each<[string, Patch]>([
    ['renewed before', renewed],
    ['charged after its trial', { ...trial, previous_billing_date: '2026-12-01T09:01:00Z', next_billing_date: '2027-01-01T09:01:00Z' }],
    ['sent without its creation time', { created_at: null }]
  ])('leaves the time unknown for a subscription first stored from the event of one that was %s', async (_name, subscription) => {
    const { checkout, webhook } = store({});
    await checkout();
    undated(await webhook('subscription.active', subscription));
    undated(await webhook('payment.succeeded', { payment_id: 'pay_renewal' }, day21));
  });

  it.each<[string, Patch, false | undefined]>([
    ['in its first period', {}, false],
    ['paid an hour after its creation', { previous_billing_date: '2026-11-17T10:01:00Z' }, false],
    ['in its trial', { ...trial, next_billing_date: '2026-12-01T09:01:00Z' }, false],
    ['renewed after a month', renewed, undefined],
    ['renewed after a day', { previous_billing_date: '2026-11-18T09:01:00Z', next_billing_date: '2026-11-19T09:01:00Z' }, undefined],
    ['moved to another product', { product_id: 'pdt_nucleus_year' }, undefined]
  ])('says that nothing is paid yet for a subscription %s only when that is certain', async (_name, patch, paymentConfirmed) => {
    const record = { ...recorded.getSubscription.response, ...patch };
    const dodo = createDodoProvider({ apiKey: 'test-key', fetch: async () => Response.json(record) });
    const linked = { providerSubscriptionId: subscriptionId } as Parameters<NonNullable<typeof dodo.fetchLinkedSubscription>>[0]['subscription'];
    const state = await dodo.fetchLinkedSubscription?.({ subscription: linked });
    expect(state).toMatchObject({ subscriptionStatus: 'active' });
    expect(state?.paymentConfirmed).toBe(paymentConfirmed);
  });

  it('leaves the time unknown when a free first payment is read after the trial was charged', async () => {
    const { verify, webhook } = store({
      subscription: { ...trial, previous_billing_date: '2026-12-01T09:01:00Z', next_billing_date: '2027-01-01T09:01:00Z' }, payment: free
    });
    undated(await verify());
    undated(await webhook('payment.succeeded', { payment_id: 'pay_renewal' }, day21));
  });

  it.each<[string, Partial<Record<'notice' | 'payment' | 'subscription', 'own' | 'other'>>, boolean]>([
    ['only the payment names another account', { payment: 'other' }, false],
    ['the payment names another account than the notice', { notice: 'own', payment: 'other' }, false],
    ['the payment names another account than the subscription', { payment: 'other', subscription: 'own' }, false],
    ['only the payment names the account', { payment: 'own' }, true],
    ['all three name the account', { notice: 'own', payment: 'own', subscription: 'own' }, true],
    ['none names an account', {}, true]
  ])('dates a payment read for a notice without a customer only for its own account: %s', async (_name, named, dated) => {
    const patches: { payment: Patch; subscription: Patch } = { payment: {}, subscription: {} };
    const { accountId, checkout, webhook } = store(patches);
    await checkout();
    undated(await webhook('subscription.active'));
    expect(accountId()).not.toBe('undefined');
    const metadata = (record: keyof typeof named) => ({
      metadata: named[record] ? { billfn_billing_account_id: named[record] === 'own' ? accountId() : 'ba_other' } : {}
    });
    Object.assign(patches.payment, metadata('payment'));
    Object.assign(patches.subscription, metadata('subscription'));
    const purchases = await webhook('payment.succeeded', { customer: null, ...metadata('notice') }, day21);
    if (dated) expect(purchases).toMatchObject([{ status: 'active', purchasedAt: day21 }]);
    else undated(purchases);
  });

  it.each<[string, Patch]>([
    ['of another billing account', { metadata: { billfn_billing_account_id: 'ba_other' } }],
    ['that also charges another subscription', { subscription_ids: [subscriptionId, 'sub_other'] }],
    ['for several subscriptions', { is_multi_subscription: true }],
    ['of another subscription', { subscription_id: 'sub_other', subscription_ids: ['sub_other'], metadata: {}, checkout_session_id: null }],
    ['that names no subscription', { subscription_id: null, subscription_ids: [] }]
  ])('gives no time from the event of a payment %s', async (_name, patch) => {
    const { checkout, webhook } = store({});
    await checkout();
    await webhook('subscription.active');
    undated(await webhook('payment.succeeded', patch, day21));
  });
});
