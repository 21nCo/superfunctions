import { createBillFnClient } from '@billfn/client';
import { get } from 'svelte/store';
import { beforeEach, describe, expect, it } from 'vitest';
import { createBillFnSubscriptionSummaryStore } from '../index.js';
import { deferred, meta, success } from './helpers.js';

const periodEnd = '2026-02-01T00:00:00.000Z';
const futureEnd = '2999-02-01T00:00:00.000Z';
const failure = (code: string, status: number, details?: Record<string, unknown>) => ({
  ok: false, error: { code, message: 'Example failure', status, retryable: status >= 500, ...(details ? { details } : {}) }, meta
});

const price = (priceId: string, provider = 'dodo', kind = 'subscription') => ({
  priceId, provider, providerProductId: `product_${priceId}`, currency: 'USD', amount: 900, kind,
  interval: kind === 'one_time' ? 'lifetime' : 'month'
});
const catalog = success({
  plans: [
    { planKey: 'starter', prices: [price('starter_month'), price('shared')] },
    { planKey: 'pro', prices: [price('pro_month'), price('shared')] },
    { planKey: 'mobile', prices: [price('mobile_month', 'apple')] },
    { planKey: 'lifetime', prices: [price('lifetime_once', 'dodo', 'one_time')] }
  ].map((plan) => ({ productKey: 'example', displayName: plan.planKey, features: {}, limits: {}, ...plan }))
});

const subscription = (overrides: Record<string, unknown> = {}) => ({
  id: 'sub_example', planKey: 'starter', priceId: 'starter_month', provider: 'dodo', status: 'active',
  autoRenew: true, currentPeriodEnd: periodEnd, ...overrides
});
const snapshot = (planKey = 'starter', status = 'active', grant?: unknown) => ({
  planKey, status, features: {}, limits: {}, ...(grant ? { grant } : {})
});
const account = (held: unknown = subscription(), entitlements: unknown = snapshot()) =>
  success({ billingAccount: { id: 'acct_example' }, entitlements, subscription: held, grants: [] });
const noAccount = account(null, null);
const onPro = account(subscription({ planKey: 'pro', priceId: 'pro_month' }), snapshot('pro'));
const usage = success({ billingAccount: { id: 'acct_example' }, usage: [{ resource: 'reports', current: 3, limit: 25 }] });

const changed = (data: Record<string, unknown> = {}) => success({
  subscription: onPro.data.subscription, entitlements: onPro.data.entitlements, operationStatus: 'applied',
  changeRequest: { effectiveAt: 'immediate' }, ...data
});
const needsPayment = changed({
  subscription: subscription(), entitlements: snapshot(), operationStatus: 'requires_action',
  clientAction: { type: 'redirect', url: 'https://pay.example.test/change' }
});
const toPro = { targetPriceId: 'pro_month' };

/** A real client over canned replies; a reply may be a promise, to control when it settles. */
function setup() {
  const replies: Record<string, unknown> = {
    '/catalog': catalog, '/entitlements': account(), '/usage': usage, '/subscriptions/change': changed()
  };
  const requests: string[] = [];
  const changes: unknown[] = [];
  const client = createBillFnClient({
    baseUrl: 'https://billing.example.test/billfn',
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname.replace('/billfn', '');
      requests.push(`${path}${url.search}`);
      if (init?.body) changes.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(await replies[path]));
    }
  });
  return { store: createBillFnSubscriptionSummaryStore(client), replies, requests, changes };
}

