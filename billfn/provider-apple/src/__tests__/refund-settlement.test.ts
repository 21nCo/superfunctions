import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { createBillFn, type BillFnPriceDefinition, type BillFnRefund } from '@billfn/core';
import { createAppleProvider } from '../index.js';

// BF-06: an Apple REFUND notification settles the refund BillFn recorded when Apple left it to the customer.

function encodePayload(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

interface SubscribedOptions {
  /** Answers Advanced Commerce revokes; without it Apple refunds through its own support flow. */
  revoke?: () => Promise<Response>;
  advancedCommerceToken?: () => Promise<string>;
  oneTime?: boolean;
  clock?: { current: number };
  retirePrice?: boolean;
  /** Wraps `fetchSubscription` the way a host that logs the configured price would. */
  wrapFetchSubscription?: boolean;
  /** The first charge's purchase date; defaults to a day before the test runs. */
  purchasedAt?: number;
}

async function subscribed(options: SubscribedOptions = {}) {
  let appAccountToken = '';
  const live: { status: number; appAccountToken?: string; transactionId?: string; expiresDate?: number; purchaseDate?: number; chargeRevoked?: boolean; seats?: number; beforeAnswer?: () => Promise<void>;
    /** Each charge's own transaction record, by transaction ID: whether StoreKit shows it wholly revoked. */
    chargeRecords?: Record<string, { revoked: boolean; purchaseDate: number }> } = { status: 1 };
  const storedExpiresDate = Date.now() + 29 * DAY_MS;
  // One fixed purchase date for the environment, so a read never depends on when it runs.
  const purchasedAt = options.purchasedAt ?? Date.now() - DAY_MS;
  const transaction = () => ({
    originalTransactionId: 'orig_refund',
    transactionId: 'txn_refund',
    productId: 'apple.pro.month',
    appAccountToken,
    purchaseDate: purchasedAt,
    ...(options.oneTime ? {} : { expiresDate: storedExpiresDate })
  });
  const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
    const path = new URL(String(url)).pathname;
    if (options.revoke && path === '/advancedCommerce/v1/subscription/revoke/txn_refund') {
      return options.revoke();
    }
    if (options.oneTime && path === '/inApps/v2/history/orig_refund') {
      return Response.json({ signedTransactions: [encodePayload(transaction())] });
    }
    if ((options.oneTime || live.chargeRevoked) && path === '/inApps/v1/transactions/txn_refund') {
      return Response.json({
        signedTransactionInfo: encodePayload({
          ...transaction(),
          revocationDate: live.status === 5 || live.chargeRevoked ? Date.now() : undefined,
          ...(live.seats ? { quantity: 3, multiSeatInfo: { revokedSeatQuantity: live.seats, priceTiers: [] } } : {})
        })
      });
    }
    const chargeRecord = path.startsWith('/inApps/v1/transactions/') ? live.chargeRecords?.[path.slice('/inApps/v1/transactions/'.length)] : undefined;
    if (chargeRecord) {
      return Response.json({
        signedTransactionInfo: encodePayload({
          ...transaction(),
          transactionId: path.slice('/inApps/v1/transactions/'.length),
          purchaseDate: chargeRecord.purchaseDate,
          expiresDate: chargeRecord.purchaseDate + 30 * DAY_MS,
          ...(chargeRecord.revoked ? { revocationDate: chargeRecord.purchaseDate + DAY_MS } : {})
        })
      });
    }
    if (!options.oneTime && path === '/inApps/v1/subscriptions/orig_refund') {
      await live.beforeAnswer?.();
      return Response.json({
        data: [
          {
            lastTransactions: [
              {
                status: live.status,
                signedTransactionInfo: encodePayload({
                  ...transaction(),
                  appAccountToken: live.appAccountToken ?? appAccountToken,
                  transactionId: live.transactionId ?? 'txn_refund',
                  ...(live.expiresDate ? { expiresDate: live.expiresDate } : {}),
                  ...(live.purchaseDate ? { purchaseDate: live.purchaseDate } : {})
                }),
                signedRenewalInfo: encodePayload({ autoRenewStatus: 1 })
              }
            ]
          }
        ]
      });
    }
    return Response.json({ errorCode: 4040010, errorMessage: 'Transaction id not found.' }, { status: 404 });
  }) as unknown as typeof fetch;
  let notification: Record<string, unknown> = {};
  const db = memoryAdapter({ debug: false });
  const prices: BillFnPriceDefinition[] = [{
    priceId: 'price_apple_pro_month',
    provider: 'apple',
    providerProductId: 'apple.pro.month',
    currency: 'USD',
    amount: 1200,
    kind: options.oneTime ? 'one_time' : 'subscription',
    interval: options.oneTime ? 'lifetime' : 'month'
  }];
  const apple = createAppleProvider({
    fetch: fetchMock,
    tokenProvider: async () => 'test-storekit-token',
    notificationVerifier: async () => notification,
    ...(options.revoke
      ? {
          advancedCommerce: {
            enabled: true,
            ...(options.advancedCommerceToken ? { tokenProvider: options.advancedCommerceToken } : {})
          }
        }
      : {})
  });
  if (options.wrapFetchSubscription) {
    const fetchSubscription = apple.fetchSubscription.bind(apple);
    apple.fetchSubscription = (input) => {
      void input.price.priceId;
      return fetchSubscription(input);
    };
  }
  const billfn = createBillFn({
    db,
    now: options.clock ? () => new Date(options.clock!.current) : undefined,
    catalog: {
      plans: [
        {
          productKey: 'nucleus',
          planKey: 'pro',
          displayName: 'Pro',
          features: {},
          limits: {},
          prices
        }
      ]
    },
    providers: {
      apple
    }
  });
  const subject = { principalId: 'apple_user' };
  const created = await billfn.createCheckout({ subject, planKey: 'pro', provider: 'apple', interval: options.oneTime ? 'lifetime' : 'month' });
  if (!created.ok) {
    throw new Error('expected a checkout');
  }
  appAccountToken = String(created.data.checkoutSession.clientAction?.metadata?.appAccountToken);
  const verified = await billfn.verifyCheckout({
    subject,
    checkoutSessionId: created.data.checkoutSession.checkoutSessionId,
    payload: { originalTransactionId: 'orig_refund' }
  });
  if (!verified.ok) {
    throw new Error('expected a verified subscription');
  }
  /**
   * Delivers a notification for the subscription's transaction, or for `transactionId` when given; `revocationPercentage`
   * (milliunits) marks a partial refund.
   */
  const deliver = async (
    notificationUUID: string,
    notificationType: string,
    transactionId?: string,
    revocationPercentage?: unknown,
    /** Further signed transaction fields, and the notification subtype. */
    extra: { subtype?: unknown; fields?: Record<string, unknown>; signedDate?: number; status?: number } = {}
  ) => {
    notification = {
      notificationUUID,
      notificationType,
      ...('subtype' in extra ? { subtype: extra.subtype } : {}),
      signedDate: extra.signedDate ?? Date.now(),
      data: {
        status: extra.status,
        environment: 'Production',
        signedTransactionInfo: encodePayload({
          ...transaction(),
          ...(transactionId ? { transactionId } : {}),
          revocationDate: Date.now(),
          revocationReason: 0,
          ...(revocationPercentage === undefined ? {} : { revocationPercentage }),
          ...extra.fields
        }),
        signedRenewalInfo: encodePayload({ autoRenewStatus: 0 })
      }
    };
    return billfn.handleWebhook({ provider: 'apple', headers: new Headers(), rawBody: JSON.stringify({ signedPayload: 'signed' }) });
  };
  const refunds = () => db.findMany<BillFnRefund>({ model: 'refunds', where: [], namespace: 'billfn' });
  const revokes = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).includes('/subscription/revoke/')).length;
  if (options.retirePrice) prices.length = 0;
  return { billfn, db, subject, deliver, refunds, revokes, verified: verified.data, live };
}

/** Marks the subscription as inside a committed mutation window that started at `startedAt`. */
async function openMutationWindow(env: Awaited<ReturnType<typeof subscribed>>, startedAt: number, eventAt?: number) {
  const { id, metadata } = env.verified.subscription;
  const where = [{ field: 'id', operator: 'eq' as const, value: id }];
  await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: { metadata: {
    ...metadata,
    billfnProviderMutationStartedAt: new Date(startedAt).toISOString(),
    ...(eventAt ? { billfnProviderEventOccurredAt: new Date(eventAt).toISOString() } : {})
  } } });
  return where;
}

