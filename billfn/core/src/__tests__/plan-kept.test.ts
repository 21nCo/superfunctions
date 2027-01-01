import { describe, expect, it } from 'vitest';
import type { BillFnCheckoutSession, BillFnVerifiedBillingState } from '../types.js';
import {
  at, catalogOf, fromCheckout, payment, providerCheckoutId, providerSubscriptionId, state, subject, subscriber, type Subscriber
} from './payment-order-fixture.js';

type Call = 'cancel' | 'resume' | 'refund';
const calls: Call[] = ['cancel', 'resume', 'refund'];
const checks = ['a repeated verification', 'a restore', 'a repeated import'] as const;

/** Processes a message of one second a little later than it happened, or at `now`. */
async function plan(env: Subscriber, name: string, second: string, now = second) {
  env.now = at(`${now}.200`);
  await env.deliver(state(name), at(second), 'subscription.plan_changed');
}

async function pay(env: Subscriber, id: string, second: string, now = second) {
  env.now = at(`${now}.200`);
  await env.pay(id, at(second));
}

/** A call that starts at :04 and returns at :06, with `during` in the middle of it. */
async function mutate(env: Subscriber, call: Call, answer: BillFnVerifiedBillingState, during?: () => Promise<unknown>) {
  env.now = at('04.000');
  env.operation = async () => {
    await during?.();
    env.now = at('06.000');
    return { ...answer, autoRenew: call !== 'cancel' };
  };
  expect((await env.mutate(call)).ok).toBe(true);
}

async function refund(env: Subscriber, providerChargeId?: string) {
  env.operation = async () => undefined;
  const { status } = await env.refundThroughRouter(providerChargeId);
  return { status, charge: env.approvals.at(-1)?.providerChargeId };
}

/** Counts the `entitlement.changed` the app was told. */
async function listening(verified = true) {
  const told: string[] = [];
  const env = await subscriber(false, verified, ({ type }) => { told.push(type); });
  return { env, told, changes: () => told.filter((type) => type === 'entitlement.changed').length };
}

describe('a check that was running while the payment arrived', () => {
  const open = async () => {
    const { env, changes } = await listening(false);
    const pending = { ...state('basic', 'pending'), checkoutStatus: 'pending' as const, providerChargeId: 'pay_first' };
    env.verify = async () => pending;
    env.now = at('01.000');
    expect((await env.verifyCheckout()).ok).toBe(true);
    return { env, changes, pending };
  };

  it.each(['pending', 'paused', 'canceled', 'expired'] as const)('keeps the access when the check returns %s', async (status) => {
    const { env, changes, pending } = await open();
    let told = 0;
    env.now = at('04.000');
    env.verify = async () => {
      await pay(env, 'pay_first', '05');
      expect(await env.customer()).toMatchObject({ status: 'active', access: 'active' });
      told = changes();
      env.now = at('06.000');
      return { ...pending, ...state('basic', status), checkoutStatus: status === 'pending' ? 'pending' : 'succeeded', providerChargeId: 'pay_first' };
    };

    expect((await env.verifyCheckout()).ok).toBe(true);

    expect(await env.customer()).toMatchObject({ status: 'active', access: 'active', plan: 'basic', providerChargeId: 'pay_first' });
    expect(changes()).toBe(told);
  });

  it('keeps the completed checkout completed', async () => {
    const { env, pending } = await open();
    env.now = at('04.000');
    env.verify = async () => { await pay(env, 'pay_first', '05'); env.now = at('06.000'); return pending; };

    await env.verifyCheckout();

    expect(await env.checkout()).toMatchObject({ status: 'succeeded', providerSubscriptionId, providerChargeId: 'pay_first' });
  });

  it('keeps the access when payment and check have the same time', async () => {
    const { env, pending } = await open();
    env.now = at('05.000');
    env.verify = async () => { await env.pay('pay_first', at('05')); env.now = at('06.000'); return pending; };

    await env.verifyCheckout();

    expect(await env.customer()).toMatchObject({ status: 'active', access: 'active' });
  });

  it.each(['pending', 'paused', 'canceled', 'expired'] as const)('keeps the access when a sync that began before the payment returns %s', async (status) => {
    const { env } = await open();
    env.now = at('04.000');
    env.live = state('basic', status);
    env.beforeRead = async () => { env.beforeRead = undefined; await pay(env, 'pay_first', '05'); env.now = at('06.000'); };

    await env.sync();

    expect(await env.customer()).toMatchObject({ status: 'active', access: 'active' });
  });

  it.each([
    ['a hold', 'paused', 'inactive'], ['an expiry', 'expired', 'inactive'], ['a cancellation', 'canceled', 'inactive'], ['a payment', 'active', 'active']
  ] as const)('counts %s from during a check that is delivered after it', async (_name, status, access) => {
    const { env, pending } = await open();
    env.now = at('04.000');
    env.verify = async () => { env.now = at('06.000'); return status === 'active' ? pending : { ...state('basic'), providerChargeId: 'pay_first' }; };
    await env.verifyCheckout();
    env.now = at('07.000');
    await (status === 'active' ? env.pay('pay_first', at('05')) : env.deliver(state('basic', status), at('05')));

    expect(await env.customer()).toMatchObject({ status, access });
  });
});

