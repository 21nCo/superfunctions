import { describe, expect, it } from 'vitest';
import { createBillFn } from '../index.js';
import type { BillFnCatalog, BillFnVerifiedBillingState } from '../types.js';
import { setupRefundTest, SUBJECT } from './refund-fixture.js';

const sharedId = 'shared_catalog_id';
const pricePlanProduct = 'product_for_price_plan';
const productPlanPrice = 'price_for_product_plan';
const verifiedSelections = [
  { planKey: 'price-plan', ids: { verifiedPriceId: sharedId, providerProductId: productPlanPrice }, priceId: sharedId },
  { planKey: 'product-plan', ids: { verifiedProviderProductId: sharedId, providerProductId: pricePlanProduct }, priceId: productPlanPrice }
];
const catalog: BillFnCatalog = {
  plans: [
    { planKey: 'price-plan', priceId: sharedId, productId: pricePlanProduct },
    { planKey: 'product-plan', priceId: productPlanPrice, productId: sharedId }
  ].map(({ planKey, priceId, productId }) => ({
    productKey: 'test-product',
    planKey,
    displayName: planKey,
    features: {},
    limits: {},
    prices: [{
      priceId,
      provider: 'dodo',
      providerProductId: productId,
      currency: 'USD',
      amount: 100,
      kind: 'subscription',
      interval: 'month'
    }]
  }))
};

async function deliverState(ids: Partial<BillFnVerifiedBillingState>, priceId?: string) {
  const env = await setupRefundTest([], { catalog });
  await env.billfn.quotaProvider.recordUsage({ ...SUBJECT, bytes: 0 });
  await env.deliver([{
    type: 'subscription.active',
    providerEventId: 'test-catalog-event',
    signatureVerified: true,
    priceId,
    billingState: {
      subscriptionStatus: 'active',
      checkoutStatus: 'succeeded',
      providerSubscriptionId: 'test-catalog-subscription',
      raw: { metadata: { billfn_billing_account_id: `ba_user_${SUBJECT.principalId}` } },
      ...ids
    },
    raw: {}
  }]);
  const entitlements = await env.billfn.getEntitlements(SUBJECT);
  expect(entitlements.ok).toBe(true);
  return entitlements.ok ? entitlements.data.subscription : undefined;
}

describe('verified billing IDs in a catalog with a collision', () => {
  it.each([
    { verifiedPriceId: sharedId },
    { verifiedPriceId: sharedId, providerProductId: productPlanPrice },
    { verifiedPriceId: sharedId, verifiedProviderProductId: sharedId }
  ])('selects the catalog price from %j', async (ids) => {
    expect(await deliverState(ids)).toMatchObject({ planKey: 'price-plan', priceId: sharedId });
  });

  it.each([
    { verifiedProviderProductId: sharedId, providerProductId: sharedId },
    { verifiedProviderProductId: sharedId, providerProductId: pricePlanProduct }
  ])('selects the provider product from %j', async (ids) => {
    expect(await deliverState(ids, sharedId)).toMatchObject({ planKey: 'product-plan', priceId: productPlanPrice });
  });

  it.each([
    { verifiedPriceId: pricePlanProduct, providerProductId: sharedId },
    { verifiedProviderProductId: productPlanPrice, providerProductId: sharedId }
  ])('does not treat %j as the other kind of ID', async (ids) => {
    expect(await deliverState(ids)).toBeFalsy();
  });

  it('keeps price-first resolution for a legacy adapter', async () => {
    expect(await deliverState({ providerProductId: sharedId })).toMatchObject({ planKey: 'price-plan', priceId: sharedId });
  });

  it.each(verifiedSelections)('links checkout metadata using the verified ID for $planKey', async ({ planKey, ids, priceId }) => {
    const env = await setupRefundTest([], { catalog });
    const checkout = await env.billfn.createCheckout({ subject: SUBJECT, provider: 'dodo', planKey, interval: 'month' });
    if (!checkout.ok) throw new Error('expected a checkout');

    await env.deliver([{
      type: 'subscription.active',
      providerEventId: 'test-checkout-event',
      signatureVerified: true,
      checkoutReferenceId: checkout.data.checkoutSession.checkoutSessionId,
      checkoutReferenceSource: 'metadata',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerSubscriptionId: 'test-checkout-subscription',
        ...ids
      },
      raw: {}
    }]);

    const entitlements = await env.billfn.getEntitlements(SUBJECT);
    expect(entitlements.ok && entitlements.data.subscription).toMatchObject({ planKey, priceId });
  });

  it.each(verifiedSelections)('imports the price named by the verified ID for $planKey', async ({ planKey, ids, priceId }) => {
    const env = await setupRefundTest([], { catalog });
    const dodo = env.billfnConfig.providers?.dodo;
    if (!dodo) throw new Error('expected a Dodo adapter');
    const providerSubscriptionId = 'test-imported-subscription';
    const billfn = createBillFn({
      ...env.billfnConfig,
      providers: {
        dodo: {
          ...dodo,
          capabilities: { ...dodo.capabilities, importSubscription: true },
          async importSubscription() {
            return { subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerSubscriptionId, ...ids };
          }
        }
      }
    });

    const imported = await billfn.services.subscriptions.import({
      provider: 'dodo',
      providerSubscriptionId,
      planKey,
      subject: SUBJECT,
      billingAccountId: `ba_user_${SUBJECT.principalId}`,
      operator: { id: 'test-operator', type: 'user' }
    });

    expect(imported.ok && imported.data.subscription).toMatchObject({ planKey, priceId });
  });
});
