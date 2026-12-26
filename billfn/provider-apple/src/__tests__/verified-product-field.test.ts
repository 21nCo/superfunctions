import { expect, it } from 'vitest';
import type { BillFnBillingAccount, BillFnPlanDefinition, BillFnPriceDefinition } from '@billfn/core';
import { createAppleProvider } from '../index.js';

const productId = 'test.apple.product';
const originalTransactionId = 'test-original-transaction';
const transactionId = 'test-transaction';
const timestamp = '2026-01-01T00:00:00.000Z';
const billingAccount: BillFnBillingAccount = {
  id: 'test-billing-account',
  ownerType: 'user',
  ownerId: 'test-owner',
  createdAt: timestamp,
  updatedAt: timestamp
};
const price: BillFnPriceDefinition = {
  priceId: 'test-catalog-price',
  provider: 'apple',
  providerProductId: productId,
  kind: 'one_time',
  interval: 'lifetime',
  amount: 100,
  currency: 'USD'
};
const plan: BillFnPlanDefinition = {
  productKey: 'test-product',
  planKey: 'test-plan',
  displayName: 'Test plan',
  features: {},
  limits: {},
  prices: [price]
};

it('reports the signed product on subscription reads, purchase reads and notifications', async () => {
  let appAccountToken: unknown;
  // The API and notification verifier are mocked. Only the transaction payload is decoded here.
  const signedTransaction = () => {
    const payload = { originalTransactionId, transactionId, productId, appAccountToken };
    return `test-header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.test-signature`;
  };
  const provider = createAppleProvider({
    tokenProvider: async () => 'test-storekit-token',
    fetch: async (url) => String(url).includes('/subscriptions/')
      ? Response.json({ data: [{ lastTransactions: [{ status: 1, signedTransactionInfo: signedTransaction() }] }] })
      : Response.json({ signedTransactions: [signedTransaction()] }),
    notificationVerifier: async () => ({
      notificationType: 'SUBSCRIBED',
      data: { environment: 'Production', signedTransactionInfo: signedTransaction() }
    })
  });
  const checkout = await provider.createCheckout?.({ checkoutSessionId: 'test-checkout', billingAccount, plan, price });
  appAccountToken = checkout?.clientAction?.metadata?.appAccountToken;
  expect(appAccountToken).toEqual(expect.any(String));

  const subscription = await provider.importSubscription?.({ providerReference: originalTransactionId, billingAccount, plan });
  const purchases = await provider.restorePurchases?.({ purchaseReference: originalTransactionId, billingAccount, plan, price });
  const events = await provider.parseWebhook?.({
    headers: new Headers(),
    rawBody: JSON.stringify({ signedPayload: 'test-notification' })
  });

  for (const state of [subscription, purchases?.[0], events?.[0]?.billingState]) {
    expect(state).toMatchObject({ providerChargeId: transactionId, verifiedProviderProductId: productId, providerProductId: productId });
  }
});

it.each([false, true])('distinguishes the product fallback from an equal catalog price (catalog: %s)', async (withCatalog) => {
  const bundleId = 'test.apple.primary';
  const otherBundleId = 'test.apple.other';
  const transaction = Buffer.from(JSON.stringify({ originalTransactionId, transactionId, bundleId, productId })).toString('base64url');
  const provider = createAppleProvider({
    bundleIds: [bundleId, otherBundleId],
    tokenProvider: async () => 'test-storekit-token',
    ...(withCatalog ? {
      catalog: {
        plans: [
          { ...plan, prices: [{ ...price, priceId: productId, metadata: { appleBundleId: bundleId } }] },
          { ...plan, planKey: 'test-other-plan', prices: [{ ...price, metadata: { appleBundleId: otherBundleId } }] }
        ]
      }
    } : {}),
    notificationVerifier: async () => ({
      notificationType: 'DID_RENEW',
      data: { environment: 'Production', signedTransactionInfo: `test-header.${transaction}.test-signature` }
    })
  });

  const events = await provider.parseWebhook?.({
    headers: new Headers(),
    rawBody: JSON.stringify({ signedPayload: 'test-renewal' })
  });

  expect(events?.[0]?.priceId).toBe(productId);
  expect(events?.[0]?.priceIdIsProviderProductId).toBe(withCatalog ? undefined : true);
});
