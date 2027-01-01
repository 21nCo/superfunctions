import { expect, it } from 'vitest';
import { at, payment, state, subscriber } from './payment-order-fixture.js';

it('leaves the subscription unchanged when a late payment names another billing account', async () => {
  const env = await subscriber();
  env.now = at('05.200');
  await env.deliver(state('basic'), at('05'));
  const before = await env.stored();

  const notice = payment('pay-other-account');
  env.now = at('06.200');
  await env.deliver({
    ...notice,
    raw: { ...notice.raw, metadata: { billfn_billing_account_id: 'test-other-account' } }
  }, at('04'), 'payment.succeeded');

  expect(await env.stored()).toEqual(before);
});
