import { createBillFnClient } from '@billfn/client';
import { get } from 'svelte/store';
import { beforeEach, describe, expect, it } from 'vitest';
import { createBillFnCheckoutStore } from '../index.js';

const meta = { timestamp: '2026-01-01T00:00:00.000Z' };
const success = <T>(data: T) => ({ ok: true, data, meta });
const failure = (code: string, status: number, details: Record<string, unknown> = {}, message = 'Example failure') => ({
  ok: false, error: { code, message, status, retryable: status >= 500, details }, meta
});
const created = (checkoutSessionId = 'chk_example', status = 'requires_action') => success({
  checkoutSession: { checkoutSessionId, status, checkoutUrl: `https://pay.example.test/${checkoutSessionId}` }
});
const verified = (status: string, entitlement = 'active', checkoutSessionId = 'chk_example', subscription = 'active') => success({
  checkoutSession: { checkoutSessionId, status }, subscription: { id: 'sub_example', status: subscription }, entitlements: { status: entitlement }
});
const purchase = { planKey: 'pro', provider: 'dodo', priceId: 'pro_month' } as const;
const returned = { checkoutSessionId: 'chk_example' };
const openError = { ok: false, error: { code: 'BILLFN_CHECKOUT_NOT_AVAILABLE', status: 409, details: { reason: 'checkout_open' } } };

/** A real client over canned replies; a reply may be a promise, to control when it settles. */
function setup(options?: Parameters<typeof createBillFnCheckoutStore>[1]) {
  const replies = { create: created() as unknown, verify: verified('succeeded') as unknown };
  const requests: { path: string; body: unknown }[] = [];
  const client = createBillFnClient({
    baseUrl: 'https://billing.example.test/billfn',
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname.replace('/billfn', '');
      requests.push({ path, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(await (path === '/checkouts' ? replies.create : replies.verify)));
    }
  });
  return { store: createBillFnCheckoutStore(client, options), replies, requests };
}

