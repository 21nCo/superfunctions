import { createHmac } from 'node:crypto';
import { createBillFn, type BillFnVerifyCheckoutInput } from '@billfn/core';
import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it } from 'vitest';
import { createDodoProvider } from '../index.js';
import recorded from './fixtures/dodo-api-v1.124.0.json';

const subscription = recorded.getSubscription.response;
const startingPayment = recorded.getSubscriptionPayment.response;
const incomingPayment = {
  ...recorded.webhooks.paymentSucceededForSubscription.data,
  customer: subscription.customer
};
const customerlessPayment = recorded.webhooks.paymentSucceededForSubscription.data;
const secret = Buffer.from('test-dodo-payment-evidence');
const paymentPath = `/payments/${startingPayment.payment_id}`;
const subscriptionPath = `/subscriptions/${subscription.subscription_id}`;

function adapter(
  payment: Record<string, unknown> = startingPayment,
  history: Array<Pick<typeof startingPayment, 'payment_id' | 'status' | 'total_amount' | 'created_at'>> = [],
  read?: (path: string, params: URLSearchParams) => Response | undefined
) {
  return createDodoProvider({
    apiKey: 'test-dodo-api-key',
    webhookSecret: 'whsec_' + secret.toString('base64'),
    fetch: async (input) => {
      const url = new URL(String(input));
      const override = read?.(url.pathname, url.searchParams);
      if (override) return override;
      switch (url.pathname) {
        case subscriptionPath:
          return Response.json(subscription);
        case `/payments/${payment.payment_id}`:
          return Response.json(payment);
        case '/payments':
          if (url.searchParams.get('status') === 'failed') {
            return Response.json({ items: [] });
          }
          expect(Object.fromEntries(url.searchParams)).toEqual({
            subscription_id: subscription.subscription_id, status: 'succeeded', total_amount_gte: '1', page_size: '2'
          });
          return Response.json({ items: history });
        default:
          return new Response(null, { status: 404 });
      }
    }
  });
}

function notice(data: Record<string, unknown>) {
  const rawBody = JSON.stringify({ type: 'payment.succeeded', data });
  const id = 'event-payment-evidence';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
  const headers = new Headers({
    'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}`
  });
  return { rawBody, headers };
}

async function parsePayment(provider: ReturnType<typeof adapter>, payment: Record<string, unknown>) {
  const [event] = await provider.parseWebhook!(notice(payment));
  return event;
}

async function paymentWebhook(provider: ReturnType<typeof adapter>, payment: Record<string, unknown>) {
  return (await parsePayment(provider, payment)).billingState;
}

