import { createHmac } from 'node:crypto';
import type { BillFnVerifyCheckoutInput } from '@billfn/core';
import { describe, expect, it } from 'vitest';
import { createDodoProvider } from '../index.js';
import recorded from './fixtures/dodo-api-v1.124.0.json';

const subscription = recorded.getSubscription.response;
const startingPayment = recorded.getSubscriptionPayment.response;
const incomingPayment = {
  ...recorded.webhooks.paymentSucceededForSubscription.data,
  customer: subscription.customer
};
const secret = Buffer.from('test-dodo-payment-evidence');

function adapter(
  payment = startingPayment,
  history: Array<Pick<typeof startingPayment, 'payment_id' | 'status' | 'total_amount'>> = []
) {
  return createDodoProvider({
    apiKey: 'test-dodo-api-key',
    webhookSecret: 'whsec_' + secret.toString('base64'),
    fetch: async (input) => {
      const url = new URL(String(input));
      switch (url.pathname) {
        case `/subscriptions/${subscription.subscription_id}`:
          return Response.json(subscription);
        case `/payments/${payment.payment_id}`:
          return Response.json(payment);
        case '/payments':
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

async function paymentWebhook(
  provider: ReturnType<typeof adapter>,
  payment: Omit<typeof incomingPayment, 'checkout_session_id'> & { charge_type?: string; checkout_session_id: string | null }
) {
  const rawBody = JSON.stringify({ type: 'payment.succeeded', data: payment });
  const id = 'event-payment-evidence';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
  const headers = new Headers({
    'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}`
  });
  const [event] = await provider.parseWebhook!({ rawBody, headers });
  return event.billingState;
}

describe('subscription payment evidence', () => {
  it('checks the recorded starting payment when the checkout already names its subscription', async () => {
    const { metadata, payment_id: paymentId, checkout_session_id: checkoutId } = startingPayment;
    const price = {
      priceId: metadata.billfn_price_id, provider: 'dodo', providerProductId: metadata.billfn_product_id,
      currency: 'USD', amount: 1200, kind: 'subscription', interval: 'month'
    } as const;
    const at = startingPayment.created_at;
    const input: BillFnVerifyCheckoutInput = {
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
    expect(await adapter({ ...startingPayment, status: 'processing' }).verifyCheckout!(input))
      .toMatchObject({ providerChargeId: paymentId, paymentConfirmed: false });
    expect(await adapter().verifyCheckout!(input)).toMatchObject({ providerChargeId: paymentId, paymentConfirmed: true });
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

  it.each([false, true])('checks for a previous positive charge before dating a recurring payment (previous charge: %s)', async (previous) => {
    const payment = { ...incomingPayment, payment_id: 'test-recurring-payment', charge_type: 'renewal', checkout_session_id: null };
    const history = previous ? [payment, startingPayment] : [payment];
    const state = await paymentWebhook(adapter(startingPayment, history), payment);
    expect(state).toMatchObject({ providerChargeId: payment.payment_id, subscriptionStatus: 'active' });
    expect(state?.paymentConfirmed).toBe(previous ? undefined : true);
  });
});
