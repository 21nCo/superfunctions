import { describe, expect, it } from 'vitest';
import { createBillFn } from '../index.js';
import type { BillFnCatalog, BillFnSubscriptionChangeRequest, BillFnVerifiedBillingState } from '../types.js';
import { ADMITTED_AT, setupRefundTest, SUBJECT } from './refund-fixture.js';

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

async function deliverState(ids: Partial<BillFnVerifiedBillingState>, priceId?: string, eventCatalog = catalog) {
  const env = await setupRefundTest([], { catalog: eventCatalog });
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
    { productId: 'test-duplicate-price-product', expectedPlan: 'duplicate-price-plan' },
    { productId: sharedId, expectedPlan: undefined }
  ])('uses $productId to disambiguate only entries with the verified price ID', async ({ productId, expectedPlan }) => {
    const pricePlan = catalog.plans[0]!;
    const duplicatePricePlan = {
      ...pricePlan,
      planKey: 'duplicate-price-plan',
      prices: [{ ...pricePlan.prices[0]!, providerProductId: 'test-duplicate-price-product' }]
    };
    const eventCatalog = { plans: [...catalog.plans, duplicatePricePlan] };
    const subscription = await deliverState({ verifiedPriceId: sharedId, verifiedProviderProductId: productId }, undefined, eventCatalog);
    expect(subscription?.planKey).toBe(expectedPlan);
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

  it('uses an event price hint equal to the verified product when that price sells the product', async () => {
    const productPlan = catalog.plans[1]!;
    const equalIdPlan = {
      ...productPlan,
      planKey: 'equal-id-plan',
      prices: [{ ...productPlan.prices[0]!, priceId: sharedId }]
    };
    const eventCatalog = { plans: [...catalog.plans, equalIdPlan] };
    expect(await deliverState({ verifiedProviderProductId: sharedId }, sharedId, eventCatalog)).toMatchObject({
      planKey: 'equal-id-plan',
      priceId: sharedId
    });
    expect(await deliverState({ verifiedProviderProductId: sharedId }, undefined, eventCatalog)).toBeFalsy();
  });

  it('keeps price-first resolution for a legacy adapter', async () => {
    expect(await deliverState({ providerProductId: sharedId })).toMatchObject({ planKey: 'price-plan', priceId: sharedId });
  });

  it('keeps the current plan when the renewal price field only repeats the verified product', async () => {
    const [pricePlan, productPlan] = catalog.plans;
    const collisionPlan = {
      ...pricePlan!,
      prices: [{ ...pricePlan!.prices[0]!, providerProductId: sharedId }]
    };
    const env = await setupRefundTest([], { catalog: { plans: [collisionPlan, productPlan!] } });
    const checkout = await env.billfn.createCheckout({ subject: SUBJECT, provider: 'dodo', planKey: 'product-plan', interval: 'month' });
    if (!checkout.ok) throw new Error('expected a checkout');
    const verified = await env.billfn.verifyCheckout({
      subject: SUBJECT,
      checkoutSessionId: checkout.data.checkoutSession.checkoutSessionId
    });
    if (!verified.ok) throw new Error('expected a verified checkout');

    await env.deliver([{
      type: 'subscription.renewed',
      providerEventId: 'test-product-fallback-renewal',
      signatureVerified: true,
      priceId: sharedId,
      priceIdIsProviderProductId: true,
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerSubscriptionId: verified.data.subscription.providerSubscriptionId,
        verifiedProviderProductId: sharedId
      },
      raw: {}
    }]);

    const entitlements = await env.billfn.getEntitlements(SUBJECT);
    expect(entitlements.ok && entitlements.data.subscription).toMatchObject({ planKey: 'product-plan', priceId: productPlanPrice });
  });

  it.each([
    { productId: sharedId, expectedPriceId: productPlanPrice },
    { productId: 'test-uncatalogued-product', expectedPriceId: sharedId }
  ])('uses a scheduled target on renewal only if it sells $productId', async ({ productId, expectedPriceId }) => {
    const productPlan = catalog.plans[1]!;
    const alternatePlan = {
      ...productPlan,
      planKey: 'alternate-product-plan',
      prices: [{ ...productPlan.prices[0]!, priceId: 'test-alternate-price' }]
    };
    const env = await setupRefundTest([], { catalog: { plans: [...catalog.plans, alternatePlan] } });
    const checkout = await env.billfn.createCheckout({ subject: SUBJECT, provider: 'dodo', planKey: 'price-plan', interval: 'month' });
    if (!checkout.ok) throw new Error('expected a checkout');
    const verified = await env.billfn.verifyCheckout({
      subject: SUBJECT,
      checkoutSessionId: checkout.data.checkoutSession.checkoutSessionId
    });
    if (!verified.ok) throw new Error('expected a verified checkout');
    const { subscription } = verified.data;
    const change: BillFnSubscriptionChangeRequest = {
      id: 'test-scheduled-change',
      billingAccountId: subscription.billingAccountId,
      subscriptionId: subscription.id,
      provider: 'dodo',
      currentPriceId: sharedId,
      targetPriceId: productPlanPrice,
      effectiveAt: 'next_renewal',
      prorationBehavior: 'none',
      status: 'applied',
      operationStatus: 'applied',
      createdAt: ADMITTED_AT,
      updatedAt: ADMITTED_AT
    };
    await env.db.create({ model: 'subscriptionChangeRequests', namespace: 'billfn', data: change });

    await env.deliver([{
      type: 'subscription.renewed',
      providerEventId: 'test-renewal-event',
      signatureVerified: true,
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerSubscriptionId: subscription.providerSubscriptionId,
        verifiedProviderProductId: productId,
        providerProductId: sharedId
      },
      raw: {}
    }]);

    const entitlements = await env.billfn.getEntitlements(SUBJECT);
    expect(entitlements.ok && entitlements.data.subscription).toMatchObject({ priceId: expectedPriceId });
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

  describe('plans with a repeated verified price ID', () => {
    const productPlan = catalog.plans[1]!;
    const repeatedPriceCatalog = {
      plans: [catalog.plans[0]!, { ...productPlan, prices: [{ ...productPlan.prices[0]!, priceId: sharedId }] }]
    };
    const state: BillFnVerifiedBillingState = {
      subscriptionStatus: 'active',
      checkoutStatus: 'succeeded',
      providerSubscriptionId: 'test-repeated-price-subscription',
      verifiedPriceId: sharedId,
      verifiedProviderProductId: sharedId
    };

    it('leaves a checkout for a different verified product unlinked', async () => {
      const env = await setupRefundTest([], { catalog: repeatedPriceCatalog });
      const result = await env.billfn.createCheckout({ subject: SUBJECT, provider: 'dodo', planKey: 'price-plan' });
      if (!result.ok) throw new Error('expected a checkout');

      await env.deliver([{
        type: 'subscription.active',
        providerEventId: 'test-repeated-price-checkout',
        signatureVerified: true,
        checkoutReferenceId: result.data.checkoutSession.checkoutSessionId,
        checkoutReferenceSource: 'metadata',
        billingState: state,
        raw: {}
      }]);

      const entitlements = await env.billfn.getEntitlements(SUBJECT);
      expect(entitlements.ok).toBe(true);
      if (entitlements.ok) expect(entitlements.data.subscription).toBeFalsy();
    });

    it('rejects an import into a plan for a different verified product', async () => {
      const env = await setupRefundTest([], { catalog: repeatedPriceCatalog });
      const provider = env.billfnConfig.providers?.dodo;
      if (!provider) throw new Error('expected a Dodo adapter');
      const importProvider = {
        ...provider,
        capabilities: { ...provider.capabilities, importSubscription: true },
        importSubscription: async () => state
      };
      const billfn = createBillFn({ ...env.billfnConfig, providers: { dodo: importProvider } });
      await expect(billfn.services.subscriptions.import({
        provider: 'dodo',
        providerSubscriptionId: state.providerSubscriptionId!,
        planKey: 'price-plan',
        subject: SUBJECT,
        billingAccountId: `ba_user_${SUBJECT.principalId}`,
        operator: { id: 'test-operator', type: 'user' }
      })).rejects.toMatchObject({ code: 'BILLFN_VALIDATION_ERROR' });
    });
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
