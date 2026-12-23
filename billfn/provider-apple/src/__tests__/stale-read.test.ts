import assert from 'node:assert/strict';
import { memoryAdapter } from '@superfunctions/db/testing';
import { createBillFn, createBillFnReconciliationWorker, type BillFnConfig, type BillFnQueueAdapter } from '@billfn/core';
import { describe, expect, it, test, vi } from 'vitest';
import { createAppleProvider } from '../index.js';
import { grantsAccess, isStaleRevocationRead, staleRevocationReadReason } from '../stale-read.js';

// Fixed dates, so no decision depends on when the test runs.
const PERIOD_A = '2026-10-01T00:00:00.000Z';
const PERIOD_B = '2026-11-01T00:00:00.000Z';
const PERIOD_LATER = '2026-12-01T00:00:00.000Z';

/** A row that holds refunded renewal B, which replaced charge A, under the original transaction `orig`. */
const refundedRow = {
  status: 'canceled',
  providerSubscriptionId: 'orig',
  providerChargeId: 'txn_b',
  currentPeriodStart: PERIOD_B
};
const activeRow = { ...refundedRow, status: 'active' };

const read = (providerChargeId: string, currentPeriodStart: string | undefined, subscriptionStatus = 'active') => ({
  subscriptionStatus,
  providerChargeId,
  currentPeriodStart
});

test('scenario A: refuses a read of a replaced charge, still active with an older period, on a refunded row', () => {
  const notice = { chargeId: 'txn_a', replacedChargeIds: ['txn_a'] };
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_a', PERIOD_A), notice), true);
  // The same charge on a row that still grants access would replace the newer renewal.
  assert.equal(isStaleRevocationRead(activeRow, read('txn_a', PERIOD_A), notice), true);
  // Once StoreKit shows a later period start the notice applies.
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_c', PERIOD_LATER), notice), false);
});

test('scenario B: refuses a read of the first charge, which is the subscription reference and never recorded as replaced', () => {
  const notice = { chargeId: 'orig', replacedChargeIds: [] };
  assert.equal(isStaleRevocationRead(refundedRow, read('orig', PERIOD_A), notice), true);
  assert.equal(isStaleRevocationRead(activeRow, read('orig', PERIOD_A), { chargeId: 'txn_other', replacedChargeIds: [] }), true);
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_c', PERIOD_LATER), notice), false);
});

test('scenario C: refuses a read that still shows the stored, canceled charge as active with the same period', () => {
  const notice = { chargeId: 'txn_a', replacedChargeIds: ['txn_a'] };
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_b', PERIOD_B), notice), true);
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_b', PERIOD_LATER), notice), false);
});

test('refuses a read that shows the revoked charge itself active, even with a later period start', () => {
  const notice = { chargeId: 'txn_c', replacedChargeIds: [] };
  assert.equal(staleRevocationReadReason(activeRow, read('txn_c', PERIOD_LATER), notice), 'refunded-charge');
  assert.equal(staleRevocationReadReason(refundedRow, read('txn_c', PERIOD_LATER), notice), 'refunded-charge');
  assert.equal(staleRevocationReadReason(refundedRow, read('txn_c', PERIOD_LATER, 'canceled'), notice), null);
});

test('a partial refund keeps the charge it names but still never restores a row without access', () => {
  const partial = { chargeId: 'txn_b', replacedChargeIds: [], partial: true };
  assert.equal(staleRevocationReadReason(activeRow, read('txn_b', PERIOD_B), partial), null);
  assert.equal(staleRevocationReadReason(refundedRow, read('txn_b', PERIOD_B), { ...partial, chargeId: 'txn_a' }), 'no-access');
  assert.equal(staleRevocationReadReason(activeRow, read('txn_a', PERIOD_A), { ...partial, chargeId: 'txn_x', replacedChargeIds: ['txn_a'] }), 'earlier-charge');
});

