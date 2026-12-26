import { createBillFnClient } from '@billfn/client';
import type { BillFnPriceDefinition } from '@billfn/core';
import { get } from 'svelte/store';
import { describe, expect, it } from 'vitest';
import { createBillFnPlanSelectionStore } from '../index.js';

const meta = { timestamp: '2026-01-01T00:00:00.000Z' };

function price(priceId: string, overrides: Partial<BillFnPriceDefinition> = {}): BillFnPriceDefinition {
  return {
    priceId, provider: 'dodo', providerProductId: `product_${priceId}`, currency: 'USD', amount: 900,
    kind: 'subscription', interval: 'month', ...overrides
  };
}

function plan(planKey: string, prices: BillFnPriceDefinition[]) {
  return { productKey: 'example', planKey, displayName: planKey, features: {}, limits: {}, prices };
}

const catalog = {
  plans: [
    plan('free', []),
    plan('starter', [price('starter_month')]),
    plan('pro', [price('pro_intro', { eligibility: 'first-purchase' }), price('pro_month')]),
    plan('mobile', [price('mobile_month', { provider: 'apple' })]),
    plan('launch', [price('launch_month', { eligibility: 'first-purchase' })])
  ]
};

const success = <T>(data: T) => ({ ok: true, data, meta });
const failure = (code: string, status: number) => ({
  ok: false, error: { code, message: 'Example failure', status, retryable: status >= 500 }, meta
});
const noAccount = success({ entitlements: null, subscription: null, grants: [] });

function subscribed(planKey: string, status = 'active', provider = 'dodo') {
  return success({
    entitlements: { planKey, status, features: {}, limits: {} },
    subscription: { id: 'sub_example', planKey, priceId: `${planKey}_month`, provider, status: 'active' },
    grants: []
  });
}

/** A real client over canned replies; a reply may be a promise, to control when it settles. */
function setup(replies: { catalog?: unknown; entitlements?: unknown } = {}, options?: Parameters<typeof createBillFnPlanSelectionStore>[1]) {
  const current = { catalog: success(catalog) as unknown, entitlements: noAccount as unknown, ...replies };
  const requests: string[] = [];
  const client = createBillFnClient({
    baseUrl: 'https://billing.example.test/billfn',
    fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(`${url.pathname.replace('/billfn', '')}${url.search}`);
      const body = await (url.pathname.endsWith('/catalog') ? current.catalog : current.entitlements);
      return new Response(JSON.stringify(body));
    }
  });
  const store = createBillFnPlanSelectionStore(client, options);
  const selectablePrices = () => get(store).plans
    .flatMap((option) => option.prices.filter((entry) => entry.selectable).map((entry) => entry.price.priceId));
  return { store, current, requests, selectablePrices };
}