describe('BillFn subscription summary', () => {
  let context: ReturnType<typeof setup>;
  beforeEach(() => { context = setup(); });

  describe('current plan and billing', () => {
    const grant = { id: 'grant_example', kind: 'comp', expiresAt: periodEnd };
    it.each<{ name: string; reply: ReturnType<typeof account>; status: string; renewsAt?: string; endsAt?: string | null }>([
      { name: 'an active subscription', reply: account(), status: 'active', renewsAt: periodEnd },
      { name: 'a trial', reply: account(subscription({ status: 'trialing', trialEnd: meta.timestamp })), status: 'trialing', renewsAt: meta.timestamp },
      { name: 'a subscription canceled at the period end', reply: account(subscription({ autoRenew: false })), status: 'canceled', endsAt: periodEnd },
      { name: 'a canceled subscription with its own end', reply: account(subscription({ autoRenew: false, cancelAt: meta.timestamp })), status: 'canceled', endsAt: meta.timestamp },
      { name: 'a pending first payment', reply: account(subscription({ status: 'pending', autoRenew: false }), snapshot('starter', 'inactive')), status: 'pending' },
      { name: 'a failed renewal', reply: account(subscription({ status: 'grace' }), snapshot('starter', 'grace')), status: 'payment_due' },
      { name: 'an overdue renewal', reply: account(subscription({ status: 'past_due' }), snapshot('starter', 'grace')), status: 'payment_due' },
      { name: 'a hold', reply: account(subscription({ status: 'paused' }), snapshot('starter', 'inactive')), status: 'paused' },
      ...[
        { state: 'grace', status: 'payment_due' }, { state: 'past_due', status: 'payment_due' }, { state: 'paused', status: 'paused' }
      ].flatMap(({ state, status }) => [
        { end: 'a period that is over', dates: { currentPeriodEnd: periodEnd }, endsAt: null },
        { end: 'no period end', dates: { currentPeriodEnd: undefined }, endsAt: null },
        { end: 'a period end ahead', dates: { currentPeriodEnd: futureEnd }, endsAt: futureEnd },
        { end: 'its own end', dates: { cancelAt: meta.timestamp }, endsAt: meta.timestamp }
      ].map(({ end, dates, endsAt }) => ({
        name: `${state} without renewal and with ${end}`,
        reply: account(subscription({ status: state, autoRenew: false, ...dates }), snapshot('starter', 'grace')), status, endsAt
      }))),
      {
        name: 'a one-time purchase, which is not canceled',
        reply: account(subscription({ planKey: 'lifetime', priceId: 'lifetime_once', autoRenew: false, currentPeriodEnd: undefined }), snapshot('lifetime')),
        status: 'active'
      }
    ])('shows $name', async ({ reply, status, renewsAt = null, endsAt = null }) => {
      const { store, replies } = context;
      replies['/entitlements'] = reply;
      const { planKey, priceId } = reply.data.subscription as ReturnType<typeof subscription>;
      const summary = {
        status, plan: { planKey, plan: { planKey } }, billing: { plan: { planKey }, price: { priceId }, renewsAt, endsAt }
      };
      await expect(store.refresh()).resolves.toMatchObject({ ok: true, data: summary });
      expect(get(store)).toMatchObject({ ...summary, loading: false, error: null, usage, changeStatus: 'idle' });
    });

    it.each([
      { name: 'no billing account', reply: noAccount, expected: { status: 'none', plan: null } },
      { name: 'an ended subscription', reply: account(null, snapshot('pro', 'inactive')), expected: { status: 'ended', plan: { planKey: 'pro', entitled: false } } },
      { name: 'a grant', reply: account(null, snapshot('pro', 'active', grant)), expected: { status: 'granted', plan: { planKey: 'pro', entitled: true, grant } } }
    ])('shows $name without billing', async ({ reply, expected }) => {
      const { store, replies } = context;
      replies['/entitlements'] = reply;
      await store.refresh();
      expect(get(store)).toMatchObject({ ...expected, billing: null });
    });

    it('tells the plan of a grant from the one that is billed, also after it left the catalog', async () => {
      const { store, replies } = context;
      replies['/entitlements'] = account(subscription({ planKey: 'retired', status: 'paused' }), snapshot('pro', 'active', grant));
      await store.refresh();
      expect(get(store)).toMatchObject({
        status: 'paused', plan: { planKey: 'pro', grant }, billing: { plan: null, price: null, subscription: { planKey: 'retired' } }
      });
    });
  });

  describe('refresh', () => {
    it.each([
      { name: 'an entitlements error', path: '/entitlements', reply: failure('BILLFN_INTERNAL_ERROR', 500), code: 'BILLFN_INTERNAL_ERROR' },
      { name: 'a catalog error', path: '/catalog', reply: failure('BILLFN_INTERNAL_ERROR', 500), code: 'BILLFN_INTERNAL_ERROR' },
      { name: 'a catalog without plans', path: '/catalog', reply: success({}), code: 'BILLFN_INVALID_RESPONSE' },
      { name: 'a catalog with an empty price', path: '/catalog', reply: success({ plans: [{ planKey: 'starter', prices: [null] }] }), code: 'BILLFN_INVALID_RESPONSE' },
      { name: 'entitlements without data', path: '/entitlements', reply: success(null), code: 'BILLFN_INVALID_RESPONSE' }
    ])('keeps the summary on $name and reloads an account without billing', async ({ path, reply, code }) => {
      const { store, replies, changes } = context;
      await store.refresh();
      const before = replies[path];
      replies[path] = reply;
      await expect(store.refresh()).resolves.toMatchObject({ ok: false, error: { code } });
      expect(get(store)).toMatchObject({ loading: false, error: { error: { code } }, status: 'active' });
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: false, error: { code } });
      expect(changes).toEqual([]);

      replies[path] = before;
      replies['/entitlements'] = noAccount;
      await expect(store.refresh()).resolves.toMatchObject({ ok: true, data: { status: 'none' } });
      expect(get(store)).toMatchObject({ loading: false, error: null, status: 'none', plan: null, billing: null });
    });

    it.each([
      { name: 'an error', reply: failure('BILLFN_INTERNAL_ERROR', 500), expected: failure('BILLFN_INTERNAL_ERROR', 500) },
      { name: 'a reply without usage', reply: success({}), expected: { ok: false, error: { code: 'BILLFN_INVALID_RESPONSE' } } }
    ])('shows the plan when usage gives $name', async ({ reply, expected }) => {
      const { store, replies } = context;
      replies['/usage'] = reply;
      await expect(store.refresh()).resolves.toMatchObject({ ok: true });
      expect(get(store)).toMatchObject({ status: 'active', error: null, usage: expected });
    });

    it('keeps the latest of overlapping refreshes', async () => {
      const { store, replies } = context;
      const slow = deferred();
      replies['/entitlements'] = slow.promise;
      const first = store.refresh();
      replies['/entitlements'] = onPro;
      await store.refresh();
      slow.resolve(account());
      await first;
      expect(get(store)).toMatchObject({ loading: false, plan: { planKey: 'pro' } });
    });

    it('clears the previous account when the subject changes, and sends the new one', async () => {
      const { store, replies, requests, changes } = context;
      await store.refresh({ subject: { principalId: 'user_a', tenantId: 'tenant_a' } });
      const slow = deferred();
      replies['/entitlements'] = slow.promise;
      const same = store.refresh({ subject: { tenantId: 'tenant_a', principalId: 'user_a' } });
      expect(get(store)).toMatchObject({ loading: true, status: 'active' });
      const other = store.refresh({ subject: { principalId: 'user_b' } });
      expect(get(store)).toMatchObject({ loading: true, status: null, plan: null, billing: null, usage: null });
      slow.resolve(account());
      await Promise.all([same, other]);
      expect(requests.slice(-2)).toEqual(['/entitlements?principalId=user_b', '/usage?principalId=user_b']);
      await store.change(toPro);
      expect(changes).toEqual([{ ...toPro, subject: { principalId: 'user_b' }, subscriptionId: 'sub_example' }]);
    });
  });

  describe('plan change', () => {
    beforeEach(() => context.store.refresh());

    it('changes the plan, shows it at once and reloads', async () => {
      const { store, replies, changes } = context;
      const seen: unknown[] = [];
      const unsubscribe = store.subscribe(({ changeStatus, plan, loading }) => seen.push([changeStatus, plan?.planKey, loading]));
      replies['/entitlements'] = onPro;
      await expect(store.change({ ...toPro, prorationBehavior: 'prorate', planKey: 'pro' })).resolves.toEqual(changed());
      unsubscribe();
      expect(changes).toEqual([{ ...toPro, prorationBehavior: 'prorate', subscriptionId: 'sub_example' }]);
      expect(seen).toEqual([
        ['idle', 'starter', false], ['changing', 'starter', false], ['succeeded', 'pro', false],
        ['succeeded', 'pro', true], ['succeeded', 'pro', false]
      ]);
      expect(get(store)).toMatchObject({ change: changed(), billing: { price: { priceId: 'pro_month' } } });
      store.clearChange();
      expect(get(store)).toMatchObject({ changeStatus: 'idle', change: null, plan: { planKey: 'pro' } });
    });

    it('keeps the changed plan when the reload fails', async () => {
      const { store, replies } = context;
      replies['/entitlements'] = failure('BILLFN_INTERNAL_ERROR', 500);
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: true });
      expect(get(store)).toMatchObject({ changeStatus: 'succeeded', plan: { planKey: 'pro' }, error: { ok: false } });
    });

    it('keeps the current plan for a change at the next renewal', async () => {
      const { store, replies } = context;
      replies['/subscriptions/change'] = changed({
        subscription: subscription(), entitlements: snapshot(), changeRequest: { effectiveAt: 'next_renewal' }
      });
      await store.change({ ...toPro, effectiveAt: 'next_renewal' });
      expect(get(store)).toMatchObject({ changeStatus: 'scheduled', plan: { planKey: 'starter' } });
    });

    it.each([
      { name: 'an error envelope', reply: failure('BILLFN_PRICE_NOT_ELIGIBLE', 403), code: 'BILLFN_PRICE_NOT_ELIGIBLE' },
      { name: 'a refusal by the provider', reply: failure('BILLFN_PROVIDER_ERROR', 502, { status: 422 }), code: 'BILLFN_PROVIDER_ERROR' },
      { name: 'an unsupported provider', reply: failure('BILLFN_PROVIDER_UNSUPPORTED', 501), code: 'BILLFN_PROVIDER_UNSUPPORTED' }
    ])('fails on $name, reloads and can change again', async ({ reply, code }) => {
      const { store, replies, requests } = context;
      replies['/subscriptions/change'] = reply;
      requests.length = 0;
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: false, error: { code } });
      expect(requests).toEqual(['/subscriptions/change', '/catalog', '/entitlements', '/usage']);
      expect(get(store)).toMatchObject({ changeStatus: 'failed', change: { error: { code } }, plan: { planKey: 'starter' }, error: null });
      replies['/subscriptions/change'] = changed();
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: true });
    });

    it.each([
      { name: 'a provider timeout', reply: failure('BILLFN_PROVIDER_ERROR', 502), code: 'BILLFN_PROVIDER_ERROR' },
      { name: 'a provider outage', reply: failure('BILLFN_PROVIDER_ERROR', 502, { status: 503 }), code: 'BILLFN_PROVIDER_ERROR' },
      { name: 'an accepted change without its body', reply: failure('BILLFN_PROVIDER_ERROR', 502, { status: 200 }), code: 'BILLFN_PROVIDER_ERROR' },
      { name: 'a conflict while the change is stored', reply: failure('BILLFN_CONFLICT', 409), code: 'BILLFN_CONFLICT' },
      { name: 'a server error', reply: failure('BILLFN_INTERNAL_ERROR', 500), code: 'BILLFN_INTERNAL_ERROR' },
      { name: 'a reply without a subscription', reply: success({}), code: 'BILLFN_INVALID_RESPONSE' }
    ])('holds back another change after $name until it is confirmed or dismissed', async ({ reply, code }) => {
      const { store, replies, changes } = context;
      replies['/subscriptions/change'] = reply;
      await expect(store.change({ ...toPro, effectiveAt: 'next_renewal' })).resolves.toMatchObject({ ok: false, error: { code } });
      await store.refresh();
      expect(get(store)).toMatchObject({ changeStatus: 'unconfirmed', change: { error: { code } }, plan: { planKey: 'starter' }, error: null });
      const refused = { ok: false, error: { code: 'BILLFN_CHANGE_NOT_AVAILABLE', details: { reason: 'outcome_unknown' } } };
      await expect(store.change(toPro)).resolves.toMatchObject(refused);
      expect(changes).toHaveLength(1);
      store.clearChange();
      replies['/subscriptions/change'] = changed();
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: true });
    });

    it('does not repeat a change with an unknown outcome, and shows that it succeeded', async () => {
      const { store, replies, changes } = context;
      replies['/subscriptions/change'] = Promise.reject(new Error('Example connection loss'));
      replies['/entitlements'] = failure('BILLFN_INTERNAL_ERROR', 500);
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: false, error: { code: 'BILLFN_NETWORK_ERROR' } });
      expect(get(store)).toMatchObject({ changeStatus: 'unconfirmed', error: { error: { code: 'BILLFN_INTERNAL_ERROR' } } });
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: false, error: { code: 'BILLFN_CHANGE_NOT_AVAILABLE' } });
      expect(changes).toHaveLength(1);
      replies['/entitlements'] = onPro;
      await store.refresh();
      expect(get(store)).toMatchObject({ changeStatus: 'succeeded', change: null, plan: { planKey: 'pro' } });
    });

    it('waits for the required action, then succeeds once a refresh shows the new plan', async () => {
      const { store, replies, changes } = context;
      replies['/subscriptions/change'] = needsPayment;
      await expect(store.change(toPro)).resolves.toEqual(needsPayment);
      Object.assign(get(store), { changeStatus: 'idle', change: null });
      const refused = { ok: false, error: { code: 'BILLFN_CHANGE_NOT_AVAILABLE', details: { reason: 'action_required' } } };
      await expect(store.change(toPro)).resolves.toMatchObject(refused);
      expect(changes).toHaveLength(1);

      replies['/entitlements'] = onPro;
      await store.refresh();
      expect(get(store)).toMatchObject({ changeStatus: 'succeeded', change: null });
      await expect(store.change({ targetPriceId: 'starter_month' })).resolves.toMatchObject({ ok: true });
    });

    it.each(['pending', 'paused'])('does not take a %s replacement on the new price for a finished change', async (status) => {
      const { store, replies, changes } = context;
      replies['/subscriptions/change'] = needsPayment;
      await store.change(toPro);
      replies['/entitlements'] = account(
        subscription({ id: 'sub_replacement', planKey: 'pro', priceId: 'pro_month', status }), snapshot('pro', 'inactive')
      );
      await store.refresh();
      expect(get(store)).toMatchObject({ status, changeStatus: 'requires_action', change: needsPayment });
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: false, error: { details: { reason: 'action_required' } } });
      expect(changes).toHaveLength(1);
      replies['/entitlements'] = onPro;
      await store.refresh();
      expect(get(store)).toMatchObject({ changeStatus: 'succeeded', change: null });
    });

    it('does not take the same price of another provider for a finished change', async () => {
      const { store, replies } = context;
      replies['/subscriptions/change'] = needsPayment;
      await store.change(toPro);
      replies['/entitlements'] = account(
        subscription({ id: 'sub_other', planKey: 'pro', priceId: 'pro_month', provider: 'apple' }), snapshot('pro')
      );
      await store.refresh();
      expect(get(store)).toMatchObject({ changeStatus: 'requires_action', change: needsPayment });
      replies['/entitlements'] = account(subscription({ id: 'sub_replacement', planKey: 'pro', priceId: 'pro_month' }), snapshot('pro'));
      await store.refresh();
      expect(get(store)).toMatchObject({ changeStatus: 'succeeded', change: null });
    });

    it('holds an accepted change until the subscription is on the new price', async () => {
      const { store, replies, changes } = context;
      const accepted = changed({ subscription: subscription(), entitlements: snapshot() });
      replies['/subscriptions/change'] = accepted;
      await expect(store.change(toPro)).resolves.toEqual(accepted);
      expect(get(store)).toMatchObject({ changeStatus: 'unconfirmed', change: accepted, plan: { planKey: 'starter' } });
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: false, error: { details: { reason: 'outcome_unknown' } } });
      expect(changes).toHaveLength(1);
      replies['/entitlements'] = onPro;
      await store.refresh();
      expect(get(store)).toMatchObject({ changeStatus: 'succeeded', change: null, plan: { planKey: 'pro' } });
    });

    it.each(['pending', 'paused', 'expired'])('holds an applied change to a %s subscription on the new price', async (status) => {
      const { store, replies, changes } = context;
      const target = subscription({ planKey: 'pro', priceId: 'pro_month', status });
      const entitlements = snapshot('pro', 'inactive');
      const accepted = changed({ subscription: target, entitlements });
      replies['/subscriptions/change'] = accepted;
      replies['/entitlements'] = account(target, entitlements);
      await expect(store.change(toPro)).resolves.toEqual(accepted);
      expect(get(store)).toMatchObject({ changeStatus: 'unconfirmed', change: accepted });
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: false, error: { details: { reason: 'outcome_unknown' } } });
      expect(changes).toHaveLength(1);

      replies['/entitlements'] = onPro;
      await store.refresh();
      expect(get(store)).toMatchObject({ changeStatus: 'succeeded', change: null });
    });

    it('allows another change after the required action is dismissed', async () => {
      const { store, replies, changes } = context;
      replies['/subscriptions/change'] = needsPayment;
      await store.change(toPro);
      store.clearChange();
      expect(get(store)).toMatchObject({ changeStatus: 'idle', change: null });
      await store.change(toPro);
      expect(changes).toHaveLength(2);
    });

    it('sends one change for a double click', async () => {
      const { store, changes } = context;
      const first = store.change(toPro);
      store.clearChange();
      await expect(store.change(toPro)).resolves.toMatchObject({ error: { details: { reason: 'change_running' } } });
      expect(get(store).changeStatus).toBe('changing');
      await first;
      expect(changes).toHaveLength(1);
    });

    it('sends nothing before the subscription is loaded', async () => {
      const { store, changes } = setup();
      const loading = { ok: false, error: { code: 'BILLFN_SUBSCRIPTION_LOADING', retryable: true } };
      await expect(store.change(toPro)).resolves.toMatchObject(loading);
      const refreshed = store.refresh();
      await expect(store.change(toPro)).resolves.toMatchObject(loading);
      await refreshed;
      expect(changes).toEqual([]);
    });

    it.each([
      { name: 'the current price', input: { targetPriceId: 'starter_month' }, error: { code: 'BILLFN_PRICE_NOT_ELIGIBLE', details: { blockedBy: 'current' } } },
      { name: 'a price of another provider', input: { targetPriceId: 'mobile_month' }, error: { code: 'BILLFN_PRICE_NOT_ELIGIBLE', details: { blockedBy: 'provider' } } },
      { name: 'an unknown price', input: { targetPriceId: 'missing' }, error: { code: 'BILLFN_CATALOG_PRICE_NOT_FOUND' } },
      { name: 'a price id the server resolves to another plan', input: { targetPriceId: 'shared', planKey: 'pro' }, error: { code: 'BILLFN_CATALOG_PRICE_NOT_FOUND' } },
      { name: 'an account without a subscription', reply: noAccount, input: toPro, error: { code: 'BILLFN_NOT_FOUND' } },
      {
        name: 'a one-time purchase',
        reply: account(subscription({ metadata: { billfnPriceKind: 'one_time' } })),
        input: toPro,
        error: { code: 'BILLFN_CHANGE_NOT_AVAILABLE', details: { reason: 'one_time_purchase' } }
      }
    ])('refuses $name without a request', async ({ reply, input, error }) => {
      const { store, replies, changes } = context;
      if (reply) replies['/entitlements'] = reply;
      await store.refresh();
      await expect(store.change(input)).resolves.toMatchObject({ ok: false, error });
      expect(get(store)).toMatchObject({ changeStatus: 'failed', change: { error } });
      expect(changes).toEqual([]);
    });

    it('ignores a refresh that a change overtook', async () => {
      const { store, replies } = context;
      const [change, stale] = [deferred(), deferred()];
      replies['/subscriptions/change'] = change.promise;
      const changing = store.change(toPro);
      replies['/entitlements'] = stale.promise;
      const refreshed = store.refresh();
      replies['/entitlements'] = onPro;
      change.resolve(changed());
      await changing;
      stale.resolve(account());
      await refreshed;
      expect(get(store)).toMatchObject({ loading: false, changeStatus: 'succeeded', plan: { planKey: 'pro' } });
    });

    it('gives the host nothing of a change that a reset overtook', async () => {
      const { store, replies } = context;
      const slow = deferred();
      replies['/subscriptions/change'] = slow.promise;
      const changing = store.change(toPro);
      store.reset();
      slow.resolve(needsPayment);
      await expect(changing).resolves.toMatchObject({ ok: false, error: { code: 'BILLFN_CHANGE_RESET' } });
      expect(get(store)).toMatchObject({ loading: false, status: null, billing: null, changeStatus: 'idle', change: null });
    });

    it('gives the host nothing when the account changes during the reload after a change', async () => {
      const { store, replies } = context;
      const slow = deferred();
      replies['/subscriptions/change'] = needsPayment;
      replies['/entitlements'] = slow.promise;
      const reloading = new Promise<void>((resolve) => {
        store.subscribe(({ changeStatus, loading }) => { if (changeStatus === 'requires_action' && loading) resolve(); });
      });
      const changing = store.change(toPro);
      await reloading;
      const other = store.refresh({ subject: { principalId: 'user_b' } });
      slow.resolve(account());
      await expect(changing).resolves.toMatchObject({ ok: false, error: { code: 'BILLFN_CHANGE_RESET' } });
      await other;
      expect(get(store)).toMatchObject({ status: 'active', changeStatus: 'idle', change: null });
    });

    it('sends nothing when a subscriber resets as the change starts', async () => {
      const { store, changes } = context;
      const unsubscribe = store.subscribe(({ changeStatus }) => { if (changeStatus === 'changing') store.reset(); });
      await expect(store.change(toPro)).resolves.toMatchObject({ ok: false, error: { code: 'BILLFN_CHANGE_RESET' } });
      unsubscribe();
      expect(changes).toEqual([]);
    });
  });
});