describe('subscription payment evidence', () => {
  function checkoutInput(): BillFnVerifyCheckoutInput {
    const { metadata, payment_id: paymentId, checkout_session_id: checkoutId } = startingPayment;
    const price = {
      priceId: metadata.billfn_price_id, provider: 'dodo', providerProductId: metadata.billfn_product_id,
      currency: 'USD', amount: 1200, kind: 'subscription', interval: 'month'
    } as const;
    const at = startingPayment.created_at;
    return {
      checkoutSession: {
        checkoutSessionId: metadata.billfn_checkout_session_id, billingAccountId: metadata.billfn_billing_account_id,
        planKey: 'test-plan', priceId: price.priceId, provider: 'dodo', providerCheckoutId: checkoutId,
        providerSubscriptionId: subscription.subscription_id, providerChargeId: paymentId,
        status: 'succeeded', createdAt: at, updatedAt: at
      },
      billingAccount: {
        id: metadata.billfn_billing_account_id, ownerId: 'test-user', ownerType: 'user', createdAt: at, updatedAt: at
      },
      plan: { productKey: 'test-product', planKey: 'test-plan', displayName: 'Test plan', features: {}, limits: {}, prices: [price] },
      price
    };
  }

  it('checks the recorded starting payment when the checkout already names its subscription', async () => {
    const input = checkoutInput();
    const paymentId = startingPayment.payment_id;
    expect(await adapter({ ...startingPayment, status: 'processing' }).verifyCheckout!(input))
      .toMatchObject({ providerChargeId: paymentId, paymentConfirmed: false });
    expect(await adapter().verifyCheckout!(input)).toMatchObject({ providerChargeId: paymentId, paymentConfirmed: true });
  });

  it.each([false, true])('keeps verifying after a renewal replaced the recorded charge (read unavailable: %s)', async (unavailable) => {
    const input = checkoutInput();
    const renewalId = 'test-renewal-payment';
    const renewal = { ...incomingPayment, payment_id: renewalId, charge_type: 'renewal', checkout_session_id: null, metadata: {} };
    const renewed = { ...subscription, previous_billing_date: subscription.next_billing_date, next_billing_date: '2027-01-17T09:01:00Z' };
    const provider = adapter(startingPayment, [startingPayment, renewal], (path) => {
      if (path === `/payments/${renewalId}`) return unavailable ? new Response(null, { status: 404 }) : Response.json(renewal);
      if (path === subscriptionPath) return Response.json(renewed);
      return undefined;
    });
    expect(await provider.verifyCheckout!(input)).toMatchObject({ providerChargeId: startingPayment.payment_id, paymentConfirmed: true });
    const state = await paymentWebhook(provider, renewal);
    expect(state?.providerChargeId).toBe(renewalId);
    input.checkoutSession.providerChargeId = state?.providerChargeId;
    const verified = await provider.verifyCheckout!(input);
    expect(verified.subscriptionStatus).toBe('active');
    expect(verified.paymentConfirmed).toBeUndefined();
    expect(verified.providerChargeId).toBeUndefined();
  });

  describe('with a recorded charge whose payment cannot be read', () => {
    const chargeId = startingPayment.payment_id;
    const answer = (status: number) => () => new Response(null, { status });
    const noNetwork = () => { throw new TypeError('test network failure'); };
    const temporary: Array<[string, () => Response]> = [
      ['status 408', answer(408)], ['status 429', answer(429)], ['status 503', answer(503)], ['a network error', noNetwork]
    ];
    const verify = (payment: Record<string, unknown>, overrides: Record<string, () => Response>) =>
      adapter({ ...startingPayment, ...payment }, [], (path) => overrides[path]?.()).verifyCheckout!(checkoutInput());

    it.each(temporary)('keeps the charge without a proof for now: %s', async (_name, unavailable) => {
      const state = await verify({}, { [paymentPath]: unavailable });
      expect(state).toMatchObject({ subscriptionStatus: 'active', providerChargeId: chargeId, paymentConfirmed: false });
      const renewed = { ...subscription, previous_billing_date: subscription.next_billing_date, next_billing_date: '2027-01-17T09:01:00Z' };
      const later = await verify({}, { [paymentPath]: unavailable, [subscriptionPath]: () => Response.json(renewed) });
      expect(later.providerChargeId).toBe(chargeId);
      expect(later.paymentConfirmed).toBeUndefined();
    });

    it.each(temporary)('keeps a declined charge while its retry cannot be read: %s', async (_name, unavailable) => {
      const checkoutPath = `/checkouts/${startingPayment.checkout_session_id}`;
      const retried = () => Response.json({ id: startingPayment.checkout_session_id, payment_id: 'test-replacement-payment' });
      for (const overrides of [
        { [checkoutPath]: unavailable },
        { [checkoutPath]: retried, '/payments/test-replacement-payment': unavailable }
      ]) {
        const state = await verify({ status: 'failed' }, overrides);
        expect(state).toMatchObject({ providerChargeId: chargeId, paymentConfirmed: false });
        expect(state.replacedUnpaidChargeId).toBeUndefined();
        const other = await verify({ status: 'failed', subscription_id: 'test-other-subscription' }, overrides);
        expect(other.providerChargeId).toBeUndefined();
      }
    });

    it.each<[string, Record<string, unknown>, Record<string, () => Response>]>([
      ['does not exist', {}, { [paymentPath]: answer(404) }],
      ['names another subscription', { subscription_id: 'test-other-subscription' }, {}],
      ['names another billing account', { metadata: { ...startingPayment.metadata, billfn_billing_account_id: 'test-other-account' } }, {}],
      ['names another checkout', { checkout_session_id: 'test-other-checkout' }, {}]
    ])('drops the charge when its payment %s', async (_name, payment, overrides) => {
      const state = await verify(payment, overrides);
      expect(state.subscriptionStatus).toBe('active');
      expect(state.providerChargeId).toBeUndefined();
    });
  });

  it('finds the first payment of a checkout that knows its subscription and no charge', async () => {
    const input = checkoutInput();
    input.checkoutSession.providerChargeId = undefined;
    const checkoutPath = `/checkouts/${startingPayment.checkout_session_id}`;
    const verify = (payment: Record<string, unknown>, overrides: Record<string, () => Response> = {}) =>
      adapter({ ...startingPayment, ...payment }, [], (path) => overrides[path]?.() ?? (path === checkoutPath
        ? Response.json({ id: startingPayment.checkout_session_id, payment_id: startingPayment.payment_id })
        : undefined)).verifyCheckout!(input);

    expect(await verify({})).toMatchObject({
      subscriptionStatus: 'active', providerChargeId: startingPayment.payment_id, paymentConfirmed: true
    });
    const unavailable = () => new Response(null, { status: 503 });
    const renewed = { ...subscription, previous_billing_date: subscription.next_billing_date, next_billing_date: '2027-01-17T09:01:00Z' };
    for (const [state, paymentConfirmed] of [
      [await verify({ status: 'processing' }), false],
      [await verify({ customer: { ...subscription.customer, customer_id: 'test-other-customer' } }), false],
      [await verify({ checkout_session_id: 'test-wrong-checkout' }), false],
      [await verify({}, { [checkoutPath]: unavailable }), false],
      [await verify({}, { [paymentPath]: unavailable }), false],
      // The row can hold the charge of a renewal by now, which the first payment must not replace.
      [await verify({}, { [subscriptionPath]: () => Response.json(renewed) }), undefined]
    ] as const) {
      expect(state.subscriptionStatus).toBe('active');
      expect(state.paymentConfirmed).toBe(paymentConfirmed);
      expect(state.providerChargeId).toBeUndefined();
    }
  });

  it.each([
    ['succeeded', true],
    ['processing', false],
    ['failed', 'nothing_charged']
  ] as const)('reports the declined charge a retry that is %s replaced in the same checkout', async (status, paymentConfirmed) => {
    const retry = { ...startingPayment, payment_id: 'test-replacement-payment', status };
    const declined = { ...startingPayment, status: 'failed' };
    const provider = adapter(declined, [], (path) => {
      if (path === `/checkouts/${startingPayment.checkout_session_id}`) {
        return Response.json({ id: startingPayment.checkout_session_id, payment_id: retry.payment_id });
      }
      return path === `/payments/${retry.payment_id}` ? Response.json(retry) : undefined;
    });
    expect(await provider.verifyCheckout!(checkoutInput())).toMatchObject({
      providerChargeId: retry.payment_id, paymentConfirmed, replacedUnpaidChargeId: declined.payment_id
    });
  });

  it('confirms payment only for the customer of the subscription', async () => {
    const matching = { ...incomingPayment, charge_type: 'new' };
    expect(await paymentWebhook(adapter(), matching)).toMatchObject({
      paymentConfirmed: true, paymentProviderCheckoutId: incomingPayment.checkout_session_id
    });
    const otherCustomer = { ...subscription.customer, customer_id: 'test-other-customer' };
    expect(await paymentWebhook(adapter(), { ...matching, customer: otherCustomer }))
      .not.toHaveProperty('paymentConfirmed');
  });

  it.each([
    ['the same checkout', {}, false, startingPayment.payment_id],
    ['another checkout', { checkout_session_id: 'test-other-checkout' }, false, undefined],
    ['another customer', { customer: { customer_id: 'test-other-customer' } }, false, undefined],
    ['another subscription', { subscription_id: 'test-other-subscription' }, false, undefined],
    ['a charge still processing', { status: 'processing' }, false, undefined],
    ['a previously paid subscription', {}, true, undefined]
  ] as const)('checks a declined charge on successful retry notice: %s', async (_name, patch, previouslyPaid, replacedId) => {
    const retry = { ...startingPayment, payment_id: 'test-replacement-payment', charge_type: 'new' };
    const declined = { ...startingPayment, status: 'failed', ...patch };
    const provider = adapter(declined, previouslyPaid ? [retry, startingPayment] : [retry], (path, params) => {
      if (path === '/payments' && params.get('status') === 'failed') {
        expect(Object.fromEntries(params)).toEqual({
          subscription_id: subscription.subscription_id, status: 'failed', page_size: '2'
        });
        return Response.json({ items: [{ payment_id: declined.payment_id }] });
      }
    });
    const state = await paymentWebhook(provider, retry);
    expect(state).toMatchObject({ providerChargeId: retry.payment_id, paymentConfirmed: true });
    expect(state?.replacedUnpaidChargeId).toBe(replacedId);
  });

  it.each([503, 404])('retries the replacement evidence read only for a temporary failure (%s)', async (status) => {
    const provider = adapter(startingPayment, [], (path, params) => path === '/payments' && params.get('status') === 'failed'
      ? new Response(null, { status })
      : undefined);
    const event = await parsePayment(provider, incomingPayment);
    expect(event.retryPaymentEvidence).toBe(status === 503 ? true : undefined);
    expect(event.billingState?.paymentConfirmed).toBe(status === 503 ? undefined : true);
    expect(event.billingState?.replacedUnpaidChargeId).toBeUndefined();
  });

  it.each([false, true])('reads the customer omitted by the recorded notice (other customer: %s)', async (other) => {
    const payment = other ? { ...startingPayment, customer: { ...subscription.customer, customer_id: 'test-other-customer' } } : startingPayment;
    const event = await parsePayment(adapter(payment), customerlessPayment);
    expect(event.billingState?.paymentConfirmed).toBe(other ? undefined : true);
    expect(event.retryPaymentEvidence).toBeUndefined();
  });

  it.each([
    ['another Dodo checkout', { checkout_session_id: 'test-wrong-checkout' }],
    ['another BillFn checkout', { checkout_session_id: null, metadata: { ...incomingPayment.metadata, billfn_checkout_session_id: 'test-wrong-checkout' } }],
    ['a mixed cart', { product_cart: [{ product_id: 'test-one-time-item', quantity: 1 }] }]
  ])('gives no proof for %s', async (_name, patch) => {
    const provider = adapter(startingPayment, [], (path) => path === subscriptionPath
      ? Response.json({ ...subscription, checkout_session_id: startingPayment.checkout_session_id })
      : undefined);
    expect((await paymentWebhook(provider, { ...incomingPayment, charge_type: 'new', ...patch }))?.paymentConfirmed).toBeUndefined();
  });

  it('does not ask for a retry when the provider says the payment does not exist', async () => {
    const event = await parsePayment(adapter({}, [], () => new Response(null, { status: 404 })), customerlessPayment);
    expect(event.retryPaymentEvidence).toBeUndefined();
    expect(event.billingState?.paymentConfirmed).toBeUndefined();
  });

  it.each([
    ['an unreadable payment', false],
    ['an unreadable replacement history', false],
    ['an unreadable replacement history', true]
  ] as const)('handles %s with a processed receipt: %s', async (read, processed) => {
    let unavailable = false;
    const provider = adapter(startingPayment, [], (path, params) => {
      const failedRead = read === 'an unreadable payment'
        ? path === paymentPath
        : path === '/payments' && params.get('status') === 'failed';
      return failedRead && unavailable ? new Response(null, { status: 503 }) : undefined;
    });
    const db = memoryAdapter({ debug: false });
    const billfn = createBillFn({ db, providers: { dodo: provider }, catalog: { plans: [checkoutInput().plan] } });
    const input = { provider: 'dodo' as const, ...notice(customerlessPayment) };
    const stored = (model: string) => db.findMany({ model, where: [], namespace: 'billfn' });
    if (processed) {
      await expect(billfn.handleWebhook(input)).resolves.toMatchObject({ ok: true, data: { processed: 1 } });
      const models = ['webhookReceipts', 'reconciliationJobs', 'subscriptions', 'billingEvents'];
      const before = await Promise.all(models.map(stored));
      expect(before[0]).toMatchObject([{ processedAt: expect.any(String) }]);
      unavailable = true;
      await expect(billfn.handleWebhook(input)).resolves.toMatchObject({
        ok: true, data: { accepted: true, processed: 0 }
      });
      expect(await Promise.all(models.map(stored))).toEqual(before);
      return;
    }

    unavailable = true;
    await expect(billfn.handleWebhook(input)).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR', retryable: true });
    expect(await stored('webhookReceipts')).toHaveLength(0);
    expect(await stored('subscriptions')).toHaveLength(0);
    unavailable = false;
    expect(await billfn.handleWebhook(input)).toMatchObject({ ok: true });
    expect(await stored('webhookReceipts')).toHaveLength(1);
  });

  it('acknowledges a processed delivery again without reading from the provider', async () => {
    let reads = 0;
    let hanging = false;
    const provider = createDodoProvider({
      apiKey: 'test-dodo-api-key',
      webhookSecret: 'whsec_' + secret.toString('base64'),
      fetch: (input) => {
        reads += 1;
        if (hanging) return new Promise<Response>(() => {});
        const { pathname } = new URL(String(input));
        if (pathname === '/payments') return Promise.resolve(Response.json({ items: [] }));
        return Promise.resolve(Response.json(pathname === subscriptionPath ? subscription : startingPayment));
      }
    });
    const billfn = createBillFn({
      db: memoryAdapter({ debug: false }), providers: { dodo: provider }, catalog: { plans: [checkoutInput().plan] }
    });
    const input = { provider: 'dodo' as const, ...notice(customerlessPayment) };
    await expect(billfn.handleWebhook(input)).resolves.toMatchObject({ ok: true, data: { processed: 1 } });
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    hanging = true;
    await expect(billfn.handleWebhook(input)).resolves.toMatchObject({ ok: true, data: { accepted: true, processed: 0 } });
    expect(reads).toBe(0);
  });

  it('asks whether a delivery was processed only after its signature is verified', async () => {
    const asked: string[] = [];
    const isProcessed = async (providerEventId: string) => asked.push(providerEventId) > 0;
    const signed = notice(customerlessPayment);
    await expect(adapter().parseWebhook!({ ...signed, rawBody: `${signed.rawBody} `, isProcessed }))
      .rejects.toMatchObject({ code: 'BILLFN_WEBHOOK_SIGNATURE_INVALID' });
    expect(asked).toEqual([]);
    const [event] = await adapter().parseWebhook!({ ...signed, isProcessed });
    expect(asked).toEqual(['event-payment-evidence']);
    expect(event).toMatchObject({ providerEventId: 'event-payment-evidence', signatureVerified: true });
    expect(event.billingState?.paymentConfirmed).toBeUndefined();
  });

  it.each([false, true])('checks for a previous positive charge before dating a recurring payment (previous charge: %s)', async (previous) => {
    const payment = { ...incomingPayment, payment_id: 'test-recurring-payment', charge_type: 'renewal', checkout_session_id: null };
    const history = previous ? [payment, startingPayment] : [payment];
    const state = await paymentWebhook(adapter(startingPayment, history), payment);
    expect(state).toMatchObject({ providerChargeId: payment.payment_id, subscriptionStatus: 'active' });
    expect(state?.paymentConfirmed).toBe(previous ? undefined : true);
  });

  it('keeps a zero recurring payment unpaid when the history has no positive charge', async () => {
    const payment = { ...incomingPayment, total_amount: 0, charge_type: 'renewal', checkout_session_id: null };
    expect((await paymentWebhook(adapter(), payment))?.paymentConfirmed).toBe('nothing_charged');
  });

  it.each([
    ['after', '2026-12-17T09:01:00Z', 'nothing_charged'],
    ['before', '2026-11-17T09:01:00Z', undefined],
    ['at an unknown time from', '', undefined]
  ])('reads a late notice of a zero recurring payment with a positive charge %s it', async (_name, created_at, paymentConfirmed) => {
    const payment = { ...incomingPayment, total_amount: 0, charge_type: 'renewal', checkout_session_id: null, created_at: '2026-12-01T09:01:00Z' };
    const positive = { ...startingPayment, payment_id: 'test-first-positive-payment', created_at };
    expect((await paymentWebhook(adapter(startingPayment, [positive]), payment))?.paymentConfirmed).toBe(paymentConfirmed);
    const next = { ...payment, ...positive, charge_type: 'renewal', checkout_session_id: null };
    expect((await paymentWebhook(adapter(startingPayment, [positive]), next))?.paymentConfirmed).toBe(true);
  });

  it.each([undefined, null, '7', -1, Number.POSITIVE_INFINITY])('requires a valid trial length to identify the first period (%s)', async (trial_period_days) => {
    const provider = adapter(startingPayment, [], (path) => path === subscriptionPath
      ? Response.json({ ...subscription, trial_period_days })
      : undefined);
    const linked = { providerSubscriptionId: subscription.subscription_id } as Parameters<NonNullable<typeof provider.fetchLinkedSubscription>>[0]['subscription'];
    expect((await provider.fetchLinkedSubscription!({ subscription: linked }))?.paymentConfirmed).toBeUndefined();
  });
});