describe('a plan the provider already changed', () => {
  it('1 applies a plan message that is older than a processed payment', async () => {
    const { env, changes } = await listening();
    await pay(env, 'pay_change', '05');
    const told = changes();
    await plan(env, 'max', '03', '06');

    expect(await env.customer()).toEqual({ priceId: 'price_max', status: 'active', providerChargeId: 'pay_change', plan: 'max', access: 'active' });
    expect(changes()).toBe(told + 1);
  });

  it('2 keeps the plan when a payment loses its write to a plan message', async () => {
    const env = await subscriber();
    env.beforeWrite(() => plan(env, 'max', '05'));
    await pay(env, 'pay_change', '05');

    expect(await env.customer()).toMatchObject({ priceId: 'price_max', plan: 'max', providerChargeId: 'pay_change' });
  });

  describe.each(calls)('%s', (call) => {
    it.each([['the new', 'max'], ['the old', 'basic'], ['no', undefined]] as const)(
      '3 takes a late plan message after an answer that names %s product', async (_name, answer) => {
        const env = await subscriber();
        await mutate(env, call, state(answer));
        env.live = state('max');
        await plan(env, 'max', '03', '07');

        expect(await env.customer()).toMatchObject({ priceId: 'price_max', plan: 'max' });
        expect((await env.stored()).autoRenew).toBe(call !== 'cancel');
      });

    it.each([['the new', 'max'], ['the old', 'basic'], ['no', undefined]] as const)(
      '4 keeps the plan of a message that arrives during the call when the answer names %s product', async (_name, answer) => {
        const env = await subscriber();
        env.live = new Error('Subscription read unavailable');
        await mutate(env, call, state(answer), () => plan(env, 'max', '05'));

        expect(await env.customer()).toMatchObject({ priceId: 'price_max', plan: 'max' });
        expect((await env.stored()).autoRenew).toBe(call !== 'cancel');
      });

    it('keeps a paid plan when the answer still names the old one', async () => {
      const env = await subscriber();
      await plan(env, 'max', '02');
      await pay(env, 'pay_change', '03');
      await mutate(env, call, state('basic'));

      expect(await env.customer()).toMatchObject({ priceId: 'price_max', plan: 'max', providerChargeId: 'pay_change' });
    });

    it('keeps a payment that arrives during the call', async () => {
      const env = await subscriber();
      await mutate(env, call, { ...state('basic'), providerChargeId: 'pay_first' }, () => pay(env, 'pay_renewal', '05'));

      expect(await env.customer()).toMatchObject({ providerChargeId: 'pay_renewal', access: 'active' });
    });

    it('lets the provider read decide the plan of a message dated inside the call', async () => {
      const env = await subscriber();
      await mutate(env, call, state());
      env.live = { ...state('plus'), autoRenew: call !== 'cancel' };
      const written: string[] = [];
      env.beforeRead = async () => { written.push((await env.stored()).priceId); };
      await plan(env, 'max', '05', '07');

      expect(written).toEqual(['price_basic']);
      expect(await env.customer()).toMatchObject({ priceId: 'price_plus', plan: 'plus' });
    });
  });

  it('5 keeps the payment that arrives after a newer plan message, and refunds it by its id', async () => {
    const env = await subscriber();
    await plan(env, 'max', '05');
    await pay(env, 'pay_change', '04', '06');

    expect(await env.customer()).toMatchObject({ plan: 'max', providerChargeId: 'pay_change' });
    expect(await env.checkout()).toMatchObject({ providerChargeId: 'pay_change' });
    env.now = at('08.000');
    expect(await refund(env, 'pay_change')).toEqual({ status: 200, charge: 'pay_change' });
  });

  it('names the plan of a change made through BillFn at the end of its call', async () => {
    const env = await subscriber();
    env.now = at('04.000');
    env.change = async () => {
      await pay(env, 'pay_change', '07');
      env.now = at('06.000');
      return { operationStatus: 'applied', billingState: state('max') };
    };
    env.live = new Error('Subscription read unavailable');
    await env.ask('max');
    expect(await env.customer()).toMatchObject({ plan: 'max', providerChargeId: 'pay_change' });
    await plan(env, 'plus', '05', '08');
    expect(await env.customer()).toMatchObject({ plan: 'max' });
  });

  it('keeps the newest of three plan messages when the middle one names the plan the row has', async () => {
    const env = await subscriber();
    await pay(env, 'pay_change', '08');
    await plan(env, 'basic', '05', '09');
    await plan(env, 'max', '03', '10');

    expect(await env.customer()).toMatchObject({ plan: 'basic' });
  });

  it('changes only plan and price of an ended subscription', async () => {
    const env = await subscriber();
    env.now = at('05.000');
    await env.deliver(state(undefined, 'canceled'), at('05'));
    await plan(env, 'max', '03', '06');

    expect(await env.customer()).toMatchObject({ priceId: 'price_max', status: 'canceled', access: 'inactive' });
  });

  it('drops the plan of a provider subscription that a resume replaced before the write', async () => {
    const env = await subscriber();
    env.beforeWrite(() => mutate(env, 'resume', { ...state(), providerSubscriptionId: 'sub_replacement', raw: {} }));
    await plan(env, 'max', '03');

    expect((await env.stored()).providerSubscriptionId).toBe('sub_replacement');
    expect(await env.customer()).toMatchObject({ priceId: 'price_basic', plan: 'basic' });
  });

  it('keeps the price kind of the purchase when a late message names the same price after a catalog edit', async () => {
    const catalog = catalogOf();
    const env = await subscriber(false, true, undefined, catalog);
    await pay(env, 'pay_change', '05');
    catalog.plans[0]!.prices[0]!.kind = 'one_time';
    await plan(env, 'basic', '03', '06');

    expect((await env.stored()).metadata).toMatchObject({ billfnPriceKind: 'subscription' });
  });

  it('changes no plan through an import whose operator could not be recorded', async () => {
    const env = await subscriber();
    await plan(env, 'max', '03');
    env.now = at('04.000');
    env.verify = async () => { await pay(env, 'pay_change', '05'); env.now = at('06.000'); return state('basic'); };
    const create = env.db.create.bind(env.db);
    env.db.create = async (args) => {
      if (args.model === 'billingEvents' && args.data.type === 'billfn.subscription.imported') throw new Error('Event write unavailable');
      return create(args);
    };
    await expect(env.verifyBy['a repeated import']()).rejects.toThrow('Event write unavailable');
    expect(await env.stored()).toMatchObject({ priceId: 'price_max' });

    env.db.create = create;
    expect((await env.verifyBy['a repeated import']()).ok).toBe(true);
    expect(await env.customer()).toMatchObject({ priceId: 'price_basic', providerChargeId: 'pay_change' });
  });

  it('finishes a late plan message whose entitlements could not be written', async () => {
    const env = await subscriber();
    await pay(env, 'pay_change', '05');
    env.now = at('06.000');
    const send = env.planDelivery(state('max'), at('03'));
    const updateMany = env.db.updateMany;
    env.db.updateMany = async (args) => {
      if (args.model === 'entitlementSnapshots') throw new Error('Snapshot write unavailable');
      return updateMany(args);
    };
    expect((await send()).ok).toBe(false);
    env.db.updateMany = updateMany;
    env.now = '2026-11-10T01:00:00.000Z';
    expect((await send()).ok).toBe(true);

    expect(await env.customer()).toMatchObject({ priceId: 'price_max', plan: 'max' });
  });
});