test('names why a read is refused', () => {
  assert.equal(staleRevocationReadReason(refundedRow, read('txn_b', PERIOD_B), { chargeId: 'txn_a' }), 'no-access');
  assert.equal(staleRevocationReadReason(activeRow, read('txn_a', PERIOD_A), { chargeId: 'txn_x', replacedChargeIds: ['txn_a'] }), 'earlier-charge');
  assert.equal(staleRevocationReadReason(activeRow, read('txn_b', PERIOD_B), { chargeId: 'txn_a' }), null);
});

test('a paused row is restored only by a read with a later period start', () => {
  const paused = { ...refundedRow, status: 'paused' };
  const notice = { chargeId: 'txn_b', replacedChargeIds: [] };
  assert.equal(isStaleRevocationRead(paused, read('txn_b', PERIOD_B), notice), true);
  assert.equal(isStaleRevocationRead(paused, read('txn_c', PERIOD_LATER), notice), false);
});

test('never refuses a read that takes access away or keeps the current charge of a row with access', () => {
  const notice = { chargeId: 'txn_a', replacedChargeIds: ['txn_a'] };
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_b', PERIOD_B, 'expired'), notice), false);
  assert.equal(isStaleRevocationRead(activeRow, read('txn_b', PERIOD_B, 'canceled'), notice), false);
  assert.equal(isStaleRevocationRead(activeRow, read('txn_b', PERIOD_B), notice), false);
  // A row with no stored charge has only its original transaction, which is also its current charge.
  const noCharge = { ...activeRow, providerChargeId: null };
  assert.equal(isStaleRevocationRead(noCharge, read('orig', PERIOD_B), { chargeId: 'txn_x', replacedChargeIds: [] }), false);
});

test('an unreadable or missing period start never counts as later', () => {
  const notice = { chargeId: 'txn_a', replacedChargeIds: [] };
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_c', undefined), notice), true);
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_c', 'not a date'), notice), true);
  assert.equal(isStaleRevocationRead({ ...refundedRow, currentPeriodStart: null }, read('txn_c', PERIOD_LATER), notice), true);
});

test('grants access only for the statuses BillFn entitles', () => {
  for (const status of ['active', 'trialing', 'grace', 'past_due']) assert.equal(grantsAccess(status), true, status);
  for (const status of ['canceled', 'expired', 'paused', 'failed', 'pending', 'incomplete']) assert.equal(grantsAccess(status), false, status);
});

test('refuses a read of a replaced charge that shows its refund on a row with access, which would rebind it to that older charge', () => {
  const notice = { chargeId: 'txn_a', replacedChargeIds: ['txn_a'] };
  assert.equal(staleRevocationReadReason(activeRow, read('txn_a', PERIOD_A, 'canceled'), notice), 'earlier-charge');
  // A row without access loses nothing, so a refund of its older charge still settles.
  assert.equal(staleRevocationReadReason(refundedRow, read('txn_a', PERIOD_A, 'canceled'), notice), null);
  assert.equal(staleRevocationReadReason(activeRow, read('orig', PERIOD_A, 'canceled'), { chargeId: 'orig' }), 'earlier-charge');
  // A newer unlinked renewal that shows its refund, or a replaced charge with a later period start, still applies.
  assert.equal(staleRevocationReadReason(activeRow, read('txn_c', PERIOD_LATER, 'canceled'), notice), null);
  assert.equal(staleRevocationReadReason(activeRow, read('txn_a', PERIOD_LATER, 'canceled'), notice), null);
});

