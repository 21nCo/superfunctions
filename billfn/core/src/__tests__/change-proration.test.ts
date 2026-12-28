import { describe, expect, it, vi } from 'vitest';
import { createBillFn } from '../index.js';
import type { BillFnChangeSubscriptionInput, BillFnConfig, BillFnPriceDefinition } from '../types.js';
import { setupRefundTest, SUBJECT } from './refund-fixture.js';

const prorationBehaviors = ['provider_default', 'prorate', 'none'] as const;
const targetPrice: BillFnPriceDefinition = {
  priceId: 'price_pro_dodo_year',
  provider: 'dodo',
  providerProductId: 'pdt_pro_year',
  currency: 'USD',
  amount: 10000,
  kind: 'subscription',
  interval: 'year'
};

async function setup(subscriptions?: BillFnConfig['subscriptions']) {
  const { billfnConfig, rows } = await setupRefundTest();
  const dodo = billfnConfig.providers!.dodo!;
  const changeSubscription = vi.fn(async (_input: BillFnChangeSubscriptionInput) => ({
    operationStatus: 'requires_action' as const
  }));
  const billfn = createBillFn({
    ...billfnConfig,
    auth: { resolveSubject: () => SUBJECT },
    subscriptions,
    catalog: {
      plans: billfnConfig.catalog.plans.map((plan) => ({ ...plan, prices: [...plan.prices, targetPrice] }))
    },
    providers: { dodo: { ...dodo, capabilities: { ...dodo.capabilities, changeSubscription: true }, changeSubscription } }
  });
  const requestChange = (fields: Record<string, unknown> = {}) => billfn.router.handle(
    new Request('https://billfn.example.test/billfn/subscriptions/change', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetPriceId: targetPrice.priceId, ...fields })
    })
  );
  const storedChanges = () => rows('subscriptionChangeRequests');
  return { billfn, requestChange, changeSubscription, storedChanges };
}

describe('customer plan change proration', () => {
  it.each([...prorationBehaviors, null, 'unsupported'])('refuses %j by default before changing anything', async (value) => {
    const { requestChange, changeSubscription, storedChanges } = await setup();
    const response = await requestChange({ prorationBehavior: value });

    expect(response.status).toBe(403);
    expect(changeSubscription).not.toHaveBeenCalled();
    expect(await storedChanges()).toEqual([]);
  });

  it('uses provider_default when the request omits the field', async () => {
    const { requestChange, changeSubscription } = await setup();
    const response = await requestChange();

    expect(response.status).toBe(200);
    expect(changeSubscription).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prorationBehavior: 'provider_default' }));
  });

  it.each(prorationBehaviors)('passes %s to the provider when the host opts in', async (prorationBehavior) => {
    const { requestChange, changeSubscription } = await setup({ allowCustomerProration: true });
    const response = await requestChange({ prorationBehavior });

    expect(response.status).toBe(200);
    expect(changeSubscription).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prorationBehavior }));
  });

  it.each([['unsupported'], [null], [false], [1], [['none']], [{}]])('rejects invalid opt-in value %j before changing anything', async (value) => {
    const { requestChange, changeSubscription, storedChanges } = await setup({ allowCustomerProration: true });
    const response = await requestChange({ prorationBehavior: value });

    expect(response.status).toBe(400);
    expect(changeSubscription).not.toHaveBeenCalled();
    expect(await storedChanges()).toEqual([]);
  });

  it.each(prorationBehaviors)('allows direct service calls to choose %s with the default config', async (prorationBehavior) => {
    const { billfn, changeSubscription } = await setup();
    const result = await billfn.changeSubscription({ subject: SUBJECT, targetPriceId: targetPrice.priceId, prorationBehavior });

    expect(result.ok).toBe(true);
    expect(changeSubscription).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prorationBehavior }));
  });
});