describe('6 payments have a time of their own', () => {
  const prior = ['pay_1', '05'] as const;

  /** Payment 2 of :09 arrives after a plan message of :10. */
  async function lateSecondPayment() {
    const env = await subscriber();
    await pay(env, ...prior);
    await plan(env, 'max', '10');
    await pay(env, 'pay_2', '09', '11');
    return env;
  }

  it('(a) keeps the change payment across a cancel and a second request', async () => {
    const env = await subscriber();
    await pay(env, 'pay_change', '02');
    await mutate(env, 'cancel', state('basic'));
    env.now = at('08.000');
    await env.ask('plus');

    expect(await env.customer()).toMatchObject({ providerChargeId: 'pay_change' });
  });

  it('(b) keeps payment 2 (:09) after payment 1 (:05) and a plan message (:10)', async () => {
    expect(await (await lateSecondPayment()).customer()).toMatchObject({ plan: 'max', providerChargeId: 'pay_2' });
  });

  it.each([['max', false], ['basic', false], ['basic', true]] as const)(
    '(c) keeps the change payment after a late earlier payment (plan %s, open request %s)', async (name, request) => {
      const env = await subscriber();
      if (request) { env.now = at('02.000'); await env.ask('max'); }
      await pay(env, 'pay_change', '05');
      if (name === 'max') await plan(env, 'max', '06');
      await pay(env, 'pay_old', '04', '08');

      expect(await env.customer()).toMatchObject({ plan: name, providerChargeId: 'pay_change' });
    });

  it.each([
    ['N1', undefined, 'max'], ['N2', 'pay_1', 'basic'], ['N3', 'pay_old', 'basic'], ['N4', 'pay_1', 'max'], ['N4', 'pay_old', 'max']
  ] as const)('%s keeps a payment dated before a queued read (prior %s, plan %s)', async (_name, before, name) => {
    const env = await subscriber(true);
    if (before) await pay(env, before, '02');
    await mutate(env, 'cancel', state('basic'), () => plan(env, name, '05'));
    env.now = at('09.000');
    env.live = { ...state(name), autoRenew: false };
    expect(await env.worker?.runNext()).toMatchObject({ kind: 'subscription-sync', status: 'succeeded' });
    await pay(env, 'pay_2', '08', '10');

    expect(await env.customer()).toMatchObject({ plan: name, providerChargeId: 'pay_2' });
  });

  it.each([undefined, 'pay_2'])('refunds the latest payment (named: %s)', async (id) => {
    const env = await lateSecondPayment();
    env.now = at('13.000');
    expect(await refund(env, id)).toEqual({ status: 200, charge: 'pay_2' });
  });

  it.each([['max', undefined], ['basic', 'price_basic']] as const)(
    'names the price of a late payment to the refund approval only while the plan did not change after it (%s)', async (name, priceId) => {
      const env = await subscriber();
      await pay(env, ...prior);
      await plan(env, name, '10');
      await pay(env, 'pay_2', '09', '11');
      env.now = at('13.000');
      expect(await refund(env, 'pay_2')).toEqual({ status: 200, charge: 'pay_2' });

      expect(env.approvals.at(-1)?.priceId).toBe(priceId);
    });

  it.each([['03', undefined], ['05', undefined], ['08', 'price_max']] as const)(
    'names the price of a payment of :%s after a change through BillFn from :04 to :06 as %s', async (second, priceId) => {
      const env = await subscriber();
      env.now = at('04.000');
      env.change = async () => { env.now = at('06.000'); return { operationStatus: 'applied', billingState: state('max') }; };
      env.live = state('max');
      await env.ask('max');
      await pay(env, 'pay_2', second, '09');
      env.now = at('13.000');
      expect(await refund(env, 'pay_2')).toEqual({ status: 200, charge: 'pay_2' });

      expect(env.approvals.at(-1)?.priceId).toBe(priceId);
    });

  it.each(['refund.succeeded', 'dispute.lost'])('takes the access away through %s on the latest payment', async (type) => {
    const env = await lateSecondPayment();
    env.now = at('13.000');
    const reversed = { ...state(undefined, 'canceled'), providerSubscriptionId: undefined, providerChargeId: 'pay_2' };
    await env.deliver(reversed, at('12'), type);

    expect(await env.customer()).toMatchObject({ status: 'canceled', access: 'inactive', providerChargeId: 'pay_2' });
    await plan(env, 'plus', '11', '14');
    expect(await env.customer()).toMatchObject({ status: 'canceled', access: 'inactive' });
  });

  it.each(['refund.succeeded', 'dispute.opened'])('never takes the charge from %s', async (type) => {
    const env = await lateSecondPayment();
    env.now = at('13.000');
    await env.deliver({ ...payment('pay_1') }, at('12'), type);

    expect(await env.customer()).toMatchObject({ providerChargeId: 'pay_2' });
  });

  it.each([['pay_a', 'pay_z'], ['pay_z', 'pay_a']])('keeps the same of two payments of one time (%s, %s)', async (first, second) => {
    const env = await subscriber();
    await pay(env, first, '05');
    await pay(env, second, '05', '06');
    expect(await env.customer()).toMatchObject({ providerChargeId: 'pay_z' });
    // Also when a later state arrives between them.
    await pay(env, first, '08');
    await plan(env, 'max', '10');
    await pay(env, second, '08', '11');

    expect(await env.customer()).toMatchObject({ providerChargeId: 'pay_z', plan: 'max' });
    expect(await env.checkout()).toMatchObject({ providerChargeId: 'pay_z' });
  });
});

