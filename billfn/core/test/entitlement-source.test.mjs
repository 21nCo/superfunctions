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

test('an ended non-renewing period does not win once a later-started subscription is refunded, while grace keeps access', () => {
  const ended = source('ended', { planKey: 'first', autoRenew: false, currentPeriodStart: '2026-10-01T00:00:00.000Z', currentPeriodEnd: '2026-11-01T00:00:00.000Z' });
  const refunded = source('refunded', { status: 'canceled', autoRenew: false, currentPeriodStart: '2026-11-05T00:00:00.000Z', currentPeriodEnd: '2026-12-05T00:00:00.000Z' });
  for (const input of [[ended, refunded], [refunded, ended]]) {
    assert.equal(selectEntitlementSource(catalog, input)?.status, 'inactive');
    // The same period in a billing grace period still counts, whatever started after it.
    assert.equal(selectEntitlementSource(catalog, [{ ...ended, status: 'grace' }, ...input.filter((entry) => entry !== ended)])?.subscription.id, 'ended');
  }
  // A subscription that began earlier but was canceled after the period ended also shows it ended.
  const overlapping = source('overlap', { status: 'canceled', autoRenew: false, currentPeriodStart: '2026-10-15T00:00:00.000Z', currentPeriodEnd: '2026-12-15T00:00:00.000Z', canceledAt: '2026-11-10T00:00:00.000Z' });
  assert.equal(selectEntitlementSource(catalog, [ended, overlapping])?.status, 'inactive');
  // An overlapping subscription that expired after the period ended proves the period over, even with its own expiry notice missing.
  const expired = source('expired-overlap', { status: 'expired', autoRenew: false, currentPeriodStart: '2026-10-15T00:00:00.000Z', currentPeriodEnd: '2026-12-15T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z' });
  assert.equal(selectEntitlementSource(catalog, [ended, expired])?.status, 'inactive');
  // One whose expiry was recorded before the period ended, even with a future period end, says nothing about it.
  assert.equal(selectEntitlementSource(catalog, [ended, { ...expired, updatedAt: '2026-10-25T00:00:00.000Z' }])?.subscription.id, 'ended');
  // A non-renewing period with no later subscription is left to its provider's expiry notice.
  assert.equal(selectEntitlementSource(catalog, [ended])?.status, 'active');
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