test('refuses a read of an unrecorded charge whose period starts strictly earlier than the row\'s, on a row with access', () => {
  // The row was first verified at renewal B, so the earlier renewal txn_m was never recorded as replaced.
  const notice = { chargeId: 'txn_m', replacedChargeIds: [] };
  assert.equal(staleRevocationReadReason(activeRow, read('txn_m', PERIOD_A, 'canceled'), notice), 'earlier-charge');
  assert.equal(staleRevocationReadReason(activeRow, read('txn_m', PERIOD_A), { chargeId: 'txn_x', replacedChargeIds: [] }), 'earlier-charge');
  // The comparison is strict: a charge with the same period start, or with no period start, still applies.
  assert.equal(staleRevocationReadReason(activeRow, read('txn_m', PERIOD_B, 'canceled'), notice), null);
  assert.equal(staleRevocationReadReason(activeRow, read('txn_m', undefined, 'canceled'), notice), null);
  // A row without access loses nothing, so the refund still settles.
  assert.equal(staleRevocationReadReason(refundedRow, read('txn_m', PERIOD_A, 'canceled'), notice), null);
});

describe('a whole refund outlives its notice', () => {
  const ACCOUNT_ID = 'ba_user_refund_user';
  const subject = { principalId: 'refund_user' };
  let appAccountToken: unknown;
  const signed = (payload: Record<string, unknown>) =>
    ['{}', JSON.stringify(payload)].map((part) => Buffer.from(part).toString('base64url')).concat('signature').join('.');
  const transaction = (transactionId: string, start: string, extra: Record<string, unknown> = {}) => signed({
    originalTransactionId: 'orig',
    transactionId,
    productId: 'apple.pro.month',
    appAccountToken,
    purchaseDate: Date.parse(start),
    expiresDate: Date.parse(start) + 30 * 24 * 60 * 60 * 1000,
    ...extra
  });

  type Notify = (type: string, input?: { signedAt?: number; status?: number; charge?: [string, string]; fields?: Record<string, unknown> }) => Promise<{ ok: boolean }>;

  /** An imported subscription on active renewal B, with a StoreKit whose answer the test sets. */
  async function renewalB(options: { advancedCommerce?: boolean; onEvent?: BillFnConfig['onEvent']; beforeImport?: (notify: Notify, clock: { current: number }) => Promise<unknown>; interruptImport?: boolean } = {}) {
    const clock = { current: Date.parse('2026-11-10T00:00:00.000Z') };
    const storeKit = { charge: 'txn_b', start: PERIOD_B, status: 1, beforeAnswer: undefined as undefined | (() => Promise<unknown>) };
    const db = memoryAdapter({ debug: false });
    let notification: Record<string, unknown> = {};
    const config: BillFnConfig = {
      db,
      now: () => new Date(clock.current),
      onEvent: options.onEvent,
      catalog: { plans: [{
        productKey: 'nucleus', planKey: 'pro', displayName: 'Pro', features: {}, limits: {},
        prices: [{ priceId: 'price_apple', provider: 'apple', providerProductId: 'apple.pro.month', currency: 'USD', amount: 1200, kind: 'subscription', interval: 'month' }]
      }] },
      providers: { apple: createAppleProvider({
        tokenProvider: async () => 'test-storekit-token',
        notificationVerifier: async () => notification,
        ...(options.advancedCommerce ? { advancedCommerce: { enabled: true } } : {}),
        fetch: vi.fn(async (url: RequestInfo | URL) => {
          if (String(url).includes('/subscription/revoke/')) return Response.json({});
          const { charge, start, status, beforeAnswer } = storeKit;
          storeKit.beforeAnswer = undefined;
          await beforeAnswer?.();
          if (String(url).endsWith('/orig_2')) {
            return Response.json({ data: [{ lastTransactions: [{ status: 1, signedTransactionInfo: transaction('txn_2', PERIOD_LATER, { originalTransactionId: 'orig_2' }) }] }] });
          }
          return Response.json({ data: [{ lastTransactions: [{
            status, signedTransactionInfo: transaction(charge, start), signedRenewalInfo: signed({ autoRenewStatus: 1 })
          }] }] });
        }) as unknown as typeof fetch
      }) }
    };
    const billfn = createBillFn(config);
    const checkout = await billfn.createCheckout({ subject, planKey: 'pro', provider: 'apple', interval: 'month' });
    appAccountToken = checkout.ok && checkout.data.checkoutSession.clientAction?.metadata?.appAccountToken;
    /** Delivers a notice about charge B, or `charge`, signed at `signedAt` (now by default), a second after the last step. */
    const notify: Notify = async (type, input = {}) => {
      clock.current += 1000;
      notification = {
        notificationUUID: `test-${type}-${clock.current}`, notificationType: type, signedDate: input.signedAt ?? clock.current,
        data: { environment: 'Production', status: input.status ?? 5, signedTransactionInfo: transaction(...(input.charge ?? ['txn_b', PERIOD_B] as const), input.fields) }
      };
      return billfn.handleWebhook({ provider: 'apple', headers: new Headers(), rawBody: JSON.stringify({ signedPayload: 'signed' }) });
    };
    await options.beforeImport?.(notify, clock);
    const importB = () => billfn.services.subscriptions.import({
      provider: 'apple', originalTransactionId: 'orig', planKey: 'pro',
      billingAccountId: ACCOUNT_ID, subject, operator: { id: 'test-operator' }
    });
    if (options.interruptImport) {
      failWriteOnce(db, 'subscriptions', '"reversed":true');
      await expect(importB()).rejects.toThrow('test write failure');
    } else if (!(await importB()).ok) throw new Error('expected an imported subscription');
    const where = [{ field: 'providerSubscriptionId', operator: 'eq' as const, value: 'orig' }];
    const row = () => db.findOne<Record<string, any>>({ model: 'subscriptions', namespace: 'billfn', where });
    const subscriptionId = String((await row())?.id);
    const answer = (charge: string, start: string, status = 1) => Object.assign(storeKit, { charge, start, status });
    const syncs = {
      import: importB,
      public: () => billfn.syncSubscription({ subject, subscriptionId }),
      queued: async () => {
        const queued = await billfn.enqueueReconciliationJob({ kind: 'subscription-sync', provider: 'apple', subscriptionId });
        if (!queued.ok) throw new Error('expected a queued sync');
        return billfn.runReconciliationJob({ jobId: queued.data.job.id });
      }
    };
    const sync = (path: keyof typeof syncs) => {
      clock.current += 1000;
      return syncs[path]();
    };
    return { billfn, config, clock, db, storeKit, row, subscriptionId, where, notify, answer, sync };
  }

  /** Fails the next update of `model` whose data contains `text`. */
  function failWriteOnce(db: ReturnType<typeof memoryAdapter>, model: string, text: string) {
    const update = db.updateMany.bind(db);
    db.updateMany = async (input) => {
      if (input.model !== model || !JSON.stringify(input.data).includes(text)) return update(input);
      db.updateMany = update;
      throw new Error('test write failure');
    };
  }

  type Env = Awaited<ReturnType<typeof renewalB>>;
  type SyncPath = Parameters<Env['sync']>[0];
  const REFUSED = { code: 'BILLFN_PROVIDER_ERROR', message: expect.stringContaining('older than a refund already applied') };

  async function expectRefused(env: Env, path: SyncPath, held: Record<string, unknown> = { status: 'canceled', providerChargeId: 'txn_b' }) {
    await expect(env.sync(path)).rejects.toMatchObject(REFUSED);
    expect(await env.row()).toMatchObject(held);
  }

  async function expectSynced(env: Env, path: SyncPath, state: Record<string, unknown>) {
    expect((await env.sync(path)).ok).toBe(true);
    expect(await env.row()).toMatchObject(state);
  }

  describe.each(['public', 'queued'] as const)('on a %s sync', (path) => {
    it('keeps the refunded charge canceled until a later renewal, and never returns to it after that', async () => {
      const env = await renewalB();
      expect((await env.notify('REFUND')).ok).toBe(true);
      await expectRefused(env, path);
      const inactive = { ok: true, data: { entitlements: { status: 'inactive' } } };
      expect(await env.billfn.getEntitlements(subject)).toMatchObject(inactive);
      // The charge before the refunded one is just as old.
      env.answer('txn_a', PERIOD_A);
      await expectRefused(env, path);

      env.answer('txn_c', PERIOD_LATER);
      const renewed = { status: 'active', providerChargeId: 'txn_c' };
      await expectSynced(env, path, renewed);
      env.answer('txn_b', PERIOD_B);
      await expectRefused(env, path, renewed);
    });

    it('applies a refund reversal, whose charge later reads keep active', async () => {
      const env = await renewalB();
      await env.notify('REFUND');
      expect((await env.notify('REFUND_REVERSED', { status: 1 })).ok).toBe(true);
      expect(await env.row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
    });

    it('lets a read restore the charge after a reversal that was delivered behind a newer read', async () => {
      const env = await renewalB();
      await env.notify('REFUND');
      const reversedAt = env.clock.current + 1;
      env.answer('txn_b', PERIOD_B, 5);
      await expectSynced(env, path, { status: 'canceled' });
      await env.notify('REFUND_REVERSED', { status: 1, signedAt: reversedAt });
      expect(await env.row()).toMatchObject({ status: 'canceled' });
      env.answer('txn_b', PERIOD_B);
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
      // A refund signed before the reversal says nothing new, however late it arrives.
      await env.notify('REFUND', { signedAt: reversedAt - 1 });
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
    });

    it('remembers a refund delivered behind a newer read that already showed it', async () => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      env.answer('txn_b', PERIOD_B, 5);
      await expectSynced(env, path, { status: 'canceled' });
      await env.notify('REFUND', { signedAt: refundedAt });
      env.answer('txn_b', PERIOD_B);
      await expectRefused(env, path);
    });

    it('cancels the charge when its refund arrives after a stale read moved the row past it', async () => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
      expect((await env.notify('REFUND', { signedAt: refundedAt })).ok).toBe(true);
      expect(await env.row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      expect(await env.billfn.getEntitlements(subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
      await expectRefused(env, path);
      env.answer('txn_c', PERIOD_LATER);
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_c' });
    });

    it('keeps a later renewal when the refund of the charge before it arrives late', async () => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      env.answer('txn_c', PERIOD_LATER);
      const renewed = { status: 'active', providerChargeId: 'txn_c' };
      await expectSynced(env, path, renewed);
      await env.notify('REFUND', { signedAt: refundedAt });
      expect(await env.row()).toMatchObject(renewed);
      await expectSynced(env, path, renewed);
    });

    it('keeps a charge whose reversal arrived before its late refund', async () => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      await expectSynced(env, path, { status: 'active' });
      await env.notify('REFUND_REVERSED', { status: 1, signedAt: refundedAt + 1 });
      await env.notify('REFUND', { signedAt: refundedAt });
      expect(await env.row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
    });

    it('cancels the charge when a stale read returns the row to it while its late refund is saved', async () => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      env.answer('txn_c', PERIOD_LATER);
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_c' });
      env.answer('txn_b', PERIOD_B);
      const update = env.db.updateMany.bind(env.db);
      let raced = false;
      env.db.updateMany = async (input) => {
        if (!raced && input.model === 'subscriptions' && JSON.stringify(input.data).includes('billfnChargeNotices')) {
          raced = true;
          await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
        }
        return update(input);
      };
      expect((await env.notify('REFUND', { signedAt: refundedAt })).ok).toBe(true);
      expect(raced).toBe(true);
      expect(await env.row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      expect(await env.billfn.getEntitlements(subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
      await expectRefused(env, path);
    });

    it('restores the charge when the reversal of a late refund arrives behind the same read', async () => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
      await env.notify('REFUND', { signedAt: refundedAt });
      expect(await env.row()).toMatchObject({ status: 'canceled' });
      await env.notify('REFUND_REVERSED', { status: 1, signedAt: refundedAt + 1 });
      expect(await env.row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
      expect(await env.billfn.getEntitlements(subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
    });

    it('returns to the newer state the late refund was applied over, not to the older one of its reversal', async () => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      env.answer('txn_b', PERIOD_B, 4);
      const newer = { status: 'grace', autoRenew: true, currentPeriodEnd: '2026-12-01T00:00:00.000Z' };
      await expectSynced(env, path, newer);
      const older = { expiresDate: Date.parse(PERIOD_B) + 1000 };
      await env.notify('REFUND', { signedAt: refundedAt, fields: older });
      expect(await env.row()).toMatchObject({ status: 'canceled' });
      // The reversal carries no renewal record, which reads as auto-renew off.
      await env.notify('REFUND_REVERSED', { status: 1, signedAt: refundedAt + 1, fields: older });
      expect(await env.row()).toMatchObject(newer);
      expect(await env.billfn.getEntitlements(subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'grace' } } });
    });

    it.each([[2, 'expired'], [3, 'paused']] as const)('gives no access back when the reversal of a late refund has Apple status %i (%s)', async (status, held) => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      await expectSynced(env, path, { status: 'active', autoRenew: true });
      await env.notify('REFUND', { signedAt: refundedAt });
      await env.notify('REFUND_REVERSED', { status, signedAt: refundedAt + 1 });
      expect(await env.row()).toMatchObject({ status: held, autoRenew: false, providerChargeId: 'txn_b' });
      expect(await env.billfn.getEntitlements(subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
      // The reversal still lifts the refund guard, so a sync is no longer refused.
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
    });

    it('sends no renewal event when the reversal of a late refund restores the newer period', async () => {
      const sent: string[] = [];
      const env = await renewalB({ onEvent: async (event) => void sent.push(event.type) });
      const refundedAt = env.clock.current + 1;
      await expectSynced(env, path, { status: 'active' });
      sent.length = 0;
      const older = { expiresDate: Date.parse(PERIOD_B) + 1000 };
      await env.notify('REFUND', { signedAt: refundedAt, fields: older });
      expect(await env.row()).toMatchObject({ status: 'canceled' });
      await env.notify('REFUND_REVERSED', { status: 1, signedAt: refundedAt + 1, fields: older });
      expect(await env.row()).toMatchObject({ status: 'active', currentPeriodEnd: '2026-12-01T00:00:00.000Z' });
      expect(sent).toContain('subscription.canceled');
      expect(sent).not.toContain('subscription.renewed');
    });

    it('restores entitlements when the reversal of a late refund is delivered again after they failed to save', async () => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      await expectSynced(env, path, { status: 'active' });
      await env.notify('REFUND', { signedAt: refundedAt });
      const reverse = () => env.notify('REFUND_REVERSED', { status: 1, signedAt: refundedAt + 1 });
      failWriteOnce(env.db, 'entitlementSnapshots', '"status":"active"');
      await expect(reverse()).rejects.toThrow('test write failure');
      expect(await env.row()).toMatchObject({ status: 'active' });
      expect(await env.billfn.getEntitlements(subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'inactive' } } });
      expect((await reverse()).ok).toBe(true);
      expect(await env.billfn.getEntitlements(subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });
    });

    it('leaves the charge canceled when a newer read confirmed that after its late refund', async () => {
      const env = await renewalB();
      const refundedAt = env.clock.current + 1;
      await expectSynced(env, path, { status: 'active' });
      await env.notify('REFUND', { signedAt: refundedAt });
      env.answer('txn_b', PERIOD_B, 5);
      await expectSynced(env, path, { status: 'canceled' });
      await env.notify('REFUND_REVERSED', { status: 1, signedAt: refundedAt + 1 });
      expect(await env.row()).toMatchObject({ status: 'canceled' });
      env.answer('txn_b', PERIOD_B);
      await expectSynced(env, path, { status: 'active' });
    });

    it('refuses an earlier charge that a read in between showed expired', async () => {
      const env = await renewalB();
      await env.notify('REFUND');
      env.answer('txn_a', PERIOD_A, 2);
      const expired = { status: 'expired', providerChargeId: 'txn_a' };
      await expectSynced(env, path, expired);
      env.answer('txn_a', PERIOD_A);
      await expectRefused(env, path, expired);
      env.answer('txn_c', PERIOD_LATER);
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_c' });
    });

    it('refuses the charge when its refund applies while StoreKit is read', async () => {
      const env = await renewalB();
      const signedAt = env.clock.current + 1000;
      env.storeKit.beforeAnswer = () => env.notify('REFUND', { signedAt });
      await expectRefused(env, path);
    });

    it('refuses a refunded renewal that only a StoreKit read had shown BillFn', async () => {
      const env = await renewalB();
      env.answer('txn_c', PERIOD_LATER, 5);
      await env.notify('REFUND', { charge: ['txn_c', PERIOD_LATER] });
      env.answer('txn_c', PERIOD_LATER);
      await expectRefused(env, path, { status: 'canceled', providerChargeId: 'txn_c' });
    });

    it('does not hold a partial refund against its charge', async () => {
      const env = await renewalB();
      await env.notify('REFUND', { fields: { revocationPercentage: 40_000 } });
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
    });

    it('refuses a charge BillFn asked Apple to revoke once its signed refund notice arrives, until that is reversed', async () => {
      const env = await renewalB({ advancedCommerce: true });
      env.clock.current += 1000;
      expect((await env.billfn.refundCharge({ subject })).ok).toBe(true);
      env.answer('txn_b', PERIOD_B, 5);
      expect((await env.notify('REFUND')).ok).toBe(true);
      env.answer('txn_b', PERIOD_B);
      await expectRefused(env, path);
      await env.notify('REFUND_REVERSED', { status: 1 });
      await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
    });
  });

  it('retries a refused sync job from the queue, which then applies the later renewal', async () => {
    const env = await renewalB();
    await env.notify('REFUND');
    const message = { payload: undefined as any, attempt: 0, dueAt: 0, state: 'empty' };
    const queue: BillFnQueueAdapter = {
      enqueue: async (_name, payload) => Object.assign(message, { payload, state: 'waiting' }),
      claim: async () => {
        if (message.state !== 'waiting' || message.dueAt > env.clock.current) return null;
        message.attempt += 1;
        return { id: 'test-message', payload: message.payload, attempt: message.attempt };
      },
      ack: async () => void (message.state = 'done'),
      fail: async (_id, options) => void ('deadLetter' in options
        ? (message.state = 'dead')
        : (message.dueAt = Number(options.retryAt))),
      extendLease: async () => undefined
    };
    const config = { ...env.config, queue };
    const worker = createBillFnReconciliationWorker(config);
    await createBillFn(config).enqueueReconciliationJob({ kind: 'subscription-sync', provider: 'apple', subscriptionId: env.subscriptionId });

    for (const attempt of [1, 2]) {
      await expect(worker.runNext()).rejects.toMatchObject(REFUSED);
      expect(message).toMatchObject({ state: 'waiting', attempt });
      expect(await env.row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
      expect(await worker.runNext()).toBeNull();
      env.clock.current = message.dueAt;
    }
    env.answer('txn_c', PERIOD_LATER);
    expect(await worker.runNext()).toMatchObject({ status: 'succeeded' });
    expect(message.state).toBe('done');
    expect(await env.row()).toMatchObject({ status: 'active', providerChargeId: 'txn_c' });
  });

  it('keeps a charge active whose refund and reversal were both retained until its import', async () => {
    const env = await renewalB({ beforeImport: async (notify, clock) => {
      await notify('REFUND');
      await notify('REFUND_REVERSED', { status: 1 });
      clock.current += 1000;
    } });
    expect(await env.row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
    expect(await env.billfn.getEntitlements(subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });
  });

  it.each(['public', 'queued', 'import'] as const)('finishes the retained reversal an interrupted import left, on a %s retry', async (path) => {
    const env = await renewalB({ interruptImport: true, beforeImport: async (notify, clock) => {
      await notify('REFUND');
      await notify('REFUND_REVERSED', { status: 1 });
      clock.current += 1000;
    } });
    expect(await env.row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
    await expectSynced(env, path, { status: 'active', providerChargeId: 'txn_b' });
    expect(await env.billfn.getEntitlements(subject)).toMatchObject({ ok: true, data: { entitlements: { status: 'active' } } });
  });

  it('asks to import again while another run still holds the retained reversal a refused read needs', async () => {
    const env = await renewalB({ interruptImport: true, beforeImport: async (notify, clock) => {
      await notify('REFUND');
      await notify('REFUND_REVERSED', { status: 1 });
      clock.current += 1000;
    } });
    const held = await env.db.updateMany({
      model: 'unlinkedWebhookEvents', namespace: 'billfn', where: [{ field: 'eventType', operator: 'contains', value: 'REFUND_REVERSED' }],
      data: { status: 'replaying', replayClaimId: 'test-other-run', replayClaimedAt: new Date(env.clock.current).toISOString() }
    });
    expect(held).toBe(1);
    await expect(env.sync('import')).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT', retryable: true, details: { reason: 'import_replay_unfinished' }
    });
    env.clock.current += 60 * 60 * 1000;
    await expectSynced(env, 'import', { status: 'active', providerChargeId: 'txn_b' });
  });

  it('syncs the other subscriptions of an account scan when one read is refused', async () => {
    const env = await renewalB();
    await env.db.create({ model: 'subscriptions', namespace: 'billfn', data: {
      ...(await env.row())!, id: 'sub_2', status: 'expired', providerSubscriptionId: 'orig_2', providerChargeId: 'txn_1', metadata: {}
    } });
    env.clock.current += 1000;
    await env.notify('REFUND');
    env.clock.current += 1000;
    const scan = await env.billfn.enqueueReconciliationJob({ kind: 'account-scan', billingAccountId: ACCOUNT_ID });
    if (!scan.ok) throw new Error('expected a queued scan');
    await expect(env.billfn.runReconciliationJob({ jobId: scan.data.job.id })).rejects.toMatchObject(REFUSED);
    expect(await env.row()).toMatchObject({ status: 'canceled', providerChargeId: 'txn_b' });
    expect(await env.db.findOne({ model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: 'sub_2' }] }))
      .toMatchObject({ status: 'active', providerChargeId: 'txn_2' });
  });

  it('refuses the refunded charge on a restore', async () => {
    const env = await renewalB();
    await env.notify('REFUND');
    env.clock.current += 1000;
    await expect(env.billfn.restorePurchases({ subject, provider: 'apple', planKey: 'pro', purchaseReference: 'orig' }))
      .rejects.toMatchObject(REFUSED);
    expect(await env.row()).toMatchObject({ status: 'canceled' });
  });

  it('applies a reversal reconciled by a read inside a committed mutation window', async () => {
    const env = await renewalB();
    await env.notify('REFUND');
    const startedAt = env.clock.current;
    const current = await env.row();
    await env.db.updateMany({ model: 'subscriptions', namespace: 'billfn', where: env.where, data: { metadata: {
      ...current?.metadata,
      billfnProviderMutationStartedAt: new Date(startedAt).toISOString(),
      billfnProviderEventOccurredAt: new Date(startedAt + 500).toISOString()
    } } });
    expect((await env.notify('REFUND_REVERSED', { status: 1, signedAt: startedAt + 200 })).ok).toBe(true);
    expect(await env.row()).toMatchObject({ status: 'active', providerChargeId: 'txn_b' });
  });
});