describe('Apple refund settlement', () => {

  it.each([false, true])('reconciles a verified renewal or a partial refund inside a mutation window (price retired: %s)', async (retirePrice) => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock, retirePrice });
    const { billingAccountId } = env.verified.subscription;
    const startedAt = clock.current;
    clock.current += 3000;
    const where = await openMutationWindow(env, startedAt, startedAt + 2000);
    if (retirePrice) {
      env.live.status = 5;
      await env.deliver('notif_partial', 'REFUND', undefined, 40_000, { signedDate: startedAt + 1000 });
      expect(await env.billfn.recomputeEntitlements(billingAccountId)).toMatchObject({ status: 'inactive' });
    } else {
      env.live.transactionId = 'txn_new_renewal';
      await env.deliver('notif_new_renewal', 'DID_RENEW', 'txn_new_renewal', undefined, {
        signedDate: startedAt + 1000, status: 1, fields: { revocationDate: undefined }
      });
      expect(await env.db.findOne({ model: 'subscriptions', namespace: 'billfn', where }))
        .toMatchObject({ status: 'active', providerChargeId: 'txn_new_renewal' });
    }
  });

  it.each([false, true])('revokes access for a refund of a renewal BillFn has not linked yet (price retired: %s)', async (retirePrice) => {
    const env = await subscribed({ retirePrice });
    const accountId = env.verified.subscription.billingAccountId;
    env.live.status = 5;
    env.live.transactionId = 'txn_new_renewal';

    expect((await env.deliver('notif_new_refund', 'REFUND', 'txn_new_renewal', undefined, { status: 5 })).ok).toBe(true);
    expect(await env.billfn.recomputeEntitlements(accountId)).toMatchObject({ status: 'inactive' });
  });

  it('finishes a confirmed refund of an unlinked renewal on redelivery after the snapshot write failed', async () => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock });
    const signedDate = clock.current + 1000;
    clock.current += 5000; // the read starts after the notice was signed
    env.live.status = 5;
    env.live.transactionId = 'txn_new_renewal';
    const updateMany = env.db.updateMany.bind(env.db);
    const spy = vi.spyOn(env.db, 'updateMany').mockImplementation(async (params) => {
      if (params.model === 'entitlementSnapshots') throw new Error('test snapshot failure');
      return updateMany(params);
    });

    await expect(env.deliver('notif_new_refund', 'REFUND', 'txn_new_renewal', undefined, { status: 5, signedDate })).rejects.toBeDefined();
    spy.mockRestore();
    expect((await env.deliver('notif_new_refund', 'REFUND', 'txn_new_renewal', undefined, { status: 5, signedDate })).ok).toBe(true);
    expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
  });

  it('finishes the snapshot on redelivery after a refund read saved the revocation of the stored charge', async () => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock });
    const signedDate = clock.current + 1000;
    clock.current += 5000; // the read starts after the notice was signed
    env.live.status = 5;
    const updateMany = env.db.updateMany.bind(env.db);
    const spy = vi.spyOn(env.db, 'updateMany').mockImplementation(async (params) => {
      if (params.model === 'entitlementSnapshots') throw new Error('test snapshot failure');
      return updateMany(params);
    });
    const deliver = () => env.deliver('notif_old_refund', 'REFUND', 'txn_previous', undefined, { status: 5, signedDate });

    await expect(deliver()).rejects.toBeDefined();
    spy.mockRestore();
    expect((await deliver()).ok).toBe(true);
    expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
  });

  it('acknowledges a retired-price refund of a charge that is no longer current', async () => {
    const env = await subscribed({ retirePrice: true });
    env.live.transactionId = 'txn_current';

    expect((await env.deliver('notif_old_refund', 'REFUND', 'txn_old', undefined, { status: 5 })).ok).toBe(true);
    expect(await env.billfn.recomputeEntitlements(env.verified.subscription.billingAccountId)).toMatchObject({ status: 'active' });
  });

  it('applies a renewal a read finds with a later period when no notice names its charge', async () => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock });
    const where = await openMutationWindow(env, clock.current);
    env.live.transactionId = 'txn_new_renewal';
    env.live.expiresDate = Date.now() + 60 * DAY_MS;

    expect((await env.billfn.syncSubscription({ subject: env.subject })).ok).toBe(true);
    expect(await env.db.findOne({ model: 'subscriptions', namespace: 'billfn', where }))
      .toMatchObject({ status: 'active', providerChargeId: 'txn_new_renewal' });
  });

  it('revokes access for a refund of the original transaction on a row with no stored charge', async () => {
    const env = await subscribed();
    const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
    await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: { providerChargeId: null } });
    env.live.status = 5;
    env.live.transactionId = 'orig_refund';

    expect((await env.deliver('notif_original_refund', 'REFUND', 'orig_refund', undefined, { status: 5 })).ok).toBe(true);
    expect(await env.billfn.recomputeEntitlements(env.verified.subscription.billingAccountId)).toMatchObject({ status: 'inactive' });
  });

  it('settles a sync whose read confirms the original transaction as revoked on a row with no stored charge', async () => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock });
    const where = await openMutationWindow(env, clock.current);
    await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: { providerChargeId: null } });
    clock.current += 3000;
    env.live.status = 5;
    env.live.transactionId = 'orig_refund';

    expect((await env.billfn.syncSubscription({ subject: env.subject })).ok).toBe(true);
    expect(await env.db.findOne({ model: 'subscriptions', namespace: 'billfn', where })).toMatchObject({ status: 'canceled', providerChargeId: 'orig_refund' });
  });

  it('leaves a refunded old charge unpinned on a row with no stored charge when StoreKit shows another charge current', async () => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock });
    const where = await openMutationWindow(env, clock.current, clock.current + 2000);
    await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: { providerChargeId: null } });
    clock.current += 3000;
    env.live.status = 1;
    env.live.transactionId = 'txn_current';
    await env.deliver('notif_old_refund', 'REFUND', 'txn_old', undefined, { signedDate: clock.current - 2500 }).catch(() => null);
    expect(await env.db.findOne({ model: 'subscriptions', namespace: 'billfn', where })).toMatchObject({ providerChargeId: expect.not.stringMatching(/^txn_old$/) });
  });

  it('retries a retired-price refund whose read cannot confirm the charge when a mutation window opened after the notice was matched', async () => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock, retirePrice: true });
    const { id, metadata } = env.verified.subscription;
    const where = [{ field: 'id', operator: 'eq' as const, value: id }];
    env.live.transactionId = 'txn_current';
    const findOne = env.db.findOne.bind(env.db);
    let opened = false;
    const spy = vi.spyOn(env.db, 'findOne').mockImplementation(async (params: any) => {
      const byId = params.model === 'subscriptions' && params.where?.some((w: any) => w.field === 'id' && w.value === id);
      if (byId && !opened) {
        opened = true;
        await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: { metadata: {
          ...metadata, billfnProviderMutationStartedAt: new Date(clock.current).toISOString()
        } } });
      }
      return findOne(params);
    });
    clock.current += 3000;
    await expect(env.deliver('notif_new_refund', 'REFUND', 'txn_new_renewal', undefined, { status: 5, signedDate: clock.current - 1000 })).rejects.toBeDefined();
    spy.mockRestore();
  });

  it('retries a retired-price refund whose read cannot confirm the charge when a mutation window opens while StoreKit is read', async () => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock, retirePrice: true });
    env.live.transactionId = 'txn_current';
    env.live.beforeAnswer = async () => {
      env.live.beforeAnswer = undefined;
      await openMutationWindow(env, clock.current);
    };
    clock.current += 3000;
    await expect(env.deliver('notif_new_refund', 'REFUND', 'txn_new_renewal', undefined, { status: 5, signedDate: clock.current - 1000 })).rejects.toBeDefined();
  });

  it('reads a retired-price subscription without calling a host wrapper of the configured-price read', async () => {
    const env = await subscribed({ retirePrice: true, wrapFetchSubscription: true });
    env.live.status = 5;
    env.live.chargeRevoked = true;
    expect((await env.billfn.syncSubscription({ subject: env.subject })).ok).toBe(true);
    expect(await env.billfn.recomputeEntitlements(env.verified.subscription.billingAccountId)).toMatchObject({ status: 'inactive' });
  });

  it('revokes access for a refund of a renewal on a row with no stored charge', async () => {
    const env = await subscribed();
    const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
    await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: { providerChargeId: null } });
    env.live.status = 5;
    env.live.transactionId = 'txn_new_renewal';

    expect((await env.deliver('notif_renewal_refund', 'REFUND', 'txn_new_renewal', undefined, { status: 5 })).ok).toBe(true);
    expect(await env.billfn.recomputeEntitlements(env.verified.subscription.billingAccountId)).toMatchObject({ status: 'inactive' });
  });

  it('does not let a skipped retired-price notice pin the charge it names', async () => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock, retirePrice: true });
    const where = await openMutationWindow(env, clock.current, clock.current + 5000);
    await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: { providerChargeId: null } });
    clock.current += 6000;
    // An older signed notice for a renewal the row never stored is skipped as out of order.
    await env.deliver('notif_old_renewal', 'DID_RENEW', 'txn_unlinked', undefined, {
      status: 1, signedDate: clock.current - 60_000, fields: { revocationDate: undefined }
    }).catch(() => null);
    expect(await env.db.findOne({ model: 'subscriptions', namespace: 'billfn', where })).toMatchObject({ providerChargeId: null });
  });

  it.each([[false, 'REFUND'], [true, 'REFUND'], [true, 'DID_CHANGE_RENEWAL_PREF']] as const)(
    'revokes only the current Apple charge (price retired: %s, notification: %s)', async (retirePrice, type) => {
    const env = await subscribed({ retirePrice });
    const accountId = env.verified.subscription.billingAccountId;

    expect((await env.deliver('notif_prior_charge', type, 'txn_previous', undefined, { status: 5 })).ok).toBe(true);
    expect(await env.billfn.recomputeEntitlements(accountId)).toMatchObject({ status: 'active' });

    expect((await env.deliver('notif_current_charge', type, undefined, undefined, { status: 5 })).ok).toBe(true);
    expect(await env.billfn.recomputeEntitlements(accountId)).toMatchObject({ status: 'inactive' });
  });

  it.each([
    [5, false], [1, false], [5, true]
  ] as const)('retries a configured window refund on charge drift (StoreKit status %s, during write: %s)', async (status, rebind) => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock });
    const { id, metadata, billingAccountId } = env.verified.subscription;
    const startedAt = clock.current;
    clock.current += 3000;
    const where = [{ field: 'id', operator: 'eq' as const, value: id }];
    await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: { metadata: {
      ...metadata,
      billfnProviderMutationStartedAt: new Date(startedAt).toISOString(),
      billfnProviderEventOccurredAt: new Date(startedAt + 2000).toISOString()
    } } });
    const deliver = () => env.deliver('notif_window_refund', 'REFUND', undefined, undefined, { signedDate: startedAt + 1000 });
    env.live.status = status;
    if (rebind) {
      const updateMany = env.db.updateMany.bind(env.db);
      const spy = vi.spyOn(env.db, 'updateMany').mockImplementation(async (params) => {
        if (params.model === 'subscriptions' && params.data.status === 'canceled') {
          spy.mockRestore();
          await updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: {
            providerChargeId: 'txn_replacement', updatedAt: new Date(clock.current).toISOString()
          } });
        }
        return updateMany(params);
      });
    } else {
      env.live.transactionId = 'txn_previous';
    }

    await expect(deliver()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    const stored = () => env.db.findOne({ model: 'subscriptions', namespace: 'billfn', where });
    expect(await stored()).toMatchObject({ status: 'active', providerChargeId: rebind ? 'txn_replacement' : 'txn_refund' });
    expect(await env.billfn.recomputeEntitlements(billingAccountId)).toMatchObject({ status: 'active' });

    if (rebind) return;
    env.live.status = 5;
    env.live.transactionId = undefined;
    expect((await deliver()).ok).toBe(true);
    expect(await stored()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_refund' });
    expect(await env.billfn.recomputeEntitlements(billingAccountId)).toMatchObject({ status: 'inactive' });
  });

  it('uses the linked StoreKit record after price retirement and still validates its account token', async () => {
    const env = await subscribed({ retirePrice: true });
    env.live.status = 5;
    const request = { subject: env.subject, subscriptionId: env.verified.subscription.id };
    env.live.appAccountToken = 'test-another-account';
    await expect(env.billfn.syncSubscription(request)).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });

    env.live.appAccountToken = undefined;
    env.live.transactionId = 'txn_later';
    await expect(env.billfn.syncSubscription(request)).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });

    env.live.transactionId = undefined;
    expect(await env.billfn.syncSubscription(request)).toMatchObject({
      ok: true, data: { subscription: { status: 'canceled', providerChargeId: 'txn_refund' }, entitlements: { status: 'inactive' } }
    });

    env.live.status = 1;
    expect(await env.billfn.syncSubscription(request)).toMatchObject({
      ok: true, data: { subscription: { status: 'canceled' }, entitlements: { status: 'inactive' } }
    });
  });

  it.each([[false, 3], [true, 3], [false, 1]] as const)('reads the exact Apple lifetime charge (legacy: %s, refunded seats: %s)', async (legacy, seats) => {
    const env = await subscribed({ oneTime: true, retirePrice: true });
    env.live.status = 5;
    env.live.seats = seats;
    const { id, billingAccountId } = env.verified.subscription;
    if (legacy) {
      await env.db.updateMany({ model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: id }], data: { metadata: {} }, namespace: 'billfn' });
    }
    const response = await env.billfn.syncSubscription({ subject: env.subject, subscriptionId: id });
    expect(response).toMatchObject({
      ok: true, data: { subscription: { status: seats === 3 ? 'canceled' : 'active' }, entitlements: { status: seats === 3 ? 'inactive' : 'active' } }
    });
    const current = await env.billfn.getEntitlements(env.subject);
    const recomputed = await env.billfn.recomputeEntitlements(billingAccountId);
    expect(response.ok && response.data.entitlements?.expiresAt).toBeUndefined();
    expect(current.ok && current.data.entitlements?.expiresAt).toBeUndefined();
    expect(recomputed?.expiresAt).toBeUndefined();
  });

  it.each([1, 5])('allows a delayed refund of the current charge after reading another charge with status %s', async (status) => {
    const clock = { current: Date.now() };
    const env = await subscribed({ clock, retirePrice: true });
    const { id, billingAccountId } = env.verified.subscription;
    const signedDate = clock.current + 1000;
    clock.current += 2000;
    env.live.status = status;
    env.live.transactionId = 'txn_later';
    await expect(env.billfn.syncSubscription({ subject: env.subject, subscriptionId: id }))
      .rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    clock.current += 1000;
    expect((await env.deliver('notif_delayed_current_refund', 'REFUND', undefined, undefined, { signedDate })).ok).toBe(true);
    expect(await env.billfn.recomputeEntitlements(billingAccountId)).toMatchObject({ status: 'inactive' });
  });

  it('syncs the bound refund even when StoreKit reports a later active renewal', async () => {
    const env = await subscribed({ retirePrice: true });
    env.live.transactionId = 'txn_later';
    env.live.chargeRevoked = true;
    const { id, billingAccountId } = env.verified.subscription;
    expect(await env.billfn.syncSubscription({ subject: env.subject, subscriptionId: id })).toMatchObject({
      ok: true, data: { subscription: { status: 'canceled', providerChargeId: 'txn_refund' }, entitlements: { status: 'inactive' } }
    });
    expect(await env.billfn.recomputeEntitlements(billingAccountId)).toMatchObject({ status: 'inactive' });
  });

  it.each([1, 3])('retains access for remaining seats when Apple revokes %s of 3', async (revokedSeatQuantity) => {
    const env = await subscribed({ retirePrice: true });
    await env.deliver('notif_seat_revoke', 'REFUND', undefined, undefined, {
      subtype: 'SEATS', fields: { quantity: 3, multiSeatInfo: { revokedSeatQuantity, priceTiers: [] } }
    });
    const expected = { status: revokedSeatQuantity === 1 ? 'active' : 'inactive' };
    expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: expected } });
    expect(await env.billfn.recomputeEntitlements(env.verified.subscription.billingAccountId)).toMatchObject(expected);
  });

  it.each([[2, 'expired'], [3, 'paused']] as const)('applies a subscription status %s reported on a later charge', async (status, expected) => {
    const env = await subscribed({ retirePrice: true });
    env.live.status = status;
    env.live.transactionId = 'txn_later';
    const { id, billingAccountId } = env.verified.subscription;
    expect(await env.billfn.syncSubscription({ subject: env.subject, subscriptionId: id })).toMatchObject({
      ok: true, data: { subscription: { status: expected, providerChargeId: 'txn_refund' }, entitlements: { status: 'inactive' } }
    });
    expect(await env.billfn.recomputeEntitlements(billingAccountId)).toMatchObject({ status: 'inactive' });
  });

  describe('stale StoreKit reads after a signed refund', () => {
    // Fixed dates: first charge A, renewal B (refunded), and a later renewal C.
    const PERIOD_A = Date.parse('2026-10-01T00:00:00.000Z');
    const PERIOD_B = Date.parse('2026-11-01T00:00:00.000Z');
    const PERIOD_C = Date.parse('2026-12-01T00:00:00.000Z');
    const period = (start: number) => ({ purchaseDate: start, expiresDate: start + 30 * DAY_MS });

    /** A row that holds refunded renewal B, which replaced the first charge (`txn_refund`, or `orig_refund` with `firstCharge`). */
    async function refundedRenewal(options: { firstCharge?: boolean } = {}) {
      const clock = { current: Date.parse('2026-11-10T00:00:00.000Z') };
      const env = await subscribed({ clock, purchasedAt: PERIOD_A });
      const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
      const row = () => env.db.findOne<Record<string, unknown>>({ model: 'subscriptions', namespace: 'billfn', where });
      const chargeA = options.firstCharge ? 'orig_refund' : 'txn_refund';
      if (options.firstCharge) {
        await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: { providerChargeId: chargeA } });
      }
      const storeKit = (transactionId: string, start: number, status: number) => {
        Object.assign(env.live, { transactionId, status, ...period(start) });
      };
      storeKit('txn_b', PERIOD_B, 1);
      clock.current += 1000;
      expect((await env.deliver('notif_renew_b', 'DID_RENEW', 'txn_b', undefined, {
        status: 1, signedDate: clock.current, fields: { revocationDate: undefined, ...period(PERIOD_B) }
      })).ok).toBe(true);
      storeKit('txn_b', PERIOD_B, 5);
      clock.current += 1000;
      expect((await env.deliver('notif_refund_b', 'REFUND', 'txn_b', undefined, { status: 5, signedDate: clock.current, fields: period(PERIOD_B) })).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      clock.current += 1000;
      const refundA = { status: 5, signedDate: clock.current, fields: period(PERIOD_A) };
      clock.current += 1000;
      const deliverRefundA = () => env.deliver('notif_refund_a', 'REFUND', chargeA, undefined, refundA);
      return { env, row, chargeA, storeKit, deliverRefundA };
    }

    async function expectRefusedThenApplied(setup: Awaited<ReturnType<typeof refundedRenewal>>) {
      const { env, row, storeKit, deliverRefundA } = setup;
      await expect(deliverRefundA()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
      const receipt = await env.db.findOne<{ processedAt?: string | null }>({
        model: 'webhookReceipts', namespace: 'billfn', where: [{ field: 'providerEventId', operator: 'eq', value: 'notif_refund_a' }]
      });
      expect(receipt).not.toBeNull();
      expect(receipt?.processedAt ?? null).toBeNull();

      // StoreKit catches up and shows a later period start: the same notice now applies.
      storeKit('txn_c', PERIOD_C, 1);
      expect((await deliverRefundA()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_c' });
    }

    it('scenario A: refuses a read that still shows a replaced charge active with its older period', async () => {
      const setup = await refundedRenewal();
      setup.storeKit(setup.chargeA, PERIOD_A, 1);
      await expectRefusedThenApplied(setup);
    });

    it('scenario B: refuses a read that still shows the first charge, the subscription reference, active', async () => {
      const setup = await refundedRenewal({ firstCharge: true });
      setup.storeKit(setup.chargeA, PERIOD_A, 1);
      await expectRefusedThenApplied(setup);
    });

    it('scenario C: refuses a read that still shows the stored, refunded charge active with the same period', async () => {
      const setup = await refundedRenewal();
      setup.storeKit('txn_b', PERIOD_B, 1);
      // The charge's own transaction shows the refund; only the subscription status lags.
      setup.env.live.chargeRecords = { txn_b: { revoked: true, purchaseDate: PERIOD_B } };
      await expectRefusedThenApplied(setup);
    });

    it('refuses a stale read triggered by a partial refund of an older charge on a fully refunded row', async () => {
      const setup = await refundedRenewal();
      setup.storeKit('txn_b', PERIOD_B, 1);
      setup.env.live.chargeRecords = { txn_b: { revoked: true, purchaseDate: PERIOD_B } };
      await expect(setup.env.deliver('notif_partial_a', 'REFUND', 'txn_refund', 40_000, { status: 1, signedDate: Date.parse('2026-11-10T00:00:10.000Z'), fields: period(PERIOD_A) }))
        .rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      expect(await setup.row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
    });

    it('refuses a read that still shows an unlinked refunded renewal active with its own later period', async () => {
      const clock = { current: Date.parse('2026-11-10T00:00:00.000Z') };
      const env = await subscribed({ clock, purchasedAt: PERIOD_A });
      const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
      Object.assign(env.live, { transactionId: 'txn_b', status: 1, ...period(PERIOD_B) });
      clock.current += 1000;

      await expect(env.deliver('notif_refund_b', 'REFUND', 'txn_b', undefined, { status: 5, signedDate: clock.current, fields: period(PERIOD_B) }))
        .rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      expect(await env.db.findOne({ model: 'subscriptions', namespace: 'billfn', where })).toMatchObject({ providerChargeId: 'txn_refund' });
      env.live.status = 5;
      expect((await env.deliver('notif_refund_b', 'REFUND', 'txn_b', undefined, { status: 5, signedDate: clock.current, fields: period(PERIOD_B) })).ok).toBe(true);
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
    });

    it('applies a confirmed refund of an unlinked renewal when that same renewal binds while StoreKit is read', async () => {
      const clock = { current: Date.parse('2026-11-10T00:00:00.000Z') };
      const env = await subscribed({ clock, purchasedAt: PERIOD_A });
      const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
      const row = () => env.db.findOne<Record<string, unknown>>({ model: 'subscriptions', namespace: 'billfn', where });
      const signedDate = clock.current + 1000;
      clock.current += 3000;
      Object.assign(env.live, { transactionId: 'txn_b', status: 5, ...period(PERIOD_B) });
      env.live.beforeAnswer = async () => {
        env.live.beforeAnswer = undefined;
        const current = await row();
        await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: {
          providerChargeId: 'txn_b', status: 'active', currentPeriodStart: new Date(PERIOD_B).toISOString(),
          updatedAt: new Date(clock.current + 1).toISOString(),
          metadata: { ...(current?.metadata as Record<string, unknown>), billfnProviderEventOccurredAt: new Date(signedDate - 500).toISOString() }
        } });
      };

      expect((await env.deliver('notif_refund_b', 'REFUND', 'txn_b', undefined, { status: 5, signedDate, fields: period(PERIOD_B) })).ok).toBe(true);
      expect(env.live.beforeAnswer).toBeUndefined();
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
    });

    it('retries a confirmed refund of an unlinked renewal when an earlier renewal binds during the read, then applies it', async () => {
      const clock = { current: Date.parse('2026-11-10T00:00:00.000Z') };
      const env = await subscribed({ clock, purchasedAt: PERIOD_A });
      const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
      const row = () => env.db.findOne<Record<string, unknown>>({ model: 'subscriptions', namespace: 'billfn', where });
      const signedDate = clock.current + 1000;
      clock.current += 3000;
      Object.assign(env.live, { transactionId: 'txn_d', status: 5, ...period(PERIOD_C) });
      env.live.beforeAnswer = async () => {
        env.live.beforeAnswer = undefined;
        // The earlier renewal txn_c binds while StoreKit is read, signed before the refund of txn_d.
        const current = await row();
        await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: {
          providerChargeId: 'txn_c', status: 'active', currentPeriodStart: new Date(PERIOD_B).toISOString(),
          updatedAt: new Date(clock.current + 1).toISOString(),
          metadata: { ...(current?.metadata as Record<string, unknown>), billfnProviderEventOccurredAt: new Date(signedDate - 500).toISOString() }
        } });
      };
      const deliver = () => env.deliver('notif_refund_d', 'REFUND', 'txn_d', undefined, { status: 5, signedDate, fields: period(PERIOD_C) });

      // A window-read failure, which a queued delivery retries instead of dead-lettering.
      await expect(deliver()).rejects.toMatchObject({ message: expect.stringContaining('committed mutation window failed: Another charge was bound') });
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_c' });
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_d' });
    });

    it('refuses a read that shows a replaced charge canceled with its older period while a newer renewal is bound', async () => {
      const clock = { current: Date.parse('2026-11-10T00:00:00.000Z') };
      const env = await subscribed({ clock, purchasedAt: PERIOD_A });
      const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
      const row = () => env.db.findOne<Record<string, unknown>>({ model: 'subscriptions', namespace: 'billfn', where });
      Object.assign(env.live, { transactionId: 'txn_b', status: 1, ...period(PERIOD_B) });
      clock.current += 1000;
      expect((await env.deliver('notif_renew_b', 'DID_RENEW', 'txn_b', undefined, {
        status: 1, signedDate: clock.current, fields: { revocationDate: undefined, ...period(PERIOD_B) }
      })).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
      clock.current += 1000;
      const signedDate = clock.current;
      clock.current += 1000;
      // StoreKit lags and returns the replaced first charge, canceled by its refund, from the earlier period.
      Object.assign(env.live, { transactionId: 'txn_refund', status: 5, ...period(PERIOD_A) });
      const deliver = () => env.deliver('notif_refund_a', 'REFUND', 'txn_refund', undefined, { status: 5, signedDate, fields: period(PERIOD_A) });

      await expect(deliver()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });

      // StoreKit catches up and shows renewal B: the notice settles and B keeps its access.
      Object.assign(env.live, { transactionId: 'txn_b', status: 1, ...period(PERIOD_B) });
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
    });

    it('refuses a read of an unrecorded earlier renewal shown canceled on a row first verified at a later renewal', async () => {
      const clock = { current: Date.parse('2026-12-10T00:00:00.000Z') };
      // First verified at renewal C, so the earlier renewal txn_b was never recorded on the row.
      const env = await subscribed({ clock, purchasedAt: PERIOD_C });
      const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
      const row = () => env.db.findOne<Record<string, unknown>>({ model: 'subscriptions', namespace: 'billfn', where });
      clock.current += 1000;
      const signedDate = clock.current;
      clock.current += 1000;
      // StoreKit lags and returns txn_b, canceled by its refund, from its earlier period.
      Object.assign(env.live, { transactionId: 'txn_b', status: 5, ...period(PERIOD_B) });
      const deliver = () => env.deliver('notif_refund_b', 'REFUND', 'txn_b', undefined, { status: 5, signedDate, fields: period(PERIOD_B) });

      await expect(deliver()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_refund' });
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });

      // StoreKit catches up and shows the current renewal: the notice settles and it keeps its access.
      Object.assign(env.live, { transactionId: 'txn_refund', status: 1, ...period(PERIOD_C) });
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_refund' });
    });

    it('never restores access a concurrent write removed while StoreKit was read: the notice is retried, then applies', async () => {
      const clock = { current: Date.parse('2026-11-10T00:00:00.000Z') };
      const env = await subscribed({ clock, purchasedAt: PERIOD_A });
      const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
      const row = () => env.db.findOne<Record<string, unknown>>({ model: 'subscriptions', namespace: 'billfn', where });
      const signedDate = clock.current + 1000;
      clock.current += 3000;
      env.live.beforeAnswer = async () => {
        env.live.beforeAnswer = undefined;
        const current = await row();
        await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: {
          status: 'canceled', updatedAt: new Date(clock.current + 1).toISOString(),
          metadata: { ...(current?.metadata as Record<string, unknown>), billfnProviderEventOccurredAt: new Date(signedDate - 500).toISOString() }
        } });
      };
      const deliver = () => env.deliver('notif_refund_x', 'REFUND', 'txn_unlinked', undefined, { status: 5, signedDate, fields: period(PERIOD_B) });

      await expect(deliver()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      expect(env.live.beforeAnswer).toBeUndefined();
      const receipt = await env.db.findOne<{ processedAt?: string | null }>({
        model: 'webhookReceipts', namespace: 'billfn', where: [{ field: 'providerEventId', operator: 'eq', value: 'notif_refund_x' }]
      });
      expect(receipt).not.toBeNull();
      expect(receipt?.processedAt ?? null).toBeNull();
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_refund' });

      // StoreKit now shows the refunded renewal: the redelivered notice applies it.
      Object.assign(env.live, { transactionId: 'txn_unlinked', status: 5, ...period(PERIOD_B) });
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_unlinked' });
    });

    /** Writes `data` to the row while StoreKit is read, as an event signed at `eventAt` would. */
    function writeDuringRead(env: Awaited<ReturnType<typeof subscribed>>, eventAt: number, data: Record<string, unknown>) {
      const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
      env.live.beforeAnswer = async () => {
        env.live.beforeAnswer = undefined;
        const current = await env.db.findOne<Record<string, unknown>>({ model: 'subscriptions', namespace: 'billfn', where });
        await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: {
          ...data, updatedAt: new Date(Date.parse(String(current?.updatedAt)) + 1).toISOString(),
          metadata: { ...(current?.metadata as Record<string, unknown>), billfnProviderEventOccurredAt: new Date(eventAt).toISOString() }
        } });
      };
    }

    async function expectUnprocessed(env: Awaited<ReturnType<typeof subscribed>>, providerEventId: string) {
      const receipt = await env.db.findOne<{ processedAt?: string | null }>({
        model: 'webhookReceipts', namespace: 'billfn', where: [{ field: 'providerEventId', operator: 'eq', value: providerEventId }]
      });
      expect(receipt).not.toBeNull();
      expect(receipt?.processedAt ?? null).toBeNull();
    }

    it('never undoes access restored while a refund of an older charge was read: the notice is retried, then settles', async () => {
      const { env, row, chargeA, storeKit, deliverRefundA } = await refundedRenewal();
      const entitled = () => env.billfn.getEntitlements(env.subject);
      // StoreKit lags and shows the older charge canceled; REFUND_REVERSED restores renewal B before the read is written.
      storeKit(chargeA, PERIOD_A, 5);
      writeDuringRead(env, Date.parse('2026-11-10T00:00:02.500Z'), { status: 'active', canceledAt: null });

      await expect(deliverRefundA()).rejects.toMatchObject({ message: expect.stringContaining('Access was restored while the provider was read') });
      expect(env.live.beforeAnswer).toBeUndefined();
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
      await expectUnprocessed(env, 'notif_refund_a');

      // The retry judges the same lagging answer against the restored row and refuses it.
      await expect(deliverRefundA()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });

      storeKit('txn_b', PERIOD_B, 1);
      expect((await deliverRefundA()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
      expect(await entitled()).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });
    });

    /** A row on the first charge, and a refund of renewal B that BillFn never linked. */
    async function unlinkedRefund(options: { retirePrice?: boolean } = {}) {
      const clock = { current: Date.parse('2026-11-10T00:00:00.000Z') };
      const env = await subscribed({ clock, purchasedAt: PERIOD_A, ...options });
      const where = [{ field: 'id', operator: 'eq' as const, value: env.verified.subscription.id }];
      const row = () => env.db.findOne<Record<string, unknown>>({ model: 'subscriptions', namespace: 'billfn', where });
      const signedDate = clock.current + 1000;
      clock.current += 3000;
      const deliver = () => env.deliver('notif_refund_b', 'REFUND', 'txn_b', undefined, { status: 5, signedDate, fields: period(PERIOD_B) });
      return { env, row, signedDate, deliver };
    }

    it('reads StoreKit again for a refund retry when a newer cancellation of another charge landed during the first read', async () => {
      const { env, row, signedDate, deliver } = await unlinkedRefund();
      writeDuringRead(env, signedDate + 500, { status: 'canceled' });

      await expect(deliver()).rejects.toMatchObject({ message: expect.stringContaining('Access was removed while the provider was read') });
      expect(env.live.beforeAnswer).toBeUndefined();
      // The newer cancellation does not settle the retry: StoreKit still shows the first charge active, so it is refused.
      await expect(deliver()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      await expectUnprocessed(env, 'notif_refund_b');
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_refund' });

      Object.assign(env.live, { transactionId: 'txn_b', status: 5, ...period(PERIOD_B) });
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
    });

    it.each([
      ['the bound charge canceled', 'txn_refund', PERIOD_A], ['a third charge from before that renewal revoked', 'txn_mid', PERIOD_B - DAY_MS]
    ])('retries a refund of an unlinked renewal, older than the row state, while StoreKit answers %s', async (_case, charge, start) => {
      const { env, row, signedDate, deliver } = await unlinkedRefund();
      writeDuringRead(env, signedDate + 500, { status: 'canceled' });
      await expect(deliver()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      const before = await row();

      Object.assign(env.live, { transactionId: charge, status: 5, ...period(start) });
      await expect(deliver()).rejects.toMatchObject({ message: expect.stringContaining('answered another charge than the one the notice names') });
      await expectUnprocessed(env, 'notif_refund_b');
      expect(await row()).toEqual(before);

      Object.assign(env.live, { transactionId: 'txn_b', status: 5, ...period(PERIOD_B) });
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
    });

    it.each([['revoked', 5], ['active', 1]])('settles a refund of an unlinked renewal, older than the row state, once StoreKit answers a later charge %s', async (_case, status) => {
      const { env, row, signedDate, deliver } = await unlinkedRefund();
      writeDuringRead(env, signedDate + 500, { status: 'canceled' });
      await expect(deliver()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      const before = await row();

      Object.assign(env.live, { transactionId: 'txn_c', status, ...period(PERIOD_C) });
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toEqual(before);
    });

    it('settles a refund of an unlinked renewal on a retired price whose bound charge StoreKit confirms revoked', async () => {
      const { env, row, signedDate, deliver } = await unlinkedRefund({ retirePrice: true });
      writeDuringRead(env, signedDate + 500, { status: 'canceled' });
      await expect(deliver()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      const before = await row();

      // StoreKit shows the renewal revoked, but a retired price is read by its bound charge once that is revoked too.
      Object.assign(env.live, { transactionId: 'txn_b', status: 5, ...period(PERIOD_B) });
      env.live.chargeRecords = { txn_refund: { revoked: true, purchaseDate: PERIOD_A } };
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toEqual(before);
    });

    it('settles a refund signed before the open mutation window of a retired price when StoreKit answers a later charge', async () => {
      const { env, row, signedDate, deliver } = await unlinkedRefund({ retirePrice: true });
      await openMutationWindow(env, signedDate + 200, signedDate + 700);
      const before = await row();
      Object.assign(env.live, { transactionId: 'txn_c', status: 5, ...period(PERIOD_C) });

      expect((await deliver()).ok).toBe(true);
      expect(await row()).toEqual(before);
    });

    it('orders a reversal of a refunded renewal by its refund when that was signed before a mutation window on the charge it replaced', async () => {
      const { env, row, signedDate, deliver } = await unlinkedRefund();
      await openMutationWindow(env, signedDate + 200, signedDate + 700);
      Object.assign(env.live, { transactionId: 'txn_b', status: 5, ...period(PERIOD_B) });
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      expect((await row())?.metadata).not.toHaveProperty('billfnProviderMutationStartedAt');
      const activate = (id: string, type: string, charge: string, start: number, signedAt: number) =>
        env.deliver(id, type, charge, undefined, { status: 1, signedDate: signedAt, fields: { revocationDate: undefined, ...period(start) } });

      // An event on the replaced charge from before the read does not restore access; the renewal's own reversal does.
      expect((await activate('notif_renew_a', 'DID_RENEW', 'txn_refund', PERIOD_A, signedDate + 900)).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      expect((await activate('notif_reversed_b', 'REFUND_REVERSED', 'txn_b', PERIOD_B, signedDate + 1000)).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
    });

    it('applies a refund of a later renewal after a late refund of a replaced charge read that renewal as active', async () => {
      const { env, row, chargeA, storeKit } = await refundedRenewal();
      const before = await row();
      storeKit('txn_c', PERIOD_C, 1);
      expect((await env.deliver('notif_refund_a', 'REFUND', chargeA, undefined, {
        status: 5, signedDate: Date.parse('2026-11-10T00:00:01.500Z'), fields: period(PERIOD_A)
      })).ok).toBe(true);
      expect(await row()).toEqual(before);

      // The renewal's refund was signed before that read, while StoreKit still showed the renewal active.
      storeKit('txn_c', PERIOD_C, 5);
      expect((await env.deliver('notif_refund_c', 'REFUND', 'txn_c', undefined, {
        status: 5, signedDate: Date.parse('2026-11-10T00:00:02.800Z'), fields: period(PERIOD_C)
      })).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_c' });
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
    });

    it.each(['canceled', 'active'])('applies a confirmed refund of an unlinked renewal over a newer event that left another charge %s during the read', async (status) => {
      const { env, row, signedDate, deliver } = await unlinkedRefund();
      Object.assign(env.live, { transactionId: 'txn_b', status: 5, ...period(PERIOD_B) });
      writeDuringRead(env, signedDate + 500, { status });

      expect((await deliver()).ok).toBe(true);
      expect(env.live.beforeAnswer).toBeUndefined();
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
    });

    it('orders a reversal of a refunded renewal by the refund, not by the newer event on the charge it replaced', async () => {
      const { env, row, signedDate, deliver } = await unlinkedRefund();
      Object.assign(env.live, { transactionId: 'txn_b', status: 5, ...period(PERIOD_B) });
      writeDuringRead(env, signedDate + 500, { status: 'canceled' });
      expect((await deliver()).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      const activate = (id: string, type: string, charge: string, start: number, signedAt: number) =>
        env.deliver(id, type, charge, undefined, { status: 1, signedDate: signedAt, fields: { revocationDate: undefined, ...period(start) } });

      // Older than the refund, or on the replaced charge and older than its newer event: neither restores access.
      expect((await activate('notif_renew_b', 'DID_RENEW', 'txn_b', PERIOD_B, signedDate - 100)).ok).toBe(true);
      expect((await activate('notif_renew_a', 'DID_RENEW', 'txn_refund', PERIOD_A, signedDate + 200)).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });

      // Apple reversed the refund before the other charge's event was signed.
      expect((await activate('notif_reversed_b', 'REFUND_REVERSED', 'txn_b', PERIOD_B, signedDate + 250)).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });

      // The refund is older than its reversal, so a later copy of it does not take access away again.
      expect((await env.deliver('notif_refund_b_copy', 'REFUND', 'txn_b', undefined, { status: 5, signedDate, fields: period(PERIOD_B) })).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
    });

    it.each([
      ['signed before', -1500, PERIOD_A], ['signed after', 0, PERIOD_A], ['with the same period, signed before', -1500, PERIOD_B]
    ])('keeps a refunded renewal bound when StoreKit confirms the refund of the charge it replaced (%s)', async (_case, offset, start) => {
      const { env, row, chargeA, storeKit } = await refundedRenewal();
      const before = await row();
      storeKit(chargeA, start, 5);
      const signedDate = Date.parse('2026-11-10T00:00:03.000Z') + offset;

      expect((await env.deliver('notif_refund_a', 'REFUND', chargeA, undefined, { status: 5, signedDate, fields: period(start) })).ok).toBe(true);
      expect(await row()).toEqual(before);
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
    });

    it.each([['before', -500], ['inside', 500]])('keeps a refunded renewal bound when a refund of a replaced charge was signed %s an open mutation window', async (_case, offset) => {
      const { env, row, chargeA, storeKit } = await refundedRenewal();
      const startedAt = Date.parse('2026-11-10T00:00:02.500Z');
      await openMutationWindow(env, startedAt, startedAt + 1000);
      const before = await row();
      storeKit(chargeA, PERIOD_B, 5);

      expect((await env.deliver('notif_refund_a', 'REFUND', chargeA, undefined, { status: 5, signedDate: startedAt + offset, fields: period(PERIOD_B) })).ok).toBe(true);
      expect(await row()).toEqual(before);
    });

    it('applies a reversal of a refunded renewal after a late refund of the replaced charge read StoreKit', async () => {
      const { env, row, chargeA } = await refundedRenewal();
      const before = await row();
      const late = { status: 5, signedDate: Date.parse('2026-11-10T00:00:01.500Z'), fields: period(PERIOD_A) };
      // StoreKit still answers the renewal as refunded: the row, its cancellation time and its event time stay.
      expect((await env.deliver('notif_refund_a', 'REFUND', chargeA, undefined, late)).ok).toBe(true);
      expect(await row()).toEqual(before);

      // The reversal was signed after the renewal's refund and before that read.
      expect((await env.deliver('notif_reversed_b', 'REFUND_REVERSED', 'txn_b', undefined, {
        status: 1, signedDate: Date.parse('2026-11-10T00:00:03.000Z'), fields: { revocationDate: undefined, ...period(PERIOD_B) }
      })).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
    });

    it('applies a reversal of an unlinked later renewal after a late refund of a replaced charge read it as revoked', async () => {
      const { env, row, chargeA, storeKit } = await refundedRenewal();
      const before = await row();
      storeKit('txn_c', PERIOD_C, 5);
      expect((await env.deliver('notif_refund_a', 'REFUND', chargeA, undefined, {
        status: 5, signedDate: Date.parse('2026-11-10T00:00:01.500Z'), fields: period(PERIOD_A)
      })).ok).toBe(true);
      expect(await row()).toEqual(before);

      // The reversal was signed after the refunds of both renewals and before that read.
      expect((await env.deliver('notif_reversed_c', 'REFUND_REVERSED', 'txn_c', undefined, {
        status: 1, signedDate: Date.parse('2026-11-10T00:00:02.800Z'), fields: { revocationDate: undefined, ...period(PERIOD_C) }
      })).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_c' });
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });
    });

    it.each([['an earlier', PERIOD_A], ['the same', PERIOD_B]])('retries a refund of an unlinked renewal while StoreKit answers a replaced charge with %s period', async (_case, start) => {
      const { env, row, chargeA, storeKit } = await refundedRenewal();
      const before = await row();
      const signedDate = Date.parse('2026-11-10T00:00:03.000Z');
      const refundC = () => env.deliver('notif_refund_c', 'REFUND', 'txn_c', undefined, { status: 5, signedDate, fields: period(PERIOD_C) });
      storeKit(chargeA, start, 5);
      await expect(refundC()).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
      expect(await row()).toEqual(before);
      await expectUnprocessed(env, 'notif_refund_c');

      storeKit('txn_c', PERIOD_C, 5);
      expect((await refundC()).ok).toBe(true);
      // The renewal's own older notice arrives last and does not reactivate the refunded charge.
      expect((await env.deliver('notif_renew_c', 'DID_RENEW', 'txn_c', undefined, {
        status: 1, signedDate: signedDate - 500, fields: { revocationDate: undefined, ...period(PERIOD_C) }
      })).ok).toBe(true);
      expect(await row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_c' });
    });

    it('keeps a renewal bound while a confirmed refund of an unlinked renewal is read', async () => {
      const clock = { current: Date.parse('2026-11-10T00:00:00.000Z') };
      const env = await subscribed({ clock, purchasedAt: PERIOD_A });
      const committedAt = clock.current + 2000;
      const where = await openMutationWindow(env, clock.current, committedAt);
      const row = () => env.db.findOne<Record<string, unknown>>({ model: 'subscriptions', namespace: 'billfn', where });
      clock.current += 3000;
      // The refund is signed after the mutation committed, so it meets the lingering window marker.
      const signedDate = committedAt + 500;
      Object.assign(env.live, { transactionId: 'txn_b', status: 5, ...period(PERIOD_B) });
      env.live.beforeAnswer = async () => {
        env.live.beforeAnswer = undefined;
        // Renewal C binds while StoreKit is read, at a provider time before the read started.
        const current = await row();
        await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where, data: {
          providerChargeId: 'txn_c', status: 'active', currentPeriodStart: new Date(PERIOD_C).toISOString(),
          updatedAt: new Date(clock.current + 1).toISOString(),
          metadata: { ...(current?.metadata as Record<string, unknown>), billfnProviderEventOccurredAt: new Date(signedDate).toISOString() }
        } });
      };

      await expect(env.deliver('notif_refund_b', 'REFUND', 'txn_b', undefined, { status: 5, signedDate, fields: period(PERIOD_B) }))
        .rejects.toMatchObject({ message: expect.stringContaining('committed mutation window failed: Another charge was bound') });
      expect(env.live.beforeAnswer).toBeUndefined();
      expect(await row()).toMatchObject({ status: 'active', providerChargeId: 'txn_c' });
      expect(await env.billfn.getEntitlements(env.subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });
    });
  });

  it('settles the refund Apple left to the customer when its REFUND notification arrives', async () => {
    const env = await subscribed();

    const refunded = await env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'apple-support-1' });
    expect(refunded.ok && refunded.data.refund).toMatchObject({
      status: 'requires_action',
      operationStatus: 'requires_action',
      providerChargeId: 'txn_refund'
    });

    const handled = await env.deliver('notif_refund_1', 'REFUND');
    expect(handled.ok).toBe(true);

    expect(await env.refunds()).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        operationStatus: 'applied',
        metadata: expect.objectContaining({ billfnSettlement: expect.objectContaining({ providerEventId: 'notif_refund_1' }) })
      })
    ]);
    const retried = await env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'apple-support-1' });
    expect(retried.ok && retried.data.refund.status).toBe('succeeded');
  });

  it.each([
    ['a partial revocation percentage', 40_000],
    ['a revocation percentage that is not a number', '100000'],
    ['an out-of-range revocation percentage', 100_001],
    ['a null revocation percentage', null]
  ])('leaves a full refund awaiting its outcome when Apple REFUND carries %s', async (_label, revocationPercentage) => {
    const env = await subscribed();
    await env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'apple-partial-1' });

    expect((await env.deliver('notif_refund_partial', 'REFUND', undefined, revocationPercentage)).ok).toBe(true);

    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'requires_action', operationStatus: 'requires_action' })]);
    const subscriptionId = env.verified.subscription.id;
    const retried = await env.billfn.refundCharge({ subject: env.subject, subscriptionId, idempotencyKey: 'apple-partial-1' });
    expect(retried.ok && retried.data.refund.status).toBe('requires_action');
    // A later full refund is not refused as a refund of a fully refunded charge.
    const later = await env.billfn.refundCharge({ subject: env.subject, subscriptionId, idempotencyKey: 'apple-partial-2' });
    expect(later.ok && later.data.refund.status).toBe('requires_action');
  });

  it.each([
    ['without a revocation percentage', undefined],
    ['with a revocation percentage of 100%', 100_000]
  ])('settles a full refund with a whole-transaction REFUND %s', async (_label, revocationPercentage) => {
    const env = await subscribed();
    await env.billfn.refundCharge({ subject: env.subject });

    expect((await env.deliver('notif_refund_whole', 'REFUND', undefined, revocationPercentage)).ok).toBe(true);

    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'succeeded', operationStatus: 'applied' })]);
    await expect(env.billfn.refundCharge({ subject: env.subject, subscriptionId: env.verified.subscription.id })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
  });

  const seats = (revokedSeatQuantity: number) => ({ quantity: 3, multiSeatInfo: { revokedSeatQuantity, priceTiers: [] } });
  const advancedCommerce = (refunds: Record<string, unknown>[]) => ({
    advancedCommerceInfo: { requestReferenceId: 'apple-request-ref-ac', items: [{ SKU: 'pro', price: 12_000, refunds }] }
  });

  it.each([
    ['a SEATS refund of 1 of 3 seats', { subtype: 'SEATS', fields: seats(1) }],
    ['a SEATS refund that states no seat count', { subtype: 'SEATS' }],
    ['a revoked seat quantity below the seat count', { fields: seats(2) }],
    ['a REFUND_PRORATED revocation type', { fields: { revocationType: 'REFUND_PRORATED' } }],
    ['an assignment revocation type', { fields: { revocationType: 'ASSIGNMENT_REVOKE' } }],
    ['a prorated Advanced Commerce refund', { fields: advancedCommerce([{ refundType: 'PRORATED', refundAmount: 4_000 }]) }],
    ['a custom Advanced Commerce refund below the price', { fields: advancedCommerce([{ refundType: 'CUSTOM', refundAmount: 11_999 }]) }],
    ['an Advanced Commerce item without a refund', { fields: advancedCommerce([]) }],
    ['a FULL Advanced Commerce refund reporting an amount below the price', {
      fields: advancedCommerce([{ refundType: 'FULL', refundAmount: 1 }])
    }],
    ['an Advanced Commerce refund of an unknown type', { fields: advancedCommerce([{ refundType: 'OTHER', refundAmount: 12_000 }]) }],
    ['more revoked seats than the transaction has', { subtype: 'SEATS', fields: seats(4) }],
    ['a FULL Advanced Commerce refund with a malformed seat revocation', {
      fields: advancedCommerce([{ refundType: 'FULL', refundAmount: 12_000, revokedSeatQuantity: -1 }])
    }],
    ['a FULL Advanced Commerce refund beside one with a malformed amount', {
      fields: advancedCommerce([
        { refundType: 'FULL', refundAmount: 12_000 },
        { refundType: 'CUSTOM', refundAmount: null }
      ])
    }],
    ['an empty multiSeatInfo array', { fields: { quantity: 3, multiSeatInfo: [] } }],
    ['a multiSeatInfo array holding a seat revocation', { fields: { quantity: 3, multiSeatInfo: [{ revokedSeatQuantity: 1 }] } }],
    ['a null multiSeatInfo', { fields: { quantity: 3, multiSeatInfo: null } }],
    ['a multiSeatInfo without a revoked seat quantity', { fields: { quantity: 3, multiSeatInfo: {} } }],
    ['an unknown REFUND subtype', { subtype: 'OTHER' }],
    ['a null subtype', { subtype: null }],
    ['an empty subtype', { subtype: '' }],
    ['a subtype array', { subtype: ['SEATS'] }],
    ['a FULL Advanced Commerce refund with a seat revocation under its type name', {
      fields: advancedCommerce([{ refundType: 'FULL', refundAmount: 12_000, advancedCommerceRevokedSeatQuantity: 1 }])
    }],
    ['a FULL Advanced Commerce refund with an unknown key', {
      fields: advancedCommerce([{ refundType: 'FULL', refundAmount: 12_000, refundNote: 'example' }])
    }],
    ['an advancedCommerceInfo array', {
      fields: { advancedCommerceInfo: [{ items: [{ price: 12_000, refunds: [{ refundType: 'FULL' }] }] }] }
    }],
    ['an Advanced Commerce item that is an array', {
      fields: { advancedCommerceInfo: { items: [[{ price: 12_000, refunds: [{ refundType: 'FULL' }] }]] } }
    }],
    ['a REFUND_FULL revocation type beside a revoked seat quantity below the seat count', {
      fields: { ...seats(1), revocationType: 'REFUND_FULL', revocationPercentage: 100_000 }
    }],
    ['a SEATS subtype with REFUND_FULL and no revoked seat quantity', {
      subtype: 'SEATS',
      fields: { quantity: 3, multiSeatInfo: { priceTiers: [] }, revocationType: 'REFUND_FULL' }
    }],
    ['a REFUND_FULL revocation type beside a multiSeatInfo array', {
      fields: { quantity: 3, multiSeatInfo: [], revocationType: 'REFUND_FULL' }
    }]
  ])('leaves a full refund awaiting its outcome when Apple REFUND carries no percentage but %s', async (_label, extra) => {
    const env = await subscribed();
    await env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'apple-partial-1' });

    expect((await env.deliver('notif_refund_partial_signal', 'REFUND', undefined, undefined, extra)).ok).toBe(true);

    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'requires_action', operationStatus: 'requires_action' })]);
    const later = await env.billfn.refundCharge({
      subject: env.subject,
      subscriptionId: env.verified.subscription.id,
      idempotencyKey: 'apple-partial-2'
    });
    expect(later.ok && later.data.refund.status).toBe('requires_action');
  });

  it.each([
    ['a SEATS refund of every seat', { subtype: 'SEATS', fields: seats(3) }],
    ['a REFUND_FULL revocation type', { fields: { revocationType: 'REFUND_FULL', revocationPercentage: 100_000 } }],
    // Revoking every seat without the SEATS subtype is reported by the transaction's revocation fields, not a seat count.
    ['every seat revoked by REFUND_FULL and 100000', {
      fields: { quantity: 3, multiSeatInfo: { priceTiers: [] }, revocationType: 'REFUND_FULL', revocationPercentage: 100_000 }
    }],
    ['every seat revoked by REFUND_FULL alone', { fields: { quantity: 3, multiSeatInfo: { priceTiers: [] }, revocationType: 'REFUND_FULL' } }],
    ['every seat revoked by a revocation percentage of 100000 alone', {
      fields: { quantity: 3, multiSeatInfo: { priceTiers: [] }, revocationPercentage: 100_000 }
    }],
    ['a full Advanced Commerce refund', { fields: advancedCommerce([{ refundType: 'FULL', refundAmount: 12_000 }]) }],
    ['a full Advanced Commerce refund with its date and reason', {
      fields: advancedCommerce([
        { refundType: 'FULL', refundAmount: 12_000, refundDate: 1_764_000_000_000, refundReason: 'UNINTENDED_PURCHASE' }
      ])
    }],
    ['Advanced Commerce refunds adding up to the price', {
      fields: advancedCommerce([
        { refundType: 'PRORATED', refundAmount: 4_000 },
        { refundType: 'CUSTOM', refundAmount: 8_000 }
      ])
    }]
  ])('settles a full refund with a REFUND whose signed data shows %s', async (_label, extra) => {
    const env = await subscribed();
    await env.billfn.refundCharge({ subject: env.subject });

    expect((await env.deliver('notif_refund_whole_signal', 'REFUND', undefined, undefined, extra)).ok).toBe(true);

    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'succeeded', operationStatus: 'applied' })]);
    await expect(env.billfn.refundCharge({ subject: env.subject, subscriptionId: env.verified.subscription.id })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
  });

  it('settles every refund request Apple left to the customer with the one REFUND of the transaction', async () => {
    const env = await subscribed();
    await env.billfn.refundCharge({ subject: env.subject });
    await env.billfn.refundCharge({ subject: env.subject });
    expect(await env.refunds()).toEqual([
      expect.objectContaining({ status: 'requires_action' }),
      expect.objectContaining({ status: 'requires_action' })
    ]);

    expect((await env.deliver('notif_refund_once', 'REFUND')).ok).toBe(true);

    const rows = await env.refunds();
    expect(rows.map((row) => row.status)).toEqual(['succeeded', 'succeeded']);
    await expect(env.billfn.refundCharge({ subject: env.subject, subscriptionId: env.verified.subscription.id })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
  });

  it('settles a refund sent against the subscription reference of a subscription with no stored charge with its REFUND', async () => {
    const env = await subscribed();
    await env.db.updateMany({ model: 'subscriptions', where: [], data: { providerChargeId: null }, namespace: 'billfn' });
    const refunded = await env.billfn.refundCharge({ subject: env.subject });
    expect(refunded.ok && refunded.data.refund).toMatchObject({ status: 'requires_action', dispatchReference: 'orig_refund' });
    expect(refunded.ok && refunded.data.refund.providerChargeId).toBeFalsy();

    // A REFUND of another transaction of the subscription (a renewal) is not the refund of the one revoked.
    env.live.status = 5;
    expect((await env.deliver('notif_refund_renewal', 'REFUND', 'txn_refund', undefined, { status: 5 })).ok).toBe(true);
    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'requires_action' })]);

    // Apple's REFUND of the revoked transaction names it.
    env.live.transactionId = 'orig_refund';
    expect((await env.deliver('notif_refund_subscription', 'REFUND', 'orig_refund', undefined, { status: 5 })).ok).toBe(true);

    expect(await env.refunds()).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        metadata: expect.objectContaining({ billfnSettlement: expect.objectContaining({ providerEventId: 'notif_refund_subscription' }) })
      })
    ]);
    await expect(env.billfn.refundCharge({ subject: env.subject, subscriptionId: env.verified.subscription.id })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
  });

  it('settles an Advanced Commerce revoke, which Apple names by its request reference, with its REFUND', async () => {
    const env = await subscribed({ revoke: async () => Response.json({ requestReferenceId: 'apple-request-ref-1' }) });
    const refunded = await env.billfn.refundCharge({ subject: env.subject });
    expect(refunded.ok && refunded.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'apple-request-ref-1' });
    // StoreKit shows the revoked transaction; a read that still showed it active would be refused as stale.
    env.live.status = 5;

    expect((await env.deliver('notif_refund_revoked', 'REFUND')).ok).toBe(true);

    expect(await env.refunds()).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        providerRefundId: 'apple-request-ref-1',
        metadata: expect.objectContaining({ billfnSettlement: expect.objectContaining({ providerEventId: 'notif_refund_revoked' }) })
      })
    ]);
  });

  it('fails a revoke Apple refused, so a new refund of the transaction is sent', async () => {
    const revoke = vi.fn(async () => Response.json({ errorCode: 4000001 }, { status: 400 }));
    const env = await subscribed({ revoke: () => revoke() });
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    expect(await env.refunds()).toEqual([
      expect.objectContaining({ status: 'failed', metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'refused' }) } })
    ]);

    revoke.mockResolvedValueOnce(Response.json({ requestReferenceId: 'apple-request-ref-2' }));
    const retried = await env.billfn.refundCharge({ subject: env.subject });
    expect(retried.ok && retried.data.refund.status).toBe('succeeded');
    expect(env.revokes()).toBe(2);
  });

  it('fails a refund whose Advanced Commerce token could not be made, without sending the revoke', async () => {
    const env = await subscribed({
      revoke: async () => Response.json({}),
      advancedCommerceToken: async () => {
        throw new Error('signing key unavailable');
      }
    });
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toBeDefined();

    expect(await env.refunds()).toEqual([
      expect.objectContaining({ status: 'failed', metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) } })
    ]);
    expect(env.revokes()).toBe(0);
  });

  it('keeps a refund pending when Apple answers the revoke with a server error, and a retry with its key sends nothing', async () => {
    const env = await subscribed({ revoke: async () => Response.json({}, { status: 503 }) });
    await expect(env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'apple-revoke-503' })).rejects.toBeDefined();
    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'pending', operationStatus: 'unknown' })]);

    const retried = await env.billfn.refundCharge({ subject: env.subject, idempotencyKey: 'apple-revoke-503' });
    expect(retried.ok && retried.data.refund.status).toBe('pending');
    await expect(env.billfn.refundCharge({ subject: env.subject })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(env.revokes()).toBe(1);
  });
});