describe('a refund or dispute that carries the product of the payment it takes back', () => {
  const whole = { outcome: 'succeeded', scope: 'transaction' } as const;
  const messages = [
    ['apple', 'REFUND', 'canceled', whole], ['apple', 'REFUND', 'canceled', undefined], ['apple', 'REFUND.UNKNOWN', 'active', undefined],
    ['apple', 'REFUND_DECLINED', 'active', undefined], ['apple', 'REFUND_REVERSED', 'active', undefined], ['apple', 'CONSUMPTION_REQUEST', 'active', undefined],
    ['apple', 'REVOKE', 'canceled', undefined], ['dodo', 'refund.succeeded', 'canceled', whole], ['dodo', 'refund.succeeded', 'active', undefined],
    ['dodo', 'dispute.lost', 'canceled', undefined], ['dodo', 'dispute.opened', 'active', undefined]
  ] as const;
  type Message = (typeof messages)[number];

  /** A customer who paid for Basic and changed to Max at :03. */
  async function changed(provider: Message[0]) {
    const env = await subscriber(false, true, undefined, undefined, provider);
    await plan(env, 'max', '03');
    return env;
  }

  const takeBack = (env: Subscriber, [, type, status, settles]: Message, second: string, charge = 'pay_first') =>
    env.deliver({ ...state('basic', status), providerChargeId: charge }, at(second), type, settles && { refund: { ...settles, occurredAt: at(second) } });

  it.each(messages)('%s %s (%s) keeps plan, plan time and access when it arrives after a newer state', async (...message) => {
    const env = await changed(message[0]);
    env.now = at('10.200');
    await env.deliver(state(), at('10'));
    const before = await env.stored();
    env.now = at('11.000');
    await takeBack(env, message, '05');

    expect(await env.customer()).toEqual({ priceId: 'price_max', status: 'active', providerChargeId: 'pay_first', plan: 'max', access: 'active' });
    expect((await env.stored()).metadata).toEqual(before.metadata);
    expect(before.metadata).toMatchObject({ billfnPlanOccurredAt: at('03') });
  });

  it.each(messages)('%s %s (%s) in order changes the state only', async (...message) => {
    const env = await changed(message[0]);
    env.now = at('06.000');
    await takeBack(env, message, '05');

    const access = message[2] === 'canceled' ? 'inactive' : 'active';
    expect(await env.customer()).toMatchObject({ priceId: 'price_max', status: message[2], access });
    expect((await env.stored()).metadata).toMatchObject({ billfnPlanOccurredAt: at('03') });
    // A plan message from between the two still counts, and does not give the access back.
    await plan(env, 'plus', '04', '07');
    expect(await env.customer()).toMatchObject({ priceId: 'price_plus', status: message[2], access });
  });

  it.each([
    ['REFUND_DECLINED', 'active'], ['REFUND_REVERSED', 'active'], ['CONSUMPTION_REQUEST', 'active'], ['REFUND', 'canceled']
  ] as const)('keeps the newer charge and its paid price after an in-order Apple %s', async (type, status) => {
    const env = await subscriber(false, true, undefined, undefined, 'apple');
    env.now = at('03.200');
    await env.deliver({ ...state('plus'), providerChargeId: 'pay_renewal' }, at('03'), 'DID_RENEW');
    env.now = at('05.000');
    env.live = { ...state('max'), providerChargeId: 'pay_renewal' };
    env.change = async () => ({ operationStatus: 'applied', billingState: { ...state('max'), providerChargeId: 'pay_renewal' } });
    expect((await env.ask('max')).ok).toBe(true);
    const before = await env.stored();
    expect(before).toMatchObject({
      priceId: 'price_max', providerChargeId: 'pay_renewal',
      metadata: { billfnChargePrice: { providerChargeId: 'pay_renewal', planKey: 'plus', priceId: 'price_plus' } }
    });

    env.now = at('08.200');
    await env.deliver({ ...state('basic', status), providerChargeId: 'pay_first' }, at('08'), type);

    const after = await env.stored();
    expect.soft(after).toMatchObject({ planKey: 'max', priceId: 'price_max', status: 'active', providerChargeId: 'pay_renewal' });
    expect.soft(after.metadata?.billfnChargePrice).toEqual(before.metadata?.billfnChargePrice);
    expect.soft(await refund(env)).toEqual({ status: 200, charge: 'pay_renewal' });
    expect(env.approvals.at(-1)).toMatchObject({ providerChargeId: 'pay_renewal', planKey: 'plus', priceId: 'price_plus' });
  });

  it('links a missing charge from an in-order Apple refund notice', async () => {
    const env = await subscriber(false, false, undefined, undefined, 'apple');
    env.verify = async () => state('basic');
    expect((await env.verifyCheckout()).ok).toBe(true);
    await plan(env, 'max', '03');
    expect((await env.stored()).providerChargeId).toBeUndefined();

    env.now = at('05.200');
    await env.deliver({ ...state('basic'), providerChargeId: 'pay_first' }, at('05'), 'CONSUMPTION_REQUEST');

    expect(await env.customer()).toMatchObject({ plan: 'max', priceId: 'price_max', providerChargeId: 'pay_first' });
  });

  it('still settles the refund and links a missing charge when it is late', async () => {
    const env = await subscriber(false, false, undefined, undefined, 'apple');
    env.verify = async () => state('basic');
    await env.verifyCheckout();
    await plan(env, 'max', '03');
    env.now = at('04.000');
    env.operation = async () => undefined;
    expect((await env.refundThroughRouter()).status).toBe(200);
    env.now = at('10.200');
    await env.deliver(state(), at('10'));
    expect((await env.stored()).providerChargeId).toBeUndefined();
    env.now = at('11.000');
    await takeBack(env, messages[0], '05', providerSubscriptionId);

    expect(await env.customer()).toMatchObject({ priceId: 'price_max', plan: 'max', access: 'active', providerChargeId: providerSubscriptionId });
    expect(await env.db.findMany({ model: 'refunds', namespace: 'billfn', where: [] })).toMatchObject([{ status: 'succeeded' }]);
  });
});

