import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PRICE_KIND_METADATA_KEY, selectEntitlementSource } from '../src/entitlement-source.ts';

const monthlyPrice = { priceId: 'monthly-price', provider: 'dodo', kind: 'subscription' };
const lifetimePrice = { priceId: 'lifetime-price', provider: 'dodo', kind: 'one_time' };
const catalog = {
  plans: [
    { planKey: 'first', prices: [monthlyPrice] },
    { planKey: 'second', prices: [lifetimePrice, monthlyPrice] }
  ]
};

function source(id, fields = {}) {
  return { id, provider: 'dodo', planKey: 'second', priceId: monthlyPrice.priceId, status: 'active', ...fields };
}

const firstPlan = source('first-plan', { planKey: 'first' });
const lifetime = source('lifetime-purchase', { priceId: lifetimePrice.priceId });

test('a lapsed non-renewing recurring period no longer counts as entitled once now is known', () => {
  const lapsed = source('lapsed', { planKey: 'first', autoRenew: false, currentPeriodEnd: '2026-01-01T00:00:00.000Z' });
  const current = source('current', { autoRenew: true, currentPeriodEnd: '2027-01-01T00:00:00.000Z' });
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  assert.equal(selectEntitlementSource(catalog, [lapsed, current], now)?.subscription.id, 'current');
  assert.equal(selectEntitlementSource(catalog, [lapsed, current])?.subscription.id, 'lapsed');
});

for (const [description, sources, expected] of [
  ['entitled monthly beats expired lifetime', [firstPlan, { ...lifetime, status: 'expired' }], firstPlan.id],
  ['legacy lifetime beats a monthly plan ranked higher', [firstPlan, lifetime], lifetime.id],
  ['legacy monthly uses the exact price in a mixed plan', [firstPlan, source('mixed-plan-monthly')], firstPlan.id],
  ['invalid stored kind falls back to the exact monthly price', [firstPlan, source('invalid-kind', {
    metadata: { [PRICE_KIND_METADATA_KEY]: 'unexpected-kind' }
  })], firstPlan.id],
  ['legacy price from another provider is unavailable', [firstPlan, source('other-provider', { provider: 'apple' })], 'other-provider'],
  ['unavailable legacy price ranks as lifetime', [firstPlan, source('legacy-purchase', { priceId: 'removed-price' })], 'legacy-purchase'],
  ['stored lifetime kind overrides a recurring catalog price', [firstPlan, source('verified-lifetime', {
    metadata: { [PRICE_KIND_METADATA_KEY]: 'one_time' }
  })], 'verified-lifetime'],
  ['stored recurring kind overrides a lifetime catalog price', [firstPlan, {
    ...lifetime, metadata: { [PRICE_KIND_METADATA_KEY]: 'subscription' }
  }], firstPlan.id],
  ['later period end wins, and equal dates use the smaller ID', [
    source('sub-a', { currentPeriodEnd: '2026-11-01T00:00:00.000Z' }),
    source('sub-b', { currentPeriodEnd: '2026-12-01T00:00:00.000Z' }),
    source('sub-c', { currentPeriodEnd: '2026-11-30T19:00:00-05:00' })
  ], 'sub-b'],
  ['missing and malformed dates tie by ID', [source('sub-b'), source('sub-a', { currentPeriodEnd: 'invalid' })], 'sub-a']
]) {
  test(description, () => {
    for (const input of [sources, [...sources].reverse()]) {
      assert.equal(selectEntitlementSource(catalog, input)?.subscription.id, expected);
    }
  });
}