function deferred() {
  let resolve!: (reply: unknown) => void;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

describe('BillFn checkout', () => {
  let context: ReturnType<typeof setup>;
  beforeEach(() => { context = setup(); });

  describe('billing contact', () => {
    it('asks for the missing contact before it sends anything, then launches with it', async () => {
      const { store, requests } = setup({ requiredContact: ['email', 'country'] });
      store.setContact({ name: ' Example Name ', email: '  ' });
      await expect(store.launch(purchase)).resolves.toMatchObject({
        ok: false, error: { code: 'BILLFN_CONTACT_REQUIRED', details: { fields: { email: 'missing', country: 'missing' } } }
      });
      expect(requests).toEqual([]);
      expect(get(store)).toMatchObject({ launchStatus: 'contact_required', contactErrors: { email: 'missing', country: 'missing' } });

      store.setContact({ email: 'not-an-email' });
      expect(get(store)).toMatchObject({ launchStatus: 'contact_required', contactErrors: { email: 'invalid', country: 'missing' } });
      store.setContact({ email: 'buyer@example.test', country: 'NL' });
      expect(get(store)).toMatchObject({ launchStatus: 'idle', contactErrors: {} });

      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
      expect(requests).toEqual([{
        path: '/checkouts',
        body: { ...purchase, customer: { email: 'buyer@example.test', name: 'Example Name', billing: { country: 'NL' } } }
      }]);
    });

    it('sends no customer without a contact, so that the server supplies its own', async () => {
      context.store.setContact({ email: ' ', city: '' });
      await context.store.launch(purchase);
      expect(context.requests[0].body).toEqual(purchase);
    });

    it('asks for the country of an entered address', async () => {
      context.store.setContact({ city: 'Example City' });
      await context.store.launch(purchase);
      expect(get(context.store)).toMatchObject({ launchStatus: 'contact_required', contactErrors: { country: 'missing' } });
    });
  });

  describe('contact isolation', () => {
    it('shares no contact between stores, resets or the snapshots a host writes into', async () => {
      const { store, requests } = context;
      const other = setup();
      const write = () => Object.assign(get(store).contact, { email: 'written@example.test' });
      write();
      Object.assign(get(store).contactErrors, { email: 'invalid' });
      for (const { store: clean } of [other, setup()]) {
        expect(get(clean).contact).toEqual({});
        expect(get(clean).contactErrors).toEqual({});
      }

      store.reset();
      expect(get(store).contact).toEqual({});
      expect(get(store).contactErrors).toEqual({});
      write();
      store.reset();
      expect(get(store).contact).toEqual({});

      store.setContact({ name: 'Example Name' });
      write();
      await store.launch(purchase);
      expect(requests[0].body).toEqual({ ...purchase, customer: { name: 'Example Name' } });
    });
  });

  describe('launch', () => {
    it('launches an Apple purchase that has a client action instead of a page', async () => {
      const reply = success({
        checkoutSession: { checkoutSessionId: 'chk_example', status: 'requires_action', clientAction: { type: 'apple-purchase' } }
      });
      context.replies.create = reply;
      await expect(context.store.launch(purchase)).resolves.toEqual(reply);
      expect(get(context.store).launchStatus).toBe('ready');
    });

    it('hands the created checkout to the host', async () => {
      const { store } = context;
      const seen: string[] = [];
      const unsubscribe = store.subscribe((state) => seen.push(state.launchStatus));
      await expect(store.launch(purchase)).resolves.toEqual(created());
      unsubscribe();
      expect(seen).toEqual(['idle', 'launching', 'ready']);
      expect(get(store).checkout).toEqual(created());
    });

    it('creates one checkout for a double click and refuses another while it is open', async () => {
      const { store, requests } = context;
      const first = store.launch(purchase);
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);
      expect(get(store).launchStatus).toBe('launching');
      await expect(first).resolves.toMatchObject({ ok: true });

      await expect(store.launch({ ...purchase, priceId: 'pro_year' })).resolves.toMatchObject(openError);
      expect(get(store)).toMatchObject({ launchStatus: 'duplicate', checkout: created() });
      expect(requests).toHaveLength(1);

      store.reset();
      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
      expect(requests).toHaveLength(2);
    });

    it('refuses a second launch when a host writes into the snapshots', async () => {
      const { store, requests } = context;
      const write = () => Object.assign(get(store), { launchStatus: 'idle', checkout: null });
      const first = store.launch(purchase);
      write();
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);
      await first;
      write();
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);
      expect(get(store)).toMatchObject({ launchStatus: 'duplicate', checkout: created() });
      expect(requests).toHaveLength(1);
    });

    it('keeps a checkout open that the provider still processes', async () => {
      const { store, replies } = context;
      replies.create = success({ checkoutSession: { checkoutSessionId: 'chk_example', status: 'pending' } });
      await expect(store.launch(purchase)).resolves.toEqual(replies.create);
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);
    });

    it.each(['checkout_open', 'subscription_active'])('reports a checkout the server refuses as %s and asks it again', async (reason) => {
      const { store, replies } = context;
      replies.create = failure('BILLFN_CHECKOUT_NOT_AVAILABLE', 409, { reason });
      await expect(store.launch(purchase)).resolves.toEqual(replies.create);
      expect(get(store)).toMatchObject({ launchStatus: 'duplicate', checkout: replies.create });
      replies.create = created();
      await store.launch(purchase);
      expect(get(store).launchStatus).toBe('ready');
    });

    it.each([
      { name: 'an error envelope', reply: failure('BILLFN_PRICE_NOT_ELIGIBLE', 403), code: 'BILLFN_PRICE_NOT_ELIGIBLE' },
      { name: 'a reply without a checkout', reply: success({}), code: 'BILLFN_INVALID_RESPONSE' },
      { name: 'a checkout with nothing to open', reply: success({ checkoutSession: { checkoutSessionId: 'chk_example', status: 'requires_action' } }), code: 'BILLFN_PROVIDER_ERROR' },
      { name: 'a checkout that already failed', reply: created('chk_example', 'failed'), code: 'BILLFN_PROVIDER_ERROR' }
    ])('fails on $name and can launch again', async ({ reply, code }) => {
      const { store, replies } = context;
      replies.create = reply;
      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: false, error: { code } });
      expect(get(store)).toMatchObject({ launchStatus: 'failed', checkout: { error: { code } } });
      replies.create = created();
      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
    });

    it('settles when the request cannot be built', async () => {
      const metadata: Record<string, never> = {};
      Object.assign(metadata, { self: metadata });
      await expect(context.store.launch({ ...purchase, metadata })).resolves.toMatchObject({ ok: false });
      expect(get(context.store).launchStatus).toBe('failed');
    });

    it('gives the host no checkout that a reset overtook', async () => {
      const { store, replies } = context;
      const slow = deferred();
      replies.create = slow.promise;
      store.setContact({ email: 'buyer@example.test' });
      const launched = store.launch(purchase);
      store.reset();
      slow.resolve(created());
      await expect(launched).resolves.toMatchObject({ ok: false, error: { code: 'BILLFN_CHECKOUT_RESET' } });
      expect(get(store)).toMatchObject({ contact: {}, launchStatus: 'idle', checkout: null });
    });

    /** Runs the action once, inside the state change to `launching`. */
    const whenLaunching = (action: () => void) => {
      let done = false;
      context.store.subscribe(({ launchStatus }) => {
        if (done || launchStatus !== 'launching') return;
        done = true;
        action();
      });
    };

    it('sends the contact it checked when a subscriber clears the form during the launch', async () => {
      const { store, requests } = context;
      store.setContact({ email: 'buyer@example.test' });
      whenLaunching(() => store.setContact({ email: 'not-an-email' }));
      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
      expect(requests[0].body).toEqual({ ...purchase, customer: { email: 'buyer@example.test' } });
      expect(get(store).contact).toEqual({ email: 'not-an-email' });
    });

    it('sends nothing when a subscriber resets during the launch', async () => {
      const { store, requests } = context;
      whenLaunching(() => store.reset());
      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: false, error: { code: 'BILLFN_CHECKOUT_RESET' } });
      expect(requests).toEqual([]);
      expect(get(store)).toMatchObject({ launchStatus: 'idle', checkout: null });
    });
  });

  describe('return', () => {
    it.each([
      { name: 'a paid checkout', reply: verified('succeeded'), status: 'succeeded' },
      { name: 'a checkout the customer has not paid', reply: verified('requires_action'), status: 'pending' },
      { name: 'a payment the provider still processes', reply: failure('BILLFN_CONFLICT', 409, { checkoutStatus: 'pending' }), status: 'pending' },
      { name: 'an expired checkout', reply: verified('expired', 'inactive'), status: 'stale' },
      { name: 'an unknown checkout', reply: failure('BILLFN_NOT_FOUND', 404, {}, 'Checkout session not found'), status: 'stale' },
      { name: 'a plan gone from the catalog', reply: failure('BILLFN_NOT_FOUND', 404, {}, 'Plan not found: pro'), status: 'unverified' },
      { name: 'an Apple answer without transactions', reply: failure('BILLFN_NOT_FOUND', 404, {}, 'Apple history response did not contain any transactions'), status: 'unverified' },
      { name: 'an Apple subscription that has expired', reply: verified('failed', 'inactive', 'chk_example', 'expired'), status: 'stale' },
      { name: 'an old checkout whose purchase has ended', reply: verified('succeeded', 'inactive'), status: 'stale' },
      { name: 'a failed payment', reply: verified('failed', 'inactive'), status: 'failed' },
      { name: 'a checkout of another account', reply: failure('BILLFN_CONFLICT', 409), status: 'unverified' },
      { name: 'an unreachable provider', reply: failure('BILLFN_PROVIDER_ERROR', 502), status: 'unverified' }
    ])('reports $name as $status', async ({ reply, status }) => {
      const { store, replies, requests } = context;
      replies.verify = reply;
      const input = { ...returned, payload: { payment_id: 'pay_example' } };
      const verification = store.verifyReturn(input);
      expect(get(store).returnStatus).toBe('verifying');
      await expect(verification).resolves.toEqual(reply);
      expect(requests).toEqual([{ path: '/checkouts/verify', body: input }]);
      expect(get(store)).toMatchObject({ returnStatus: status, verification: reply });
    });

    it('reports a reply without a checkout as unverified', async () => {
      context.replies.verify = success({});
      await context.store.verifyReturn(returned);
      expect(get(context.store)).toMatchObject({
        returnStatus: 'unverified', verification: { ok: false, error: { code: 'BILLFN_INVALID_RESPONSE' } }
      });
    });

    it('allows a new checkout only after the return settles', async () => {
      const { store, replies, requests } = context;
      for (const reply of [verified('pending'), failure('BILLFN_PROVIDER_ERROR', 502)]) {
        replies.verify = reply;
        await store.verifyReturn(returned);
        await expect(store.launch(purchase)).resolves.toMatchObject(openError);
        expect(get(store).launchStatus).toBe('duplicate');
      }
      replies.verify = verified('failed', 'inactive');
      await store.verifyReturn(returned);
      expect(get(store)).toMatchObject({ returnStatus: 'failed', launchStatus: 'idle', checkout: null });

      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
      expect(get(store)).toMatchObject({ launchStatus: 'ready', returnStatus: 'idle', verification: null });
      expect(requests.filter(({ path }) => path === '/checkouts')).toHaveLength(1);
    });

    it('keeps an open checkout when another one settles', async () => {
      const { store, replies } = context;
      await store.launch(purchase);
      replies.verify = verified('succeeded', 'active', 'chk_older');
      await store.verifyReturn({ checkoutSessionId: 'chk_older' });
      expect(get(store)).toMatchObject({ returnStatus: 'succeeded', launchStatus: 'ready', checkout: created() });
      replies.verify = verified('succeeded');
      await store.verifyReturn(returned);
      expect(get(store)).toMatchObject({ returnStatus: 'succeeded', launchStatus: 'idle', checkout: null });
    });

    it('ignores an overtaken verification and one that a reset overtook', async () => {
      const { store, replies } = context;
      const slow = deferred();
      replies.verify = slow.promise;
      const overtaken = store.verifyReturn(returned);
      replies.verify = verified('succeeded');
      await store.verifyReturn(returned);
      slow.resolve(verified('pending'));
      await expect(overtaken).resolves.toMatchObject({ ok: true });
      expect(get(store).returnStatus).toBe('succeeded');

      const late = store.verifyReturn(returned);
      store.reset();
      await late;
      expect(get(store)).toMatchObject({ returnStatus: 'idle', verification: null });
    });

    it.each([
      { name: 'pending', reply: verified('pending') },
      { name: 'unverified', reply: failure('BILLFN_PROVIDER_ERROR', 502) }
    ])('keeps a $name return blocking when another checkout settles', async ({ reply }) => {
      const { store, replies } = context;
      replies.verify = reply;
      await store.verifyReturn(returned);
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);
      replies.verify = verified('failed', 'inactive', 'chk_other');
      await store.verifyReturn({ checkoutSessionId: 'chk_other' });
      expect(get(store)).toMatchObject({ returnStatus: 'failed', launchStatus: 'duplicate' });
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);

      replies.verify = verified('failed', 'inactive');
      await store.verifyReturn(returned);
      expect(get(store)).toMatchObject({ launchStatus: 'idle', checkout: null });
      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
    });

    it('closes the open checkout that settles while another return still blocks', async () => {
      const { store, replies } = context;
      await store.launch(purchase);
      replies.verify = verified('pending', 'inactive', 'chk_older');
      await store.verifyReturn({ checkoutSessionId: 'chk_older' });
      replies.verify = verified('succeeded');
      await store.verifyReturn(returned);
      expect(get(store)).toMatchObject({ launchStatus: 'idle', checkout: null });
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);
    });

    it('stops blocking when an overtaken verification settles', async () => {
      const { store, replies } = context;
      const slow = deferred();
      replies.verify = slow.promise;
      const overtaken = store.verifyReturn(returned);
      replies.verify = verified('succeeded', 'active', 'chk_other');
      await store.verifyReturn({ checkoutSessionId: 'chk_other' });
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);
      slow.resolve(verified('failed', 'inactive'));
      await overtaken;
      expect(get(store).returnStatus).toBe('succeeded');
      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
    });

    it.each([
      { name: 'pending', reply: verified('pending') },
      { name: 'unverified', reply: failure('BILLFN_PROVIDER_ERROR', 502) }
    ])('keeps blocking when an earlier check settles before a later one of the same checkout ends $name', async ({ reply }) => {
      for (const launchedHere of [false, true]) {
        const { store, replies, requests } = setup();
        if (launchedHere) await store.launch(purchase);
        const sent = () => requests.filter(({ path }) => path === '/checkouts').length;
        const before = sent();
        const [earlier, later] = [deferred(), deferred()];
        replies.verify = earlier.promise;
        const first = store.verifyReturn(returned);
        replies.verify = later.promise;
        const second = store.verifyReturn(returned);
        earlier.resolve(verified('failed', 'inactive'));
        await first;
        expect(get(store).returnStatus).toBe('verifying');
        await expect(store.launch(purchase)).resolves.toMatchObject(openError);

        later.resolve(reply);
        await second;
        await expect(store.launch(purchase)).resolves.toMatchObject(openError);
        expect(sent()).toBe(before);

        replies.verify = verified('failed', 'inactive');
        await store.verifyReturn(returned);
        await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
      }
    });

    it('releases the open checkout that settles after a check of another one overtook it', async () => {
      const { store, replies } = context;
      await store.launch(purchase);
      const slow = deferred();
      replies.verify = slow.promise;
      const overtaken = store.verifyReturn(returned);
      const other = verified('succeeded', 'active', 'chk_other');
      replies.verify = other;
      await store.verifyReturn({ checkoutSessionId: 'chk_other' });
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);

      slow.resolve(verified('failed', 'inactive'));
      await overtaken;
      expect(get(store)).toMatchObject({ launchStatus: 'idle', checkout: null, returnStatus: 'succeeded', verification: other });
      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
    });

    it('sends nothing when a subscriber resets during the verification', async () => {
      const { store, requests } = context;
      store.subscribe(({ returnStatus }) => { if (returnStatus === 'verifying') store.reset(); });
      await expect(store.verifyReturn(returned)).resolves.toMatchObject({ ok: false, error: { code: 'BILLFN_CHECKOUT_RESET' } });
      expect(requests).toEqual([]);
      expect(get(store)).toMatchObject({ returnStatus: 'idle', verification: null });
    });

    it('forgets unsettled returns on a reset, and lets no older reply settle a later one', async () => {
      const { store, replies } = context;
      const slow = deferred();
      replies.verify = slow.promise;
      const old = store.verifyReturn(returned);
      store.reset();
      await expect(store.launch(purchase)).resolves.toMatchObject({ ok: true });
      store.reset();
      replies.verify = verified('pending');
      await store.verifyReturn(returned);
      slow.resolve(verified('succeeded'));
      await old;
      await expect(store.launch(purchase)).resolves.toMatchObject(openError);
    });
  });
});