describe('a late first payment', () => {
  it.each([
    ['dodo', undefined], ['dodo', null], ['apple', undefined], ['apple', null]
  ] as const)('keeps the paid price for %s with a %s charge', async (provider, providerChargeId) => {
    const env = await subscriber(false, false, undefined, undefined, provider);
    env.now = at('01.200');
    env.verify = async () => state('basic');
    expect((await env.verifyCheckout()).ok).toBe(true);
    await plan(env, 'basic', '05');
    const { id, metadata } = await env.stored();
    await env.db.updateMany({
      model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: id }],
      data: { providerChargeId, metadata: { ...metadata, billfnChargeOccurredAt: at('02') } }
    });
    expect((await env.stored()).providerChargeId).toBe(providerChargeId);

    env.now = at('06.200');
    await env.deliver({
      ...payment('pay_first'), providerProductId: 'pdt_basic', currentPeriodStart: at('03')
    }, at('04'), provider === 'apple' ? 'DID_RENEW' : 'payment.succeeded');

    expect(await refund(env)).toEqual({ status: 200, charge: 'pay_first' });
    expect(env.approvals.at(-1)).toMatchObject({ providerChargeId: 'pay_first', planKey: 'basic', priceId: 'price_basic' });
  });
});

describe('Apple renewal charges', () => {
  const renewal = (planKey: string, providerChargeId: string, second: string) => ({
    ...state(), providerProductId: `pdt_${planKey}`, providerChargeId, currentPeriodStart: at(second)
  });

  it.each(['CONSUMPTION_REQUEST', 'REFUND_DECLINED', 'REFUND_REVERSED'])('takes a late DID_RENEW charge after %s', async (type) => {
    const env = await subscriber(false, true, undefined, undefined, 'apple');
    const renewed = renewal('plus', 'pay_renewal', '03');
    env.now = at('06.200');
    await env.deliver(renewed, at('06'), type);
    expect((await env.stored()).providerChargeId).toBe('pay_first');
    env.now = at('07.200');
    await env.deliver(renewed, at('04'), 'DID_RENEW');

    expect.soft(await refund(env)).toEqual({ status: 200, charge: 'pay_renewal' });
    expect.soft(await env.customer()).toMatchObject({ plan: 'plus', priceId: 'price_plus', providerChargeId: 'pay_renewal' });
    expect(env.approvals.at(-1)).toMatchObject({ providerChargeId: 'pay_renewal', planKey: 'plus', priceId: 'price_plus' });
  });

  it.each(['CONSUMPTION_REQUEST', 'REFUND_DECLINED', 'REFUND_REVERSED'])('keeps an in-order DID_RENEW charge through %s', async (type) => {
    const env = await subscriber(false, true, undefined, undefined, 'apple');
    const renewed = renewal('plus', 'pay_renewal', '03');
    env.now = at('04.200');
    await env.deliver(renewed, at('04'), 'DID_RENEW');
    env.now = at('06.200');
    await env.deliver(renewed, at('06'), type);

    expect(await refund(env)).toEqual({ status: 200, charge: 'pay_renewal' });
    expect(env.approvals.at(-1)).toMatchObject({ providerChargeId: 'pay_renewal', planKey: 'plus', priceId: 'price_plus' });
  });

  it.each(['06', '09'])('keeps the newer renewal charge when the older transaction was signed at :%s', async (signedAt) => {
    const env = await subscriber(false, true, undefined, undefined, 'apple');
    env.now = at('08.200');
    await env.deliver(renewal('plus', 'pay_newer', '07'), at('08'), 'DID_RENEW');
    env.now = at('10.200');
    await env.deliver(renewal('plus', 'pay_older', '05'), at(signedAt), 'DID_RENEW');

    expect((await env.stored()).metadata?.billfnChargeOccurredAt).toBe(at('07'));
    expect(await refund(env)).toEqual({ status: 200, charge: 'pay_newer' });
    expect(env.approvals.at(-1)).toMatchObject({ providerChargeId: 'pay_newer', planKey: 'plus', priceId: 'price_plus' });
  });

  it.each([
    ['DID_RENEW.BILLING_RECOVERY', 'plus'], ['SUBSCRIBED.RESUBSCRIBE', 'plus'],
    ['OFFER_REDEEMED.UPGRADE', 'plus'], ['DID_CHANGE_RENEWAL_PREF.UPGRADE', undefined]
  ])('takes the charge of a late Apple %s', async (type, paidPlan) => {
    const env = await subscriber(false, true, undefined, undefined, 'apple');
    const renewed = renewal('plus', 'pay_renewal', '03');
    env.now = at('06.200');
    await env.deliver(renewed, at('06'), 'CONSUMPTION_REQUEST');
    env.now = at('07.200');
    await env.deliver(renewed, at('04'), type);

    expect(await refund(env)).toEqual({ status: 200, charge: 'pay_renewal' });
    expect(env.approvals.at(-1)?.planKey).toBe(paidPlan);
    expect(env.approvals.at(-1)?.priceId).toBe(paidPlan && `price_${paidPlan}`);
  });

  it.each([
    [undefined, 'pay_renewal', '04'], [at('03'), 'pay_renewal', '04'], [at('04.500'), 'pay_first', '04.500']
  ] as const)('orders a purchase before the stored state time with charge time %s', async (chargeAt, charge, expectedAt) => {
    const env = await subscriber(false, true, undefined, undefined, 'apple');
    const { id, metadata } = await env.stored();
    await env.db.updateMany({
      model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: id }],
      data: { metadata: { ...metadata, billfnProviderEventOccurredAt: at('05'), billfnChargeOccurredAt: chargeAt } }
    });
    env.now = at('08.200');
    await env.deliver(renewal('basic', 'pay_renewal', '04'), at('08'), 'DID_RENEW.BILLING_RECOVERY');

    expect((await env.stored()).metadata?.billfnChargeOccurredAt).toBe(at(expectedAt));
    expect(await refund(env)).toEqual({ status: 200, charge });
    expect(env.approvals.at(-1)).toMatchObject({ providerChargeId: charge, planKey: 'basic', priceId: 'price_basic' });
  });

  it('leaves the paid price unknown when a newer plan hides the plan of the late renewal', async () => {
    const env = await subscriber(false, true, undefined, undefined, 'apple');
    await plan(env, 'max', '06');
    env.now = at('07.200');
    await env.deliver(renewal('plus', 'pay_renewal', '03'), at('04'), 'DID_RENEW');

    expect(await refund(env)).toEqual({ status: 200, charge: 'pay_renewal' });
    expect(await env.customer()).toMatchObject({ plan: 'max', providerChargeId: 'pay_renewal' });
    expect(env.approvals.at(-1)?.planKey).toBeUndefined();
    expect(env.approvals.at(-1)?.priceId).toBeUndefined();
  });
});

