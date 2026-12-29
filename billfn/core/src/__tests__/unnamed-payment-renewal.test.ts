import { expect, it, vi } from 'vitest';
import { PRICE_KIND_METADATA_KEY } from '../entitlement-source.js';
import type { BillFnCheckoutSession, BillFnLifecycleEvent, BillFnSubscription, BillFnVerifiedBillingState } from '../types.js';
import { setupRefundTest, SUBJECT } from './refund-fixture.js';

const firstPeriodEnd = '2026-11-03T00:00:00.000Z';
const secondPeriodStart = '2026-12-01T00:00:00.000Z';
const cancellationAt = '2026-12-05T00:00:00.000Z';
const paymentAt = '2026-12-10T00:00:00.000Z';

const pro = {
  productKey: 'nucleus', planKey: 'pro', displayName: 'Pro', features: { sync: true }, limits: {},
  prices: [{
    priceId: 'price_pro_dodo_month', providerProductId: 'pdt_pro_month', provider: 'dodo',
    currency: 'USD', amount: 1200, kind: 'subscription', interval: 'month'
  }]
} as const;
const [proPrice] = pro.prices;
const basic = {
  ...pro, planKey: 'basic', displayName: 'Basic', features: {},
  prices: [{ ...proPrice, priceId: 'price_basic_month', providerProductId: 'pdt_basic_month', amount: 600 }]
};
const lifetime = {
  ...pro, planKey: 'lifetime', displayName: 'Lifetime',
  prices: [{
    ...proPrice, priceId: 'price_lifetime', providerProductId: 'pdt_lifetime', kind: 'one_time', interval: 'lifetime'
  } as const]
};

async function setup() {
  let now = '2026-11-01T00:00:00.000Z';
  const sent: BillFnLifecycleEvent[] = [];
  const track = vi.fn();
  const env = await setupRefundTest([SUBJECT], {
    now: () => new Date(now),
    catalog: { plans: [{ ...pro, prices: [proPrice] }, basic, lifetime] },
    metrics: { track },
    onEvent: (event) => { sent.push(event); }
  });
  const subscriptions = () => env.rows<BillFnSubscription>('subscriptions');
  const [original] = await subscriptions();
  if (!original) throw new Error('Expected the verified subscription');
  const send = async (
    type: string, occurredAt: string, state: BillFnVerifiedBillingState, checkoutReferenceId?: string
  ) => {
    now = occurredAt;
    await env.deliver([{
      providerEventId: `event-${type}-${occurredAt}`, type, occurredAt, signatureVerified: true, checkoutReferenceId,
      providerSubscriptionId: state.providerSubscriptionId, providerChargeId: state.providerChargeId,
      raw: { type, data: state.raw }, billingState: state
    }]);
  };
  const payment = (raw: Record<string, unknown>, state: Partial<BillFnVerifiedBillingState> = {}, type = 'payment.succeeded') =>
    send(type, paymentAt, {
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: false,
      providerChargeId: original.providerChargeId, raw, ...state
    });
  const cancel = (providerSubscriptionId: string | undefined) =>
    send('subscription.cancelled', cancellationAt, {
      subscriptionStatus: 'canceled', checkoutStatus: 'succeeded', autoRenew: false, providerSubscriptionId
    });
  const readOriginal = async () => (await subscriptions()).find((row) => row.id === original.id);
  const cancellations = () => sent.filter((event) => event.type === 'subscription.canceled');
  const skippedReasons = () => track.mock.calls.flatMap(([name, fields]) =>
    name === 'billfn.reconciliation.event.skipped' ? [fields.reason] : []);
  const entitlements = async () => {
    const response = await env.billfn.getEntitlements(SUBJECT);
    if (!response.ok) throw new Error('Expected entitlements');
    return response.data.entitlements;
  };
  return { ...env, original, readOriginal, subscriptions, send, payment, cancel, cancellations, entitlements, skippedReasons };
}

it.each<[string, Record<string, unknown>, string?]>([
  ['no subscription field', {}],
  ['an empty subscription', { subscription_id: '', subscription_ids: [] }],
  ['several subscriptions', { subscription_ids: ['provider-sub-one', 'provider-sub-two'] }],
  ['a Payment payload and an unfamiliar event type', { payload_type: 'Payment' }, 'checkout.completed'],
  ['a legacy payload and no event type', {}, 'unknown']
])('keeps renewal and sends no cancellation for a payment with %s', async (_label, raw, type) => {
  const env = await setup();
  await env.payment(raw, {}, type);

  await env.billfn.services.events.dispatch();
  expect.soft(await env.readOriginal()).toMatchObject({ status: 'active', autoRenew: true });
  expect(env.cancellations()).toEqual([]);
});

it('keeps subscription status and renewal after a failed payment with no subscription id', async () => {
  const env = await setup();
  const [checkout] = await env.rows<BillFnCheckoutSession>('checkoutSessions');
  if (!checkout?.providerCheckoutId) throw new Error('Expected the verified checkout');
  await env.send('payment.failed', paymentAt, {
    subscriptionStatus: 'failed', checkoutStatus: 'failed', autoRenew: false,
    providerChargeId: env.original.providerChargeId, raw: { checkout_session_id: checkout.providerCheckoutId }
  }, checkout.providerCheckoutId);

  expect(await env.readOriginal()).toEqual(env.original);
  expect(await env.entitlements()).toMatchObject({ status: 'active' });
  expect(await env.rows<BillFnCheckoutSession>('checkoutSessions')).toEqual([checkout]);
});