describe('BillFn plan selection', () => {
  it('makes eligible catalog plans selectable and ineligible ones not', async () => {
    const { store, selectablePrices } = setup({}, { provider: 'dodo' });
    await expect(store.refresh()).resolves.toMatchObject({ ok: true, data: { length: 5 } });

    expect(get(store).plans.map((option) => [option.plan.planKey, option.selectable])).toEqual([
      ['free', false], ['starter', true], ['pro', true], ['mobile', false], ['launch', false]
    ]);
    expect(selectablePrices()).toEqual(['starter_month', 'pro_month']);

    expect(store.select('pro_month')).toMatchObject({
      ok: true, data: { plan: { planKey: 'pro' }, price: { priceId: 'pro_month' } }, meta: { timestamp: expect.any(String) }
    });
    expect(store.select('launch_month')).toMatchObject({
      ok: false,
      error: { code: 'BILLFN_PRICE_NOT_ELIGIBLE', status: 403, retryable: false, details: { blockedBy: 'restricted' } }
    });
    expect(store.select('mobile_month')).toMatchObject({ ok: false, error: { details: { blockedBy: 'provider' } } });
    expect(store.select('missing')).toMatchObject({ ok: false, error: { code: 'BILLFN_CATALOG_PRICE_NOT_FOUND', status: 404 } });
    expect(get(store).selected?.price.priceId).toBe('pro_month');
    store.clear();
    expect(get(store).selected).toBeNull();
  });

  it('offers a tagged price only when the host approves it', async () => {
    const { store, selectablePrices } = setup({}, { isPriceEligible: (_price, { planKey }) => planKey === 'launch' });
    await store.refresh();
    expect(selectablePrices()).toEqual(['starter_month', 'pro_month', 'mobile_month', 'launch_month']);
  });

  it('settles the refresh and restricts a tagged price when the host check throws', async () => {
    const { store, selectablePrices } = setup({}, { isPriceEligible: () => { throw new Error('Example host failure'); } });
    await expect(store.refresh()).resolves.toMatchObject({ ok: true });
    expect(get(store).loading).toBe(false);
    expect(selectablePrices()).toEqual(['starter_month', 'pro_month', 'mobile_month']);
    expect(store.select('launch_month')).toMatchObject({ ok: false, error: { details: { blockedBy: 'restricted' } } });
  });

  it('selects the offered price when providers share a price id', async () => {
    const shared = success({
      plans: [plan('mobile', [price('month', { provider: 'apple' })]), plan('web', [price('month')])]
    });
    const web = { plan: { planKey: 'web' }, price: { provider: 'dodo' } };

    const offered = setup({ catalog: shared }, { provider: 'dodo' }).store;
    await offered.refresh();
    expect(offered.select('month')).toMatchObject({ ok: true, data: web });

    const { store } = setup({ catalog: shared });
    await store.refresh();
    expect(store.select('month', 'dodo')).toMatchObject({ ok: true, data: web });
    await store.refresh();
    expect(get(store).selected).toMatchObject(web);
    expect(store.select('month', 'stripe')).toMatchObject({ ok: false, error: { code: 'BILLFN_CATALOG_PRICE_NOT_FOUND' } });
  });

  it('tells plans that share a provider and price id apart', async () => {
    const starter = plan('starter', [price('month')]);
    const { store, current } = setup({ catalog: success({ plans: [starter, plan('pro', [price('month')])] }) });
    const pro = { plan: { planKey: 'pro' }, price: { priceId: 'month' } };
    await store.refresh();
    expect(store.select('month', 'dodo', 'pro')).toMatchObject({ ok: true, data: pro });
    await store.refresh();
    expect(get(store).selected).toMatchObject(pro);
    expect(store.select('month', 'dodo', 'missing')).toMatchObject({ ok: false, error: { code: 'BILLFN_CATALOG_PRICE_NOT_FOUND' } });

    const account = subscribed('starter');
    current.entitlements = success({ ...account.data, subscription: { ...account.data.subscription, priceId: 'month' } });
    await store.refresh();
    expect(get(store).plans.map((option) => option.prices[0])).toMatchObject([
      { selectable: false, blockedBy: 'current' }, { selectable: true }
    ]);
    expect(get(store).selected).toMatchObject(pro);

    current.catalog = success({ plans: [starter] });
    current.entitlements = noAccount;
    await store.refresh();
    expect(get(store)).toMatchObject({ plans: [{ selectable: true }], selected: null });
  });

  it.each([
    { name: 'a catalog without plans', replies: { catalog: success({}) } },
    { name: 'a catalog without data', replies: { catalog: success(null) } },
    { name: 'a plan without prices', replies: { catalog: success({ plans: [{ planKey: 'starter' }] }) } },
    { name: 'entitlements without data', replies: { entitlements: success(null) } }
  ])('settles the refresh with an error envelope for $name', async ({ replies }) => {
    const { store, selectablePrices } = setup(replies);
    const invalid = { ok: false, error: { code: 'BILLFN_INVALID_RESPONSE', status: 500, retryable: false } };
    await expect(store.refresh()).resolves.toMatchObject(invalid);
    expect(get(store).loading).toBe(false);
    expect(selectablePrices()).toEqual([]);
    expect(store.select('pro_month')).toMatchObject(invalid);
  });

  it.each([
    { name: 'its own provider only, without the current price', reply: subscribed('starter'), current: ['starter'], selectable: ['pro_month'] },
    { name: 'nothing from another provider', reply: subscribed('mobile', 'active', 'apple'), current: ['mobile'], selectable: [] },
    { name: 'no current plan while entitlements are inactive', reply: subscribed('starter', 'inactive'), current: [], selectable: ['pro_month'] },
    {
      name: 'every price of a plan held through a grant',
      reply: success({ entitlements: { planKey: 'pro', status: 'active' }, subscription: null, grants: [] }),
      current: ['pro'],
      selectable: ['starter_month', 'pro_month', 'mobile_month']
    }
  ])('offers a subscribed account $name', async ({ reply, current, selectable }) => {
    const { store, selectablePrices } = setup({ entitlements: reply });
    await store.refresh();
    expect(get(store).plans.filter((option) => option.current).map((option) => option.plan.planKey)).toEqual(current);
    expect(selectablePrices()).toEqual(selectable);
  });

  it.each([
    { name: 'a lifetime purchase', priceId: 'mobile_lifetime', selectable: ['mobile_month', 'web_lifetime'] },
    {
      name: 'a lifetime purchase whose price left the catalog', priceId: 'retired', kind: 'one_time',
      selectable: ['mobile_month', 'mobile_lifetime', 'web_lifetime']
    },
    { name: 'a subscription', priceId: 'mobile_month', selectable: ['mobile_lifetime'] },
    {
      name: 'a subscription recorded before its price became a lifetime one', priceId: 'mobile_lifetime', kind: 'subscription',
      selectable: ['mobile_month']
    },
    { name: 'a purchase of an unknown kind', priceId: 'retired', selectable: ['mobile_month', 'mobile_lifetime'] },
    {
      name: 'an older lifetime purchase without a recorded kind whose price left the catalog', priceId: 'retired',
      renewal: { autoRenew: false }, selectable: ['mobile_month', 'mobile_lifetime', 'web_lifetime']
    },
    {
      name: 'an older renewing subscription whose price left the catalog', priceId: 'retired',
      renewal: { autoRenew: true }, selectable: ['mobile_month', 'mobile_lifetime']
    },
    {
      name: 'an older canceled subscription whose price left the catalog and whose period has not ended', priceId: 'retired',
      renewal: { autoRenew: false, currentPeriodEnd: '2026-02-01T00:00:00.000Z' }, selectable: ['mobile_month', 'mobile_lifetime']
    }
  ])('offers the right providers to the holder of $name', async ({ priceId, kind, renewal, selectable }) => {
    const lifetime = { kind: 'one_time', interval: 'lifetime' } as const;
    const account = subscribed('mobile', 'active', 'apple');
    const { store, selectablePrices } = setup({
      catalog: success({
        plans: [
          plan('mobile', [price('mobile_month', { provider: 'apple' }), price('mobile_lifetime', { provider: 'apple', ...lifetime })]),
          plan('web', [price('web_lifetime', lifetime)])
        ]
      }),
      entitlements: success({
        ...account.data,
        subscription: { ...account.data.subscription, ...renewal, priceId, metadata: kind && { billfnPriceKind: kind } }
      })
    });
    await store.refresh();
    expect(selectablePrices()).toEqual(selectable);
  });

  it('reloads the catalog and entitlements on refresh and drops a selection that is no longer selectable', async () => {
    const { store, current, requests } = setup();
    await store.refresh({ subject: { principalId: 'user & 1', tenantId: undefined } });
    expect(requests).toEqual(['/catalog', '/entitlements?principalId=user+%26+1']);
    store.select('pro_month');

    current.catalog = success({ plans: [plan('pro', [price('pro_month', { amount: 1200 })])] });
    await store.refresh();
    expect(requests.slice(2)).toEqual(['/catalog', '/entitlements']);
    expect(get(store).plans).toHaveLength(1);
    expect(get(store).selected?.price.amount).toBe(1200);

    current.entitlements = subscribed('pro');
    await store.refresh();
    expect(get(store)).toMatchObject({ selected: null, plans: [{ current: true, selectable: false }] });
  });

  it('keeps the settled state while loading and ignores an overtaken refresh', async () => {
    const { store, current } = setup();
    const seen: boolean[] = [];
    const unsubscribe = store.subscribe((state) => seen.push(state.loading));
    await store.refresh();
    expect(seen).toEqual([false, true, false]);

    let settleSlow!: (reply: unknown) => void;
    current.entitlements = new Promise((resolve) => { settleSlow = resolve; });
    const slow = store.refresh();
    expect(get(store)).toMatchObject({ loading: true, plans: { length: 5 } });
    current.entitlements = subscribed('starter');
    await store.refresh();
    settleSlow(subscribed('pro'));
    await slow;
    expect(get(store).loading).toBe(false);
    expect(get(store).plans.find((option) => option.current)?.plan.planKey).toBe('starter');
    unsubscribe();
  });

  describe('while a refresh is pending', () => {
    const first = { subject: { principalId: 'user_1', tenantId: 'tenant_1' } };
    const second = { subject: { principalId: 'user_2', tenantId: 'tenant_1' } };
    const pendingError = { ok: false, error: { code: 'BILLFN_PLANS_LOADING', status: 409, retryable: true } };

    /** Settles a refresh for the first account and selects a price, then holds back the next catalog replies. */
    async function setupPending() {
      const context = setup();
      await context.store.refresh(first);
      expect(context.store.select('starter_month')).toMatchObject({ ok: true });
      let settle!: () => void;
      context.current.catalog = new Promise((resolve) => { settle = () => resolve(success(catalog)); });
      return { ...context, settle };
    }

    it('refuses to select for a newly subscribed account until its plans load', async () => {
      const { store, current, settle } = await setupPending();
      current.entitlements = subscribed('pro');
      const switched = store.refresh(second);
      expect(store.select('pro_month')).toMatchObject(pendingError);
      expect(get(store)).toMatchObject({ loading: true, plans: { length: 5 }, selected: { price: { priceId: 'starter_month' } } });

      settle();
      await switched;
      expect(store.select('pro_month')).toMatchObject({ ok: false, error: { details: { blockedBy: 'current' } } });
      expect(store.select('starter_month')).toMatchObject({ ok: true });
    });

    it('refuses to select across signing out and back in', async () => {
      const { store, current, settle } = await setupPending();
      const signedOut = store.refresh({ signedOut: true });
      expect(store.select('pro_month')).toMatchObject(pendingError);
      settle();
      await signedOut;
      expect(store.select('pro_month')).toMatchObject({ ok: true });

      current.entitlements = subscribed('pro');
      const signedIn = store.refresh(first);
      expect(store.select('pro_month')).toMatchObject(pendingError);
      await signedIn;
      expect(get(store).selected).toBeNull();
    });

    it('stays refused when an overtaken switch settles first', async () => {
      const { store, current, settle } = await setupPending();
      const overtaken = store.refresh(second);
      let settleLatest!: () => void;
      current.catalog = new Promise((resolve) => { settleLatest = () => resolve(success(catalog)); });
      const latest = store.refresh({ signedOut: true });
      settle();
      await overtaken;
      expect(store.select('pro_month')).toMatchObject(pendingError);
      settleLatest();
      await latest;
      expect(store.select('pro_month')).toMatchObject({ ok: true });
    });

    it('still selects for the same account, whatever order its fields are in', async () => {
      const { store, settle } = await setupPending();
      const same = store.refresh({ subject: { actorId: undefined, tenantId: 'tenant_1', principalId: 'user_1' } });
      expect(store.select('pro_month')).toMatchObject({ ok: true });
      settle();
      await same;
      expect(get(store).selected?.price.priceId).toBe('pro_month');
    });

    it('refuses to select while a refresh without a subject is pending', async () => {
      const { store, current } = setup();
      await store.refresh();
      store.select('starter_month');
      let settle!: (reply: unknown) => void;
      current.catalog = new Promise((resolve) => { settle = resolve; });
      current.entitlements = subscribed('pro');
      const reloaded = store.refresh();
      expect(store.select('pro_month')).toMatchObject(pendingError);
      settle(success(catalog));
      await reloaded;
      expect(store.select('pro_month')).toMatchObject({ ok: false, error: { details: { blockedBy: 'current' } } });
      expect(get(store).selected).toMatchObject({ price: { priceId: 'starter_month' } });
    });
  });

  it('keeps error envelopes and selects nothing while the account is unknown', async () => {
    const { store, current, selectablePrices } = setup();
    await store.refresh();
    store.select('pro_month');

    current.entitlements = failure('BILLFN_PROVIDER_ERROR', 503);
    await expect(store.refresh()).resolves.toEqual(current.entitlements);
    expect(get(store)).toMatchObject({ catalog: { ok: true }, entitlements: current.entitlements, selected: null });
    expect(get(store).plans).toHaveLength(5);
    expect(selectablePrices()).toEqual([]);
    expect(store.select('pro_month')).toEqual(current.entitlements);

    current.catalog = failure('BILLFN_INTERNAL_ERROR', 500);
    await expect(store.refresh()).resolves.toEqual(current.catalog);
    expect(get(store)).toMatchObject({ loading: false, catalog: current.catalog, plans: [] });
    expect(store.select('pro_month')).toEqual(current.catalog);
  });

  it('loads only the catalog for a signed-out visitor', async () => {
    const { store, requests, selectablePrices } = setup();
    await store.refresh({ signedOut: true });
    expect(requests).toEqual(['/catalog']);
    expect(get(store).entitlements).toBeNull();
    expect(selectablePrices()).toEqual(['starter_month', 'pro_month', 'mobile_month']);
  });
});