describe('reads', () => {
  it.each(checks.slice(0, 2))('%s after a plan change and a renewal keeps the new plan and charge', async (check) => {
    const env = await subscriber();
    await plan(env, 'max', '03');
    await pay(env, 'pay_renewal', '04');
    env.now = at('08.000');
    env.verify = async () => ({ ...state('max'), providerChargeId: 'pay_first' });
    expect((await env.verifyBy[check]()).ok).toBe(true);

    expect(await env.customer()).toMatchObject({ plan: 'max', providerChargeId: 'pay_renewal' });
    expect(await env.checkout()).toMatchObject({ status: 'succeeded', providerChargeId: 'pay_renewal' });
    expect(await refund(env)).toEqual({ status: 200, charge: 'pay_renewal' });
  });

  it.each(checks.slice(0, 2))('%s whose answer names no product keeps the plan of the row', async (check) => {
    const env = await subscriber();
    await plan(env, 'max', '03');
    env.now = at('08.000');
    env.verify = async () => state();
    await env.verifyBy[check]();

    expect(await env.customer()).toMatchObject({ plan: 'max' });
  });

  it.each(checks)('%s loses to a plan message of the same millisecond', async (check) => {
    const env = await subscriber();
    env.now = at('05.000');
    env.verify = async () => {
      await env.deliver(state('max'), at('05.000'), 'subscription.plan_changed');
      return { ...state('basic'), providerChargeId: 'pay_first' };
    };
    await env.verifyBy[check]();

    expect(await env.customer()).toMatchObject({ priceId: 'price_max', plan: 'max' });
  });

  it('takes the plan of a sync that began after the last plan message', async () => {
    const env = await subscriber();
    await plan(env, 'max', '03');
    env.now = at('05.000');
    env.live = state('plus');
    await env.sync();

    expect(await env.customer()).toMatchObject({ plan: 'plus' });
  });
});