it('records a declined payment and a declined retry on the same Dodo checkout', async () => {
  const env = await setup();
  const result = await env.billfn.createCheckout({ subject: SUBJECT, provider: 'dodo', planKey: 'basic', interval: 'month' });
  if (!result.ok) throw new Error('Expected a new checkout');
  const { checkoutSessionId, providerCheckoutId, status } = result.data.checkoutSession;
  if (!providerCheckoutId) throw new Error('Expected a Dodo checkout ID');
  expect(status).toBe('requires_action');

  const attempts = [
    { occurredAt: paymentAt, providerChargeId: 'test-declined-payment' },
    { occurredAt: '2026-12-10T00:01:00.000Z', providerChargeId: 'test-declined-retry' }
  ];
  for (const { occurredAt, providerChargeId } of attempts) {
    await env.send('payment.failed', occurredAt, {
      subscriptionStatus: 'failed', checkoutStatus: 'failed', autoRenew: false,
      providerChargeId, raw: { checkout_session_id: providerCheckoutId }
    }, providerCheckoutId);

    expect(await env.rows<BillFnCheckoutSession>('checkoutSessions')).toContainEqual(expect.objectContaining({
      checkoutSessionId, status: 'failed', providerChargeId
    }));
  }
  expect(await env.subscriptions()).toEqual([env.original]);
  expect(await env.entitlements()).toMatchObject({ planKey: 'pro', status: 'active' });
});

it.each([
  ['newer', paymentAt, 'provider_subscription_reference_missing'],
  ['older', '2026-10-31T00:00:00.000Z', 'out_of_order']
] as const)('links a missing charge from the %s checkout payment without changing subscription state', async (_label, occurredAt, reason) => {
  const env = await setup();
  const [checkout] = await env.rows<BillFnCheckoutSession>('checkoutSessions');
  if (!checkout) throw new Error('Expected the verified checkout');
  await env.db.updateMany({
    model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: env.original.id }],
    data: { providerChargeId: null }
  });
  const before = await env.readOriginal();
  expect(before?.providerChargeId).toBeNull();

  const chargeId = 'test-checkout-payment';
  await env.send('payment.succeeded', occurredAt, {
    subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: false,
    providerChargeId: chargeId, providerProductId: proPrice.providerProductId
  }, checkout.checkoutSessionId);

  await env.billfn.services.events.dispatch();
  expect.soft(await env.readOriginal()).toEqual({ ...before, providerChargeId: chargeId, updatedAt: expect.any(String) });
  expect.soft(env.skippedReasons()).toEqual([reason]);
  expect(env.cancellations()).toEqual([]);
});

it('reports a missing subscription reference when a payment cannot bootstrap a subscription', async () => {
  const env = await setup();
  await env.payment({ metadata: { billfn_billing_account_id: env.original.billingAccountId } }, {
    providerChargeId: 'test-unlinked-payment', providerProductId: proPrice.providerProductId
  });

  expect(await env.subscriptions()).toEqual([env.original]);
  expect(env.skippedReasons()).toEqual(['provider_subscription_reference_missing']);
});

it.each([
  ['a canceled later subscription', 'pro', true],
  ['an active lower plan', 'basic', false]
] as const)('keeps Pro access past its stored period with %s', async (_label, competitorPlan, cancelCompetitor) => {
  const env = await setup();
  // A legacy row without a saved price kind still resolves its own catalog price.
  const metadata = { ...env.original.metadata };
  delete metadata[PRICE_KIND_METADATA_KEY];
  await env.db.updateMany({
    model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: env.original.id }],
    data: { metadata, currentPeriodEnd: firstPeriodEnd }
  });
  const competitor = competitorPlan === 'pro' ? proPrice : basic.prices[0]!;
  await env.send('subscription.active', secondPeriodStart, {
    subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true,
    providerSubscriptionId: 'provider-sub-later', providerChargeId: 'provider-charge-later',
    providerProductId: competitor.providerProductId, currentPeriodStart: secondPeriodStart,
    raw: { metadata: { billfn_billing_account_id: env.original.billingAccountId } }
  });
  expect(await env.subscriptions()).toContainEqual(expect.objectContaining({
    providerSubscriptionId: 'provider-sub-later', planKey: competitorPlan, status: 'active', autoRenew: true
  }));
  if (cancelCompetitor) await env.cancel('provider-sub-later');
  expect(await env.entitlements()).toMatchObject({ planKey: 'pro', status: 'active', features: { sync: true } });

  await env.payment({});

  expect(await env.entitlements()).toMatchObject({ planKey: 'pro', status: 'active', features: { sync: true } });
});

it('delivers a real subscription cancellation once and a later charge-only payment leaves it canceled', async () => {
  const env = await setup();
  await env.cancel(env.original.providerSubscriptionId);
  await env.cancel(env.original.providerSubscriptionId);
  await env.billfn.services.events.dispatch();

  expect(await env.readOriginal()).toMatchObject({ status: 'canceled', autoRenew: false });
  expect(env.cancellations()).toHaveLength(1);
  await env.payment({});
  expect(await env.readOriginal()).toMatchObject({ status: 'canceled', autoRenew: false });
  expect(await env.entitlements()).toMatchObject({ status: 'inactive' });
});

it('applies a one-time payment that names no subscription', async () => {
  const env = await setup();
  await env.payment({}, {
    providerChargeId: 'provider-charge-lifetime', providerProductId: 'pdt_lifetime', paymentConfirmed: true,
    raw: { metadata: { billfn_billing_account_id: env.original.billingAccountId } }
  });

  expect(await env.subscriptions()).toContainEqual(expect.objectContaining({
    planKey: 'lifetime', status: 'active', autoRenew: false, providerChargeId: 'provider-charge-lifetime'
  }));
  expect(await env.entitlements()).toMatchObject({ planKey: 'lifetime', status: 'active' });
});
