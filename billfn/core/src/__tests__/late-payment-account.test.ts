import { expect, it } from 'vitest';
import { at, payment, state, subject, subscriber } from './payment-order-fixture.js';

it('keeps the state of the subscription and dates nothing when a late payment names another billing account', async () => {
  const env = await subscriber();
  env.now = at('05.200');
  await env.deliver(state('basic'), at('05'));
  const { status, planKey, priceId, autoRenew } = await env.stored();

  const notice = payment('pay-other-account');
  env.now = at('06.200');
  await env.deliver({
    ...notice,
    raw: { ...notice.raw, metadata: { billfn_billing_account_id: 'test-other-account' } }
  }, at('04'), 'payment.succeeded');

  expect(await env.stored()).toMatchObject({ status, planKey, priceId, autoRenew });
  const [listed] = await env.billfn.services.subscriptions.list({ subject });
  expect(listed).not.toHaveProperty('purchasedAt');
});