describe('a row without the new times', () => {
  async function legacy() {
    const env = await subscriber();
    const { id, metadata } = await env.stored();
    await env.db.updateMany({
      model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: id }],
      data: { metadata: { ...metadata, billfnProviderEventOccurredAt: at('05'), billfnPlanOccurredAt: undefined, billfnChargeOccurredAt: undefined } }
    });
    return env;
  }

  it('skips an older first message', async () => {
    const env = await legacy();
    await plan(env, 'max', '04', '06');
    await pay(env, 'pay_old', '04', '07');

    expect(await env.customer()).toMatchObject({ plan: 'basic', providerChargeId: 'pay_first' });
  });

  it('is right from the first write that moves the state time', async () => {
    const env = await legacy();
    await pay(env, 'pay_change', '08');
    expect((await env.stored()).metadata).toMatchObject({ billfnPlanOccurredAt: at('05'), billfnChargeOccurredAt: at('08') });
    await plan(env, 'plus', '04', '09');
    expect(await env.customer()).toMatchObject({ plan: 'basic' });
    await plan(env, 'max', '07', '10');

    expect(await env.customer()).toMatchObject({ plan: 'max', providerChargeId: 'pay_change' });
  });
});

describe.each(['canceled', 'expired', 'failed', 'grace', 'paused'] as const)('a %s subscription', (status) => {
  const reach = async () => {
    const env = await subscriber();
    env.now = at('05.000');
    await env.deliver(state('basic', status), at('05'));
    return env;
  };

  it('is active again after a newer payment', async () => {
    const env = await reach();
    await pay(env, 'pay_next', '07');

    expect(await env.customer()).toMatchObject({ status: 'active', access: 'active', providerChargeId: 'pay_next' });
  });

  it('takes only the charge from an older payment', async () => {
    const env = await reach();
    const { access } = await env.customer();
    await pay(env, 'pay_late', '04', '06');

    expect(await env.customer()).toMatchObject({ status, access, providerChargeId: 'pay_late' });
  });
});

it('completes a waiting checkout once when its payment is repeated, and records each delivery', async () => {
  const { env, told } = await listening(false);
  env.now = at('05.000');
  await env.pay('pay_first', at('05'), fromCheckout);
  env.now = at('06.000');
  await env.pay('pay_first', at('05'), fromCheckout);

  expect(await env.checkout()).toMatchObject({ status: 'succeeded', providerChargeId: 'pay_first' });
  expect(told.filter((type) => type === 'checkout.completed')).toHaveLength(1);
  const recorded = await env.db.findMany<{ type: string }>({ model: 'billingEvents', namespace: 'billfn', where: [] });
  expect(recorded.filter(({ type }) => type === 'billfn.subscription.active')).toHaveLength(2);
});

describe('the first activation names a product the catalog gave to another use', () => {
  type Case = { moved: boolean; recorded: boolean; second: boolean; first: 'activation' | 'payment'; plan: string };
  const cases: Case[] = [false, true].flatMap((moved) => [false, true].flatMap((recorded) => [false, true].flatMap((second) =>
    (['activation', 'payment'] as const).map((first) => ({
      moved, recorded, second, first,
      // Without a record of what was sold, the catalog decides as before.
      plan: moved && !recorded && first === 'activation' ? 'plus' : 'basic'
    })))));

  it.each(cases)('moved $moved, recorded $recorded, second checkout $second, $first first: $plan', async ({ moved, recorded, second, first, plan: expected }) => {
    const catalog = catalogOf();
    const env = await subscriber(false, false, undefined, catalog);
    const { checkoutSessionId: sold } = await env.checkout();
    if (second) await env.billfn.createCheckout({ subject, planKey: 'basic', provider: 'dodo', interval: 'month' });
    const patch = (id: string, data: Partial<BillFnCheckoutSession>) => env.db.updateMany({
      model: 'checkoutSessions', namespace: 'billfn', where: [{ field: 'checkoutSessionId', operator: 'eq', value: id }], data
    });
    for (const { checkoutSessionId: id } of await env.db.findMany<BillFnCheckoutSession>({ model: 'checkoutSessions', namespace: 'billfn', where: [] })) {
      await patch(id, { ...(recorded ? {} : { providerProductId: undefined }), providerCheckoutId: id === sold ? providerCheckoutId : 'checkout_other' });
    }
    catalog.plans[0]!.prices[0]!.providerProductId = 'pdt_basic_next';
    if (moved) catalog.plans[1]!.prices[0]!.providerProductId = 'pdt_basic';
    const activate = async (now: string) => { env.now = at(now); await env.deliver(state('basic'), at('03'), 'subscription.active', fromCheckout); };
    const settle = async (now: string) => { env.now = at(now); await env.pay('pay_first', at('05'), fromCheckout); };
    if (first === 'activation') { await activate('04.000'); await settle('06.000'); } else { await settle('06.000'); await activate('07.000'); }

    expect(await env.customer()).toEqual({ priceId: `price_${expected}`, status: 'active', providerChargeId: 'pay_first', plan: expected, access: 'active' });
    expect(await env.db.findMany({ model: 'subscriptions', namespace: 'billfn', where: [] })).toHaveLength(1);
  });

  it.each([['a scheduled change', 'subscription.renewed', undefined], ['a price id', 'subscription.plan_changed', 'price_squad']] as const)(
    'does not let the checkout decide between two plans that still sell its product when %s names one', async (_name, type, priceId) => {
      const env = await subscriber(false, false);
      await env.db.updateMany({
        model: 'checkoutSessions', namespace: 'billfn', where: [{ field: 'checkoutSessionId', operator: 'eq', value: (await env.checkout()).checkoutSessionId }],
        data: { planKey: 'team', priceId: 'price_team', providerProductId: 'pdt_team' }
      });
      env.verify = async () => ({ ...state('team'), providerChargeId: 'pay_first' });
      await env.verifyCheckout();
      await plan(env, 'max', '03');
      await plan(env, 'team', '04');
      expect(await env.customer()).toMatchObject({ plan: 'max' });
      env.now = at('05.000');
      env.change = async () => ({ operationStatus: 'applied', billingState: state('max') });
      if (!priceId) await env.billfn.changeSubscription({ subject, targetPriceId: 'price_squad', effectiveAt: 'next_renewal' });
      env.now = at('10.000');
      await env.deliver(state('team'), at('10'), type, { priceId });

      expect(await env.customer()).toMatchObject({ priceId: 'price_squad', plan: 'squad' });
    });

  it('does not let a checkout decide the plan when two hold the subscription, or after a change to the plan that sells the product now', async () => {
    const catalog = catalogOf();
    const env = await subscriber(false, true, undefined, catalog);
    catalog.plans[0]!.prices[0]!.providerProductId = 'pdt_basic_next';
    catalog.plans[1]!.prices[0]!.providerProductId = 'pdt_basic';
    env.now = at('02.000');
    env.live = state('basic');
    await env.sync();
    expect(await env.customer()).toMatchObject({ plan: 'basic' });
    env.now = at('03.000');
    env.change = async () => ({ operationStatus: 'applied', billingState: state('basic') });
    await env.ask('plus');
    await plan(env, 'basic', '05');
    expect(await env.customer()).toMatchObject({ plan: 'plus' });

    await plan(env, 'max', '06');
    await env.db.create({
      model: 'checkoutSessions', namespace: 'billfn', data: { ...await env.checkout(), id: 'checkout_row_2', checkoutSessionId: 'chk_second' }
    });
    await plan(env, 'basic', '07');
    expect(await env.customer()).toMatchObject({ plan: 'plus' });
  });
});
