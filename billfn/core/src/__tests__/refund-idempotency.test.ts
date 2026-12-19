import { describe, expect, it, vi } from 'vitest';
import { DuplicateKeyError } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/testing';
import { MemoryQueueAdapter } from '@superfunctions/queue';
import { createBillFn, createBillFnError, createBillFnReconciliationWorker } from '../index.js';
import { getSchema } from '../schema.js';
import type {
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnProviderRefundResult,
  BillFnQueuedJob,
  BillFnReconciliationJob,
  BillFnRefund,
  BillFnSubscription,
  BillFnWebhookReceipt
} from '../types.js';
import {
  ADMITTED_AT,
  HISTORY_END,
  REFUND_RECEIPT_LEASE,
  SUBJECT,
  acknowledgeNextDelivery,
  expectRefundReceiptSettled,
  failsRunRecord,
  pauseStoreCall,
  refundEvent,
  rejectJobWrite,
  rejectsMarkerWrite,
  settleRefundReceiptAfterLease,
  setupPartialRefundReceipt,
  setupRefundTest as setup,
  type DbArgs,
  type RefundImpl
} from './refund-fixture.js';

// BF-06: refund idempotency keys, the repeated full refund guard and settlement by provider refund events.

function unknownOutcome() {
  return createBillFnError({
    code: 'BILLFN_PROVIDER_ERROR',
    message: 'Dodo did not answer before the deadline; whether the change was applied is unknown',
    retryable: false
  });
}

/** A provider answer the test releases when it chooses. */
function heldAnswer(env: { refundCharge: ReturnType<typeof vi.fn<RefundImpl>> }) {
  let answer!: (result: BillFnProviderRefundResult) => void;
  env.refundCharge.mockImplementationOnce(
    () => new Promise<BillFnProviderRefundResult>((resolve) => {
      answer = resolve;
    })
  );
  return (result: BillFnProviderRefundResult) => answer(result);
}

/** The event without the provider's own time for its refund settlement. */
function undated(event: BillFnParsedWebhookEvent): BillFnParsedWebhookEvent {
  const { occurredAt: _ignored, ...refund } = event.refund!;
  return { ...event, refund };
}

function refused() {
  return createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'refused', details: { refundDispatch: 'refused' } });
}

/** A refusal in which the provider created the refund and reported it failed (Dodo's 2xx answer with status failed). */
function refusedAfterCreate() {
  return createBillFnError({
    code: 'BILLFN_PROVIDER_ERROR',
    message: 'refused',
    details: { refundDispatch: 'refused', providerRefundCreated: true }
  });
}

/** The id of the charge's full refund. */
async function fullRefundId(env: { refunds: () => Promise<BillFnRefund[]> }) {
  return (await env.refunds()).find((row) => row.mode === 'full')!.id;
}

/** An event that reports the whole transaction refunded, as Apple REFUND does. */
function transactionEvent(providerEventId: string, providerChargeId: string, outcome: 'succeeded' | 'failed' = 'succeeded') {
  return refundEvent(providerEventId, providerChargeId, { outcome, scope: 'transaction' });
}

describe('refund idempotency keys', () => {
  it('sends one refund for two concurrent calls with one key and answers both with the same refund', async () => {
    const env = await setup();
    let answer!: (result: BillFnProviderRefundResult) => void;
    env.refundCharge.mockImplementationOnce(
      () => new Promise<BillFnProviderRefundResult>((resolve) => {
        answer = resolve;
      })
    );

    const first = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'order-42-refund' });
    const second = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'order-42-refund' });
    const secondResult = await second;
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    answer({ operationStatus: 'applied', providerRefundId: 'ref_once' });
    const firstResult = await first;

    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(firstResult.ok && secondResult.ok).toBe(true);
    if (!firstResult.ok || !secondResult.ok) {
      throw new Error('expected both calls to answer');
    }
    expect(secondResult.data.refund.id).toBe(firstResult.data.refund.id);
    // The second call answered while the dispatch was in flight.
    expect(secondResult.data.refund.status).toBe('pending');
    expect(secondResult.data.operationStatus).toBe('unknown');
    expect(firstResult.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_once', idempotencyKey: 'order-42-refund' });

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'order-42-refund' });
    expect(retried.ok && retried.data.refund).toMatchObject({ id: firstResult.data.refund.id, status: 'succeeded' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await env.refunds()).toHaveLength(1);
  });

  it('answers a retry after an unknown outcome with the pending refund and refuses the key for another amount', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());

    await expect(
      env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500, idempotencyKey: 'retry-key' })
    ).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    const [stored] = await env.refunds();
    expect(stored).toMatchObject({ status: 'pending', operationStatus: 'unknown', amount: 500, idempotencyKey: 'retry-key' });

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500, idempotencyKey: 'retry-key' });
    expect(retried.ok && retried.data.refund).toMatchObject({ id: stored!.id, status: 'pending', operationStatus: 'unknown' });
    expect(retried.ok && retried.data.operationStatus).toBe('unknown');

    for (const changed of [
      { mode: 'custom' as const, amount: 600 },
      { mode: 'full' as const },
      { mode: 'custom' as const, amount: 500, providerChargeId: 'pay_other' }
    ]) {
      await expect(
        env.billfn.refundCharge({ subject: SUBJECT, ...changed, idempotencyKey: 'retry-key' })
      ).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', details: { reason: 'idempotency_key_reused' } });
    }
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await env.refunds()).toHaveLength(1);
  });

  it.each(['succeeded', 'failed'] as const)('keeps an accepted refund pending until its %s event', async (outcome) => {
    const env = await setup();
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'unknown', providerRefundId: 'ref_pending' });
    const input = { subject: SUBJECT, idempotencyKey: 'pending-refund' };

    const first = await env.billfn.refundCharge(input);
    expect(env.refundCharge).toHaveBeenCalledWith(expect.objectContaining({ acceptsPendingResult: true }));
    expect(first.ok && first.data).toMatchObject({
      operationStatus: 'unknown',
      refund: { status: 'pending', providerRefundId: 'ref_pending' }
    });
    const [stored] = await env.refunds();
    expect(stored).toMatchObject({ status: 'pending', operationStatus: 'unknown', providerRefundId: 'ref_pending' });
    const retry = await env.billfn.refundCharge(input);
    expect(retry.ok && retry.data.refund).toMatchObject({ id: stored!.id, status: 'pending' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });

    await env.deliver([refundEvent('evt_pending_refund', env.charge, { providerRefundId: 'ref_pending', outcome })]);

    expect(await env.refunds()).toMatchObject([{
      id: stored!.id,
      status: outcome,
      operationStatus: outcome === 'succeeded' ? 'applied' : 'unknown'
    }]);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unknown', 'before'],
    ['unknown', 'after'],
    ['applied', 'before'],
    ['applied', 'after']
  ] as const)('keeps a %s dispatch status received %s a refund success superseded by a failure', async (operationStatus, when) => {
    const env = await setup();
    const answer = heldAnswer(env);
    const input = { subject: SUBJECT, idempotencyKey: 'pending-refund' };
    const sent = env.billfn.refundCharge(input);
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const [refund] = await env.refunds();
    const providerRefundId = 'ref_superseded';
    if (when === 'before') {
      answer({ operationStatus, providerRefundId });
      await sent;
    }

    await env.deliver([refundEvent(
      'evt_refund_success', env.charge, { providerRefundId, outcome: 'succeeded', billfnRefundId: refund!.id },
      '2026-11-30T10:00:00.000Z'
    )]);
    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded', operationStatus: 'applied' });
    await env.deliver([refundEvent(
      'evt_refund_failure', env.charge, { providerRefundId, outcome: 'failed', billfnRefundId: refund!.id },
      '2026-11-30T11:00:00.000Z'
    )]);

    if (when === 'after') {
      answer({ operationStatus, providerRefundId });
      const result = await sent;
      expect(result.ok && result.data.refund).toMatchObject({ status: 'failed', operationStatus });
    }

    if (when === 'before' && operationStatus === 'unknown') {
      // An older worker can write both settlements without clearing the earlier success projection.
      const [ledger] = await env.rows<{ id: string; entries: Record<string, { operationStatus: string }> }>('refundLedgers');
      ledger!.entries[refund!.id]!.operationStatus = 'applied';
      await env.db.updateMany({
        model: 'refundLedgers',
        where: [{ field: 'id', operator: 'eq', value: ledger!.id }],
        data: { entries: ledger!.entries },
        namespace: 'billfn'
      });
      await env.db.updateMany({
        model: 'refunds',
        where: [{ field: 'id', operator: 'eq', value: refund!.id }],
        data: { operationStatus: 'applied' },
        namespace: 'billfn'
      });
    }

    const retry = await env.billfn.refundCharge(input);
    expect(retry.ok && retry.data.refund).toMatchObject({ id: refund!.id, status: 'failed', operationStatus });
    expect((await env.refunds())[0]).toMatchObject({ status: 'failed', operationStatus });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('marks a refund failed when the provider refuses it before accepting, and its key answers that refund', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(
      createBillFnError({
        code: 'BILLFN_PROVIDER_ERROR',
        message: 'Dodo request failed with status 422',
        details: { status: 422, refundDispatch: 'refused' }
      })
    );

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'refused-key' })).rejects.toMatchObject({
      code: 'BILLFN_PROVIDER_ERROR'
    });
    const [stored] = await env.refunds();
    expect(stored).toMatchObject({
      status: 'failed',
      metadata: {
        dispatchError: { code: 'BILLFN_PROVIDER_ERROR', message: 'Dodo request failed with status 422', refundDispatch: 'refused' }
      }
    });

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'refused-key' });
    expect(retried.ok && retried.data.refund).toMatchObject({ id: stored!.id, status: 'failed' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    // A failed refund does not hold the charge: a new key refunds it.
    const fresh = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'second-try' });
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('scopes a key to its billing account', async () => {
    const other = { principalId: 'other_user' };
    const env = await setup([SUBJECT, other]);

    const mine = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'shared-key' });
    const theirs = await env.billfn.refundCharge({ subject: other, idempotencyKey: 'shared-key' });

    expect(mine.ok && theirs.ok).toBe(true);
    if (!mine.ok || !theirs.ok) {
      throw new Error('expected two refunds');
    }
    expect(theirs.data.refund.id).not.toBe(mine.data.refund.id);
    expect(theirs.data.refund.providerChargeId).toBe(env.charges[1]);
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it.each(['authorization', 'ledger admission'] as const)('can switch the paid source during refund %s without changing the keyed target', async (phase) => {
    let repair: (() => Promise<void>) | undefined;
    const authorize = vi.fn(async () => {
      if (phase === 'authorization') await repair?.();
      return true;
    });
    const env = await setup([SUBJECT], { auth: { resolveSubject: () => SUBJECT }, refunds: { authorize } });
    const [target] = await env.rows<BillFnSubscription>('subscriptions');
    if (!target) throw new Error('expected subscription');
    const lifetimeId = 'test-lifetime-subscription';
    const subscription = {
      ...target,
      id: lifetimeId,
      priceId: 'test-retired-lifetime-price',
      providerSubscriptionId: 'test-lifetime-provider-subscription',
      providerChargeId: 'test-lifetime-charge',
      currentPeriodEnd: undefined,
      metadata: undefined
    };
    await env.db.create({ model: 'subscriptions', data: subscription, namespace: 'billfn' });
    const repairSnapshot = vi.fn(async () => {
      repair = undefined;
      const paid = await env.billfn.recomputeEntitlements(target.billingAccountId);
      expect(paid?.sourceEventId).toContain(lifetimeId);
    });
    repair = repairSnapshot;
    env.hooks.beforeCreate = async ({ model }) => {
      if (phase === 'ledger admission' && model === 'refundLedgers') await repair?.();
    };

    const input = { subscriptionId: target.id, providerChargeId: env.charge, idempotencyKey: 'test-repair-refund' };
    const request = () => env.billfn.router.handle(new Request('https://billfn.example.test/billfn/subscriptions/refund', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input)
    }));
    const response = await request();
    expect(response.status).toBe(200);
    const expectedTarget = { subscriptionId: target.id, providerChargeId: env.charge };
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining(expectedTarget));
    expect(env.refundCharge).toHaveBeenCalledWith(expect.objectContaining({
      subscription: expect.objectContaining({ id: target.id }), providerChargeId: env.charge
    }));
    const [refund] = await env.refunds();
    expect(refund).toMatchObject(expectedTarget);
    expect(await (await request()).json()).toMatchObject({ ok: true, data: { refund: { id: refund?.id, ...expectedTarget } } });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(repairSnapshot).toHaveBeenCalledTimes(1);
  });

  it('requires a subscription for a fresh refund of a charge shared by two providers', async () => {
    const authorize = vi.fn(() => true);
    const env = await setup([SUBJECT], { auth: { resolveSubject: () => SUBJECT }, refunds: { authorize } });
    const [subscription] = await env.rows<BillFnSubscription>('subscriptions');
    const input = { subject: SUBJECT, providerChargeId: env.charge, mode: 'custom' as const, amount: 100 };
    const first = await env.billfn.refundCharge({ ...input, idempotencyKey: 'original-refund' });
    if (!first.ok || !subscription) {
      throw new Error('expected a refund of the original subscription');
    }
    expect(first.data.refund.subscriptionId).toBe(subscription.id);

    await env.db.create({
      model: 'subscriptions',
      data: {
        ...subscription,
        id: 'apple-subscription',
        provider: 'apple',
        providerSubscriptionId: 'apple-original-transaction',
        status: 'canceled',
        updatedAt: '2026-11-30T10:00:00.000Z'
      },
      namespace: 'billfn'
    });

    const response = await env.billfn.router.handle(
      new Request('https://billfn.example.test/billfn/subscriptions/refund', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerChargeId: env.charge, mode: 'custom', amount: 100, idempotencyKey: 'fresh-refund' })
      })
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'BILLFN_CONFLICT', details: { reason: 'refund_charge_ambiguous' } }
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await env.refunds()).toHaveLength(1);

    const replay = await env.billfn.refundCharge({ ...input, idempotencyKey: 'original-refund' });
    expect(replay.ok && replay.data.refund).toMatchObject({ id: first.data.refund.id, subscriptionId: subscription.id });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    const explicit = await env.billfn.refundCharge({ ...input, subscriptionId: subscription.id, idempotencyKey: 'fresh-refund' });
    expect(explicit.ok && explicit.data.refund).toMatchObject({ provider: 'dodo', subscriptionId: subscription.id });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['empty', ''],
    ['longer than 200 characters', 'k'.repeat(201)],
    ['non-ASCII', 'remboursé'],
    ['a control character', 'line\nbreak'],
    ['not a string', 42]
  ])('refuses a key that is %s before anything is written', async (_name, idempotencyKey) => {
    const env = await setup();

    await expect(
      env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: idempotencyKey as string })
    ).rejects.toMatchObject({ code: 'BILLFN_VALIDATION_ERROR' });
    expect(env.refundCharge).not.toHaveBeenCalled();
    expect(await env.refunds()).toHaveLength(0);
  });

  it('accepts a 200-character key', async () => {
    const env = await setup();

    const refunded = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: '~'.repeat(200) });

    expect(refunded.ok && refunded.data.refund.idempotencyKey).toBe('~'.repeat(200));
  });

  it('creates a new refund for every call without a key', async () => {
    const env = await setup();

    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });

    expect(env.refundCharge).toHaveBeenCalledTimes(2);
    const stored = await env.refunds();
    expect(stored).toHaveLength(2);
    expect(stored.every((refund) => refund.status === 'succeeded' && refund.idempotencyKey === undefined)).toBe(true);
  });
});

describe('repeated full refunds', () => {
  it('refuses a second full refund of a refunded charge with 409 and no provider call', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'again' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'full' })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });

    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await env.refunds()).toHaveLength(1);
  });

  it('refuses a full refund while a full refund of the charge is pending', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });

    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('dispatches partial refunds within the balance and refuses a full refund once they add up to the charge', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      return { operationStatus: 'applied', providerRefundId: `ref_partial_${input.amount}` };
    });

    const first = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500 });
    const second = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 400 });
    expect(first.ok && second.ok).toBe(true);
    expect(env.refundCharge).toHaveBeenCalledTimes(2);

    // 900 of 1200 refunded: a full refund of the rest is still sent.
    env.refundCharge.mockRejectedValueOnce(refused());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    expect(env.refundCharge).toHaveBeenCalledTimes(3);

    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    expect(env.refundCharge).toHaveBeenCalledTimes(4);
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'partial_refunds_cover_charge' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(4);
  });

  it('sends exactly one of two concurrent full refunds with different keys and refuses the other', async () => {
    const env = await setup();

    const results = await Promise.allSettled([
      env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'tab-1' }),
      env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'tab-2' })
    ]);

    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const [rejected] = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected?.reason).toMatchObject({ code: 'BILLFN_CONFLICT', details: { reason: 'charge_fully_refunded' } });
    const rows = await env.refunds();
    expect(rows.filter((row) => row.status === 'succeeded')).toHaveLength(1);
    expect(rows.filter((row) => row.status !== 'succeeded')).toEqual(
      rows.length === 1 ? [] : [expect.objectContaining({ status: 'failed', metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) } })]
    );
  });

  it('refuses a full refund when a settlement revives a former full refund between its ledger read and its admission', async () => {
    const env = await setup();
    // The provider left the first full refund to the customer: it does not hold the charge.
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'requires_action' });
    await env.billfn.refundCharge({ subject: SUBJECT });
    let revived = false;
    env.hooks.afterCreate = (args) => {
      if (args.model === 'refunds' && args.data?.idempotencyKey === 'second') {
        env.hooks.afterCreate = undefined;
        env.hooks.afterFindOne = async (read) => {
          if (read.model === 'refundLedgers' && !revived) {
            revived = true;
            // The customer's refund settles after this admission read the ledger and before it is written.
            await env.deliver([transactionEvent('evt_customer_refund', env.charge)]);
          }
        };
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'second' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });

    expect(revived).toBe(true);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    const rows = await env.refunds();
    expect(rows.find((row) => !row.idempotencyKey)).toMatchObject({ status: 'succeeded', operationStatus: 'applied' });
    expect(rows.find((row) => row.idempotencyKey === 'second')).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) }
    });
  });

  it('refuses a full refund when a partial refund covering the charge is admitted between its ledger read and its admission', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      return { operationStatus: 'applied', providerRefundId: `ref_partial_${input.amount}` };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });
    let covered = false;
    env.hooks.afterCreate = (args) => {
      if (args.model === 'refunds' && args.data?.idempotencyKey === 'full') {
        env.hooks.afterCreate = undefined;
        env.hooks.afterFindOne = async (read) => {
          if (read.model === 'refundLedgers' && !covered) {
            covered = true;
            const rest = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 1000 });
            expect(rest.ok && rest.data.refund.status).toBe('succeeded');
          }
        };
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'full' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'partial_refunds_cover_charge' }
    });

    expect(covered).toBe(true);
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
    expect((await env.refunds()).find((row) => row.idempotencyKey === 'full')).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) }
    });
  });

  it('answers a full refund of another charge whose key a concurrent call used with 409, leaving that charge free', async () => {
    const env = await setup();
    const renewal = 'pay_renewal_charge';
    const setCharge = (providerChargeId: string) =>
      env.db.updateMany({ model: 'subscriptions', where: [], data: { providerChargeId }, namespace: 'billfn' });
    await setCharge(renewal);
    env.hooks.beforeCreate = async (args) => {
      if (args.model === 'refunds' && args.data?.providerChargeId === renewal) {
        // A call with this key for the first charge writes and sends first.
        env.hooks.beforeCreate = undefined;
        await setCharge(env.charge);
        const first = await env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: env.charge, idempotencyKey: 'shared' });
        expect(first.ok && first.data.refund.status).toBe('succeeded');
        await setCharge(renewal);
      }
    };

    await expect(
      env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: renewal, idempotencyKey: 'shared' })
    ).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', details: { reason: 'idempotency_key_reused' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    const renewed = await env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: renewal, idempotencyKey: 'fresh' });
    expect(renewed.ok && renewed.data.refund).toMatchObject({ status: 'succeeded', providerChargeId: renewal });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('records a refund whose call stopped before its admission as not sent, and the stalled call never sends it', async () => {
    let now = Date.parse('2026-11-30T09:00:00.000Z');
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    let resume: (() => void) | undefined;
    env.hooks.afterCreate = (args) => {
      if (args.model === 'refunds' && args.data?.idempotencyKey === 'stalled') {
        env.hooks.afterCreate = undefined;
        return new Promise<void>((resolve) => {
          resume = resolve;
        });
      }
    };
    const stalled = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'stalled' });
    await vi.waitFor(() => expect(resume).toBeDefined());

    // Within the bound its key answers the refund as in progress.
    const early = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'stalled' });
    expect(early.ok && early.data.refund).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    now += 61_000;
    const late = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'stalled' });
    expect(late.ok && late.data.refund).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) }
    });
    const fresh = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'fresh' });
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');

    resume!();
    await expect(stalled).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', details: { reason: 'refund_not_sent' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect((await env.refunds()).find((row) => row.idempotencyKey === 'stalled')).toMatchObject({ status: 'failed' });
  });

  it('keeps the charge for a refund admitted for dispatch that never answered, and never sends it again', async () => {
    let now = Date.parse('2026-11-30T09:00:00.000Z');
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'sent' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));

    now += 600_000;
    const replayed = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'sent' });
    expect(replayed.ok && replayed.data.refund).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'other' })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('marks a full refund failed and not sent when its admission cannot be written, freeing the charge', async () => {
    const env = await setup();
    env.hooks.beforeCreate = (args) => {
      if (args.model === 'refundLedgers') {
        env.hooks.beforeCreate = undefined;
        throw new Error('ledger store unavailable');
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'first' })).rejects.toThrow('ledger store unavailable');
    expect(env.refundCharge).not.toHaveBeenCalled();
    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) }
    });

    const fresh = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'second' });
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('refuses a full refund once a partial refund whose answer was lost covers the total read before it was sent', async () => {
    const env = await setup();
    env.refundCharge.mockImplementationOnce(async (input) => {
      await input.recordChargeTotal?.(1200);
      throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Dodo did not answer', details: { refundDispatch: 'unknown' } });
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 1200 })).rejects.toBeDefined();
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'partial_refunds_cover_charge' }
    });
    await env.deliver([refundEvent('evt_whole', env.charge, { providerRefundId: 'ref_whole', outcome: 'succeeded', amount: 1200 })]);
    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_whole' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      details: { reason: 'partial_refunds_cover_charge' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('keeps keys that differ only in case apart, with no index on the raw key', async () => {
    const env = await setup();

    const lower = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100, idempotencyKey: 'case-key' });
    const upper = await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100, idempotencyKey: 'Case-Key' });

    expect(lower.ok && upper.ok).toBe(true);
    expect(lower.ok && upper.ok && lower.data.refund.id !== upper.data.refund.id).toBe(true);
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
    const refunds = getSchema().schemas.find((table) => table.modelName === 'refunds');
    expect(refunds?.indexes?.some((index) => index.fields.includes('idempotencyKey'))).toBe(false);
  });
});

describe('refund settlement by provider refund events', () => {
  it('settles a pending refund whose outcome was unknown by its charge, adding the provider refund id', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'timed-out' })).rejects.toBeDefined();

    await env.deliver([refundEvent('evt_refund_ok', env.charge, { providerRefundId: 'ref_late', outcome: 'succeeded' })]);

    const [settled] = await env.refunds();
    expect(settled).toMatchObject({ status: 'succeeded', operationStatus: 'applied', providerRefundId: 'ref_late' });
    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'timed-out' });
    expect(retried.ok && retried.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('releases a full refund whose answer was lost by its own failed event, and a fresh full refund is sent once', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });

    await env.deliver([refundEvent('evt_refund_failed', env.charge, { providerRefundId: 'ref_lost', outcome: 'failed', amount: 1200 })]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed', providerRefundId: 'ref_lost' });
    const again = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(again.ok && again.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('settles neither of two refunds whose answers were lost by an event naming an unknown id that agrees with one', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    env.refundCharge.mockImplementationOnce(async (input) => {
      await input.recordChargeTotal?.(1200);
      throw unknownOutcome();
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 1200 })).rejects.toBeDefined();

    // The full refund's own failure: its amount agrees only with the custom refund of the whole charge, but it could
    // be either refund's.
    await env.deliver([refundEvent('evt_unknown_failed', env.charge, { providerRefundId: 'ref_unknown', outcome: 'failed', amount: 1200 })]);

    const rows = await env.refunds();
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'pending' && row.providerRefundId === undefined)).toBe(true);
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('settles the pending refund of the charge an event without a refund id names, as Apple REFUND does', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });

    await env.deliver([transactionEvent('evt_apple_refund', env.charge)]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', operationStatus: 'applied' });
    // The partial refund that was answered keeps its own status.
    expect(rows.find((row) => row.mode === 'custom')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_1' });
  });

  it('follows a failed refund event for a refund the dispatch answer recorded as succeeded', async () => {
    const env = await setup();
    const refunded = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(refunded.ok && refunded.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_1' });

    await env.deliver([refundEvent('evt_failed_later', env.charge, { providerRefundId: 'ref_1', outcome: 'failed' })]);

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: { providerEventId: 'evt_failed_later', outcome: 'failed' } }
    });
  });

  it('keeps the settlement of a newer event when an older one arrives after it', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    await env.deliver([
      refundEvent('evt_newer', env.charge, { providerRefundId: 'ref_1', outcome: 'failed' }, '2026-11-30T12:00:00.000Z')
    ]);
    await env.deliver([
      refundEvent('evt_older', env.charge, { providerRefundId: 'ref_1', outcome: 'succeeded' }, '2026-11-30T11:00:00.000Z')
    ]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed' });
  });

  it('does not settle a refund the event does not name when the charge has no pending refund', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });

    await env.deliver([refundEvent('evt_other', env.charge, { providerRefundId: 'ref_dashboard', outcome: 'failed' })]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_1' });
  });

  it.each([
    ['failed', 'applied', undefined],
    ['failed', 'requires_action', undefined],
    ['failed', 'requires_action', 'refunds'],
    ['failed', 'requires_action', 'refundLedgers'],
    ['succeeded', 'requires_action', undefined]
  ] as const)('keeps an early %s settlement on a late %s answer (failing model: %s)', async (outcome, operationStatus, failingModel) => {
    const env = await setup();
    const answer = heldAnswer(env);
    const input = { subject: SUBJECT, idempotencyKey: 'slow-answer' };
    const pending = env.billfn.refundCharge(input);
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));

    const billfnRefundId = await fullRefundId(env);
    await env.deliver([refundEvent('evt_fast', env.charge, { billfnRefundId, outcome, scope: 'transaction' })]);
    expect((await env.refunds())[0]).toMatchObject({
      status: outcome,
      operationStatus: outcome === 'succeeded' ? 'applied' : 'unknown'
    });
    if (failingModel) {
      env.hooks.beforeUpdateMany = ({ model }) => {
        if (model === failingModel) {
          throw new Error('refund write unavailable');
        }
      };
    }
    answer({
      operationStatus,
      providerRefundId: 'ref_slow',
      ...(operationStatus === 'requires_action' ? { clientAction: { type: 'manage-subscription' } } : {})
    });

    const expected = {
      status: outcome,
      operationStatus: outcome === 'succeeded' ? 'applied' : operationStatus,
      providerRefundId: 'ref_slow'
    };
    const result = await pending;
    expect(result).toMatchObject({ ok: true, data: { refund: expected, operationStatus: expected.operationStatus } });
    expect(result).not.toHaveProperty('data.clientAction');
    expect(result).not.toHaveProperty('data.refund.clientAction');

    env.hooks.beforeUpdateMany = undefined;
    // After a ledger failure the answer was returned but only the earlier settlement could be saved.
    const storedAnswer = failingModel === 'refundLedgers' ? { status: outcome, operationStatus: 'unknown' } : expected;
    const replay = await env.billfn.refundCharge(input);
    expect(replay).toMatchObject({ ok: true, data: { refund: storedAnswer, operationStatus: storedAnswer.operationStatus } });
    expect(replay).not.toHaveProperty('data.clientAction');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect((await env.refunds())[0]?.clientAction).toBeUndefined();
    expect((await env.refunds())[0]).toMatchObject(storedAnswer);
  });

  it('omits a nullable action read from the refund row', async () => {
    const env = await setup();
    env.hooks.afterFindOne = ({ model }, found) => {
      if (model === 'refunds' && found) {
        Object.assign(found, { clientAction: null });
      }
    };

    const result = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(result).toMatchObject({ ok: true, data: { refund: { status: 'succeeded' } } });
    expect(result).not.toHaveProperty('data.clientAction');
    expect(result).not.toHaveProperty('data.refund.clientAction');
  });

  it('returns the newer settlement observed before a failed refund row update', async () => {
    const env = await setup();
    const answer = heldAnswer(env);
    const input = { subject: SUBJECT, idempotencyKey: 'settlement-during-projection' };
    const pending = env.billfn.refundCharge(input);
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));

    const billfnRefundId = await fullRefundId(env);
    await env.deliver([refundEvent('evt_failed_first', env.charge, { billfnRefundId, outcome: 'failed', scope: 'transaction' })]);
    env.hooks.afterFindOne = async ({ model }) => {
      if (model === 'refunds') {
        env.hooks.afterFindOne = undefined;
        await env.deliver([
          refundEvent(
            'evt_succeeded_later',
            env.charge,
            { billfnRefundId, outcome: 'succeeded', scope: 'transaction' },
            '2026-11-30T11:00:00.000Z'
          )
        ]);
        env.hooks.beforeUpdateMany = ({ model: updatedModel }) => {
          if (updatedModel === 'refunds') {
            throw new Error('refund write unavailable');
          }
        };
      }
    };
    answer({ operationStatus: 'applied', providerRefundId: 'ref_late', raw: { unpersisted: 1n } });

    const expected = { ok: true, data: { refund: { status: 'succeeded' }, operationStatus: 'applied' } };
    const result = await pending;
    expect(result).toMatchObject(expected);
    expect(() => JSON.stringify(result)).not.toThrow();
    env.hooks.beforeUpdateMany = undefined;
    await expect(env.billfn.refundCharge(input)).resolves.toMatchObject(expected);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('returns the customer action until a refund settles', async () => {
    const env = await setup();
    const clientAction = { type: 'manage-subscription' } as const;
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'requires_action', providerRefundId: 'ref_action', clientAction });
    const input = { subject: SUBJECT, idempotencyKey: 'needs-action' };

    await expect(env.billfn.refundCharge(input)).resolves.toMatchObject({
      ok: true,
      data: { refund: { status: 'requires_action', clientAction }, clientAction }
    });
    await env.deliver([refundEvent('evt_action_failed', env.charge, { providerRefundId: 'ref_action', outcome: 'failed' })]);

    const replay = await env.billfn.refundCharge(input);
    expect(replay).toMatchObject({ ok: true, data: { refund: { status: 'failed' } } });
    expect(replay.ok && replay.data.clientAction).toBeUndefined();
    expect(replay.ok && replay.data.refund.clientAction).toBeUndefined();
  });
});

describe('refund events that do not identify one refund', () => {
  it('settles each of two overlapping partial refunds by its own event, once the answers name them', async () => {
    const env = await setup();
    const answerA = heldAnswer(env);
    const answerB = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500, idempotencyKey: 'part-a' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 400, idempotencyKey: 'part-b' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));

    // B's event arrives first, while both answers are on their way: it is kept until one names ref_b.
    const eventB = refundEvent('evt_b', env.charge, { providerRefundId: 'ref_b', outcome: 'failed', amount: 400, partial: true });
    await expect(env.deliverRetried([eventB])).resolves.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    answerA({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    answerB({ operationStatus: 'applied', providerRefundId: 'ref_b' });
    const [resultA, resultB] = await Promise.all([refundA, refundB]);
    expect(resultA.ok && resultA.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_a' });
    expect(resultB.ok && resultB.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_b' });
    await env.deliver([eventB]);

    // A's event arrives after both answers.
    await env.deliver([
      refundEvent('evt_a', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 500, partial: true })
    ]);
    const rows = await env.refunds();
    expect(rows.find((row) => row.amount === 500)).toMatchObject({ status: 'failed', providerRefundId: 'ref_a' });
    expect(rows.find((row) => row.amount === 400)).toMatchObject({ status: 'failed', providerRefundId: 'ref_b' });
  });

  it('keeps an event that could be either of two refunds in flight until their answers name its refund', async () => {
    const env = await setup();
    const answerA = heldAnswer(env);
    const answerB = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));

    const either = refundEvent('evt_either', env.charge, { providerRefundId: 'ref_y', outcome: 'failed', amount: 300 });
    await expect(env.deliverRetried([either])).resolves.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: true,
      details: { reason: 'refund_settlement_uncorrelated' }
    });
    expect((await env.refunds()).every((row) => row.status === 'pending' && !row.providerRefundId)).toBe(true);

    answerA({ operationStatus: 'applied', providerRefundId: 'ref_x' });
    answerB({ operationStatus: 'applied', providerRefundId: 'ref_y' });
    await Promise.all([refundA, refundB]);
    // The provider delivers the same event again.
    await env.deliver([either]);
    const rows = await env.refunds();
    expect(rows.find((row) => row.providerRefundId === 'ref_x')).toMatchObject({ status: 'succeeded' });
    expect(rows.find((row) => row.providerRefundId === 'ref_y')).toMatchObject({ status: 'failed' });
  });

  /**
   * Two partial refunds of 300 await their answers; at t+119 s an event names `ref_y`. While the settlement reads the
   * charge ledger, the clock passes both answer windows and, when `named`, B's answer records `ref_y`.
   */
  async function eventMeetsAnswerDuringLedgerRead(named: boolean) {
    let now = Date.parse(ADMITTED_AT);
    const tracked: string[] = [];
    const metrics = { track: (event: string) => void tracked.push(event) };
    const env = await setup([SUBJECT], { now: () => new Date(now), metrics: metrics as never });
    heldAnswer(env);
    const answerB = heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
    const event = refundEvent('evt_y', env.charge, { providerRefundId: 'ref_y', outcome: 'failed', amount: 300 }, new Date(now + 5_000).toISOString());
    now += 119_000;
    let armed = true;
    env.hooks.afterFindOne = async (args) => {
      if (armed && args.model === 'refundLedgers') {
        armed = false;
        if (named) {
          answerB({ operationStatus: 'applied', providerRefundId: 'ref_y' });
          await refundB;
        }
        now += 2_000;
      }
    };
    return { env, event, tracked, disarm: () => (env.hooks.afterFindOne = undefined), wasRead: () => !armed };
  }

  // CodeRabbit PRRT_kwDOP-e7KM6-KVk7: a terminal decision is never made on a ledger read before the decision clock.
  it('settles the refund an answer names while the event reads the ledger, rather than deciding the event ambiguous on that read', async () => {
    const { env, event, tracked, disarm, wasRead } = await eventMeetsAnswerDuringLedgerRead(true);
    await expect(env.deliverRetried([event])).resolves.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    expect(wasRead()).toBe(true);
    disarm();
    expect(tracked.some((name) => name.endsWith('refund.settlement.ambiguous'))).toBe(false);
    await env.deliver([event]);
    const rows = await env.refunds();
    expect(rows.find((row) => row.providerRefundId === 'ref_y')).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_y' }) }
    });
    expect(rows.find((row) => row.providerRefundId !== 'ref_y')).toMatchObject({ status: 'pending' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('still decides an event ambiguous once neither refund it could be has answered within its window', async () => {
    const { env, event, tracked, disarm, wasRead } = await eventMeetsAnswerDuringLedgerRead(false);
    await expect(env.deliverRetried([event])).resolves.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    expect(wasRead()).toBe(true);
    disarm();
    await env.deliver([event]);
    expect(tracked.some((name) => name.endsWith('refund.settlement.ambiguous'))).toBe(true);
    expect((await env.refunds()).every((row) => row.status === 'pending' && !row.providerRefundId && !row.metadata?.billfnSettlement)).toBe(true);
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  // Delta review (gpt-6.2-sol): the conditional update that settles a chosen refund decides by its own pre-read clock too.
  it.each([
    ['still awaits its answer', 119_000, 2_000],
    ['answers after its window', 121_000, 0]
  ])('settles a lost-answer refund chosen by the first scan when another refund that %s answers while the settling update reads the ledger', async (_case, toUpdateRead, duringUpdateRead) => {
    let now = Date.parse(ADMITTED_AT);
    const tracked: string[] = [];
    const env = await setup([SUBJECT], { now: () => new Date(now), metrics: { track: (event: string) => void tracked.push(event) } as never });
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    // A's own failure, dated t+100 and delivered at t+120, once A's answer window has closed.
    const event = refundEvent('evt_a_failed', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }, new Date(now + 100_000).toISOString());
    now += 120_000;
    let answerB!: ReturnType<typeof heldAnswer>;
    let refundB!: Promise<unknown>;
    let reads = 0;
    let nested = false;
    env.hooks.afterFindOne = async (args) => {
      if (nested || args.model !== 'refundLedgers') {
        return;
      }
      reads += 1;
      nested = true;
      if (reads === 1) {
        // After the first scan's read: B is admitted at t+125, within the event's clock skew.
        now += 5_000;
        answerB = heldAnswer(env);
        refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });
        await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
        now += toUpdateRead; // t+244 (B still awaits its answer) or t+246 (its window has closed) at the update's read
      } else if (reads === 2) {
        answerB({ operationStatus: 'applied', providerRefundId: 'ref_b' });
        await refundB;
        now += duringUpdateRead;
      }
      nested = false;
    };
    if (duringUpdateRead) {
      // B still awaited its answer at the update's clock reading: the event is deferred, then settles on redelivery.
      await expect(env.deliverRetried([event])).resolves.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
      env.hooks.afterFindOne = undefined;
      await env.deliver([event]);
    } else {
      // The ledger changed under a decision to write nothing: it is made again on a fresh read, in the same delivery.
      await env.deliver([event]);
      env.hooks.afterFindOne = undefined;
    }
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(tracked.some((name) => name.endsWith('refund.settlement.ambiguous'))).toBe(false);
    const rows = await env.refunds();
    expect(rows.find((row) => row.amount === 300)).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_a_failed' }) }
    });
    expect(rows.find((row) => row.amount === 200)).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_b' });
    expect(rows.find((row) => row.amount === 200)?.metadata?.billfnSettlement).toBeUndefined();
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  // Delta review (gpt-6.2-sol): an answer recorded during the scan after both windows closed still names the refund.
  it('settles the refund a late answer names while the event reads the ledger after both answer windows closed', async () => {
    let now = Date.parse(ADMITTED_AT);
    const tracked: string[] = [];
    const env = await setup([SUBJECT], { now: () => new Date(now), metrics: { track: (event: string) => void tracked.push(event) } as never });
    heldAnswer(env);
    const answerB = heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
    const event = refundEvent('evt_y', env.charge, { providerRefundId: 'ref_y', outcome: 'failed', amount: 300 }, new Date(now + 5_000).toISOString());
    now += 121_000;
    let armed = true;
    env.hooks.afterFindOne = async (args) => {
      if (armed && args.model === 'refundLedgers') {
        armed = false;
        answerB({ operationStatus: 'applied', providerRefundId: 'ref_y' });
        await refundB;
      }
    };
    await env.deliver([event]);
    env.hooks.afterFindOne = undefined;
    expect(armed).toBe(false);
    expect(tracked.some((name) => name.endsWith('refund.settlement.ambiguous'))).toBe(false);
    const rows = await env.refunds();
    expect(rows.find((row) => row.providerRefundId === 'ref_y')).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_y' }) }
    });
    expect(rows.find((row) => row.providerRefundId !== 'ref_y')).toMatchObject({ status: 'pending' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('settles a refund the provider refused by the id it named, not a later full refund that timed out', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(
      createBillFnError({
        code: 'BILLFN_PROVIDER_ERROR',
        message: 'Dodo reported the refund as failed',
        details: { providerRefundId: 'ref_refused', refundDispatch: 'refused' }
      })
    );
    await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 })).rejects.toBeDefined();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([refundEvent('evt_refused_late', env.charge, { providerRefundId: 'ref_refused', outcome: 'failed' })]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.mode === 'custom')).toMatchObject({ status: 'failed', providerRefundId: 'ref_refused' });
    expect(rows.find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a timed-out full refund after partial refunds pending for an unmarked event the provider calls partial, and settles it by its marked one', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      return { operationStatus: 'applied', providerRefundId: `ref_partial_${input.amount}` };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 500 });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 400 });
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    const rest = refundEvent('evt_rest', env.charge, { providerRefundId: 'ref_rest', outcome: 'succeeded', amount: 300, partial: true });

    // Partial refunds reached the provider before it, so what the full refund refunded is not known: the unmarked
    // event is ambiguous, before and after their own events settle them, and is not retried.
    await env.deliver([rest]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    for (const amount of [500, 400]) {
      await env.deliver([
        refundEvent(`evt_partial_${amount}`, env.charge, { providerRefundId: `ref_partial_${amount}`, outcome: 'succeeded', amount })
      ]);
    }
    await env.deliver([rest]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_rest_marked', env.charge, {
        providerRefundId: 'ref_rest',
        outcome: 'succeeded',
        amount: 300,
        partial: true,
        billfnRefundId
      })
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({
      status: 'succeeded',
      providerRefundId: 'ref_rest'
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('does not release a timed-out full refund for a failed event of a partial refund it does not match', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([
      refundEvent('evt_dashboard', env.charge, { providerRefundId: 'ref_dashboard', outcome: 'failed', amount: 300, partial: true })
    ]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('releases a timed-out full refund by its failed event for what was left when it was sent, after a partial refund failed', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial' };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    await env.deliver([refundEvent('evt_partial_failed', env.charge, { providerRefundId: 'ref_partial', outcome: 'failed', amount: 300 })]);

    // The provider reports the full refund's own failure for the 900 the partial refund left when it was sent. Unmarked,
    // that is not what a full refund sent after a failed partial refund refunds, so it settles nothing.
    await env.deliver([refundEvent('evt_other_failed', env.charge, { providerRefundId: 'ref_other', outcome: 'failed', amount: 900 })]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    // The provider's refund record names the BillFn refund.
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_failed', env.charge, { providerRefundId: 'ref_full_unknown', outcome: 'failed', amount: 900, billfnRefundId })
    ]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.mode === 'full')).toMatchObject({ status: 'failed', providerRefundId: 'ref_full_unknown' });
    expect(rows.find((row) => row.mode === 'custom')).toMatchObject({ status: 'failed' });
    env.refundCharge.mockImplementation(async () => ({ operationStatus: 'applied', providerRefundId: 'ref_fresh' }));
    const fresh = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('keeps a timed-out full refund pending for an unmarked whole-charge event when a partial refund before it failed, and settles it by its marked one', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial' };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    await env.deliver([refundEvent('evt_partial_failed', env.charge, { providerRefundId: 'ref_partial', outcome: 'failed', amount: 300 })]);

    // The partial refund reached the provider and may have held 300 of the balance when the full refund ran, whatever
    // its later outcome, so an unmarked whole-charge event is ambiguous.
    await env.deliver([refundEvent('evt_unmarked_whole', env.charge, { providerRefundId: 'ref_other', outcome: 'succeeded', amount: 1200 })]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_whole', env.charge, { providerRefundId: 'ref_full_whole', outcome: 'succeeded', amount: 1200, billfnRefundId })
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({
      status: 'succeeded',
      providerRefundId: 'ref_full_whole'
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a timed-out full refund for an event matching only what a partial refund admitted after it would leave', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_later' };
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    // Admitted in the same millisecond as the full refund, after it.
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    now += 180_000;

    // Another provider refund of 900 fails: it is not the full refund, which would have returned 1200.
    await env.deliver([refundEvent('evt_other_900', env.charge, { providerRefundId: 'ref_other', outcome: 'failed', amount: 900 })]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    expect(rows.find((row) => row.mode === 'custom')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_partial_later' });
  });

  it('keeps a timed-out full refund pending for an unmarked failed event after a partial refund sent later, and releases it by its marked one', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial' };
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });

    // The partial refund reached the provider too, so the unmarked event is ambiguous.
    await env.deliver([refundEvent('evt_unmarked_failed', env.charge, { providerRefundId: 'ref_unmarked', outcome: 'failed', amount: 1200 })]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_failed', env.charge, { providerRefundId: 'ref_full_unknown', outcome: 'failed', amount: 1200, billfnRefundId })
    ]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.mode === 'full')).toMatchObject({ status: 'failed', providerRefundId: 'ref_full_unknown' });
    expect(rows.find((row) => row.mode === 'custom')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_partial' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps an event naming another refund while the only refund in flight awaits its answer', async () => {
    const env = await setup();
    const answer = heldAnswer(env);
    const pending = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'mine' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));

    const notMine = refundEvent('evt_not_mine', env.charge, { providerRefundId: 'ref_other', outcome: 'failed', partial: false });
    await expect(env.deliverRetried([notMine])).resolves.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: true,
      details: { reason: 'refund_settlement_uncorrelated' }
    });
    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'pending', operationStatus: 'unknown' })]);
    // The refund in flight still holds the charge.
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'second' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    answer({ operationStatus: 'applied', providerRefundId: 'ref_mine' });
    const result = await pending;
    expect(result.ok && result.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_mine' });
    await env.deliver([notMine]);
    const [stored] = await env.refunds();
    expect(stored).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_mine' });
    expect(stored!.metadata?.billfnSettlement).toBeUndefined();
  });

  it('leaves a refund pending after its answer window for an event of another refund the provider dated before it', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answer = heldAnswer(env);
    const pending = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'mine' });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));

    now += 121_000;
    // An older refund of the charge, settled 61 seconds before this one was admitted (beyond the clock skew allowed).
    const older = refundEvent(
      'evt_not_mine',
      env.charge,
      { providerRefundId: 'ref_other', outcome: 'succeeded', partial: false },
      new Date(Date.parse(ADMITTED_AT) - 61_000).toISOString()
    );
    await env.deliver([older]);
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    expect((await env.refunds())[0]!.providerRefundId).toBeUndefined();
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'second' })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });

    answer({ operationStatus: 'applied', providerRefundId: 'ref_mine' });
    await pending;
    const [stored] = await env.refunds();
    expect(stored).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_mine' });
    expect(stored!.metadata?.billfnSettlement).toBeUndefined();
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['says it is partial', { outcome: 'failed', partial: true }],
    ['names neither a refund nor an amount', { outcome: 'failed' }],
    ['reports the full amount', { outcome: 'succeeded', amount: 1200, partial: false }]
  ] as const)('does not settle a timed-out full refund by an event without a refund id that %s', async (_name, refund) => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([refundEvent('evt_some', env.charge, { ...refund })]);

    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'pending', operationStatus: 'unknown' })]);
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('settles a refund the provider left to the customer, and one it accepted without naming it', async () => {
    const env = await setup([SUBJECT, { principalId: 'second_user' }]);
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'requires_action' });
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'applied' });
    await env.billfn.refundCharge({ subject: SUBJECT });
    await env.billfn.refundCharge({ subject: { principalId: 'second_user' } });
    expect(await env.refunds()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ providerChargeId: env.charges[0], status: 'requires_action' }),
        expect.objectContaining({ providerChargeId: env.charges[1], status: 'succeeded' })
      ])
    );

    await env.deliver([transactionEvent('evt_customer_refund', env.charges[0]!)]);
    await env.deliver([
      refundEvent('evt_accepted_failed', env.charges[1]!, { providerRefundId: 'ref_named_late', outcome: 'failed', amount: 1200, partial: false })
    ]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.providerChargeId === env.charges[0])).toMatchObject({ status: 'succeeded', operationStatus: 'applied' });
    expect(rows.find((row) => row.providerChargeId === env.charges[1])).toMatchObject({ status: 'failed', providerRefundId: 'ref_named_late' });
    // The failed refund no longer holds its charge.
    const again = await env.billfn.refundCharge({ subject: { principalId: 'second_user' } });
    expect(again.ok && again.data.refund.status).toBe('succeeded');
  });
});

describe('refund settlement through the charge ledger', () => {
  it('keeps a timed-out full refund pending when a failed event of a partial refund names its own id and no amount', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([
      refundEvent('evt_foreign_failed', env.charge, { providerRefundId: 'ref_foreign', outcome: 'failed', partial: true })
    ]);

    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'pending', operationStatus: 'unknown' })]);
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('settles every refund a whole-charge event names when a redelivery follows a lost row write', async () => {
    const env = await setup();
    env.refundCharge.mockResolvedValue({ operationStatus: 'requires_action' });
    await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'first' });
    await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'second' });
    const secondId = (await env.refunds()).find((row) => row.idempotencyKey === 'second')!.id;
    let failed = false;
    env.hooks.beforeUpdateMany = (args) => {
      // The second refund's row write fails once, after the ledger recorded the settlement of both.
      if (args.model === 'refunds' && !failed && args.where?.some((clause) => clause.value === secondId)) {
        failed = true;
        throw new Error('refund store unavailable');
      }
    };
    const whole = transactionEvent('evt_whole_charge', env.charge);

    await env.deliverRetried([whole]);
    expect(failed).toBe(true);
    await env.deliver([whole]);

    expect(await env.refunds()).toEqual([
      expect.objectContaining({ status: 'succeeded', operationStatus: 'applied' }),
      expect.objectContaining({ status: 'succeeded', operationStatus: 'applied' })
    ]);
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'third' })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });
});

describe('refund events deferred for an answer on every processing path', () => {
  async function accountSubscription(env: Awaited<ReturnType<typeof setup>>) {
    const [subscription] = await env.rows<BillFnSubscription>('subscriptions');
    return subscription!;
  }

  function stoppedRenewal(subscription: BillFnSubscription, providerEventId: string): BillFnParsedWebhookEvent {
    return {
      providerEventId,
      type: 'subscription.updated',
      signatureVerified: true,
      occurredAt: '2026-11-30T10:00:00.000Z',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerSubscriptionId: subscription.providerSubscriptionId,
        providerChargeId: subscription.providerChargeId,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        autoRenew: false
      },
      raw: { type: 'subscription.updated' }
    };
  }

  it('retries a queued event until an answer names its refund, applying its billing state meanwhile', async () => {
    let now = Date.parse('2026-11-30T09:00:00.000Z');
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const env = await setup([SUBJECT], { queue, now: () => new Date(now) });
    const worker = createBillFnReconciliationWorker(env.billfnConfig);
    const answerA = heldAnswer(env);
    const answerB = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));

    const subscription = await accountSubscription(env);
    await env.deliver([
      {
        ...stoppedRenewal(subscription, 'evt_either'),
        type: 'refund.failed',
        providerChargeId: env.charge,
        refund: { providerRefundId: 'ref_y', outcome: 'failed', amount: 300 }
      }
    ]);
    await expect(worker.runNext()).rejects.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    expect((await accountSubscription(env)).autoRenew).toBe(false);
    expect((await env.refunds()).every((row) => row.status === 'pending')).toBe(true);

    answerA({ operationStatus: 'applied', providerRefundId: 'ref_x' });
    answerB({ operationStatus: 'applied', providerRefundId: 'ref_y' });
    await Promise.all([refundA, refundB]);
    now += 15_000;
    await expect(worker.runNext()).resolves.toMatchObject({ status: 'succeeded' });

    const rows = await env.refunds();
    expect(rows.find((row) => row.providerRefundId === 'ref_x')).toMatchObject({ status: 'succeeded' });
    expect(rows.find((row) => row.providerRefundId === 'ref_y')).toMatchObject({ status: 'failed' });
    expect(await worker.runNext()).toBeNull();
  });

  it('keeps a deferred event unprocessed in a notification history backfill and processes the others', async () => {
    const env = await setup([SUBJECT], { now: () => new Date('2026-11-30T09:00:00.000Z') });
    const answerA = heldAnswer(env);
    const answerB = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const refundB = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
    env.history.push(
      refundEvent('evt_either', env.charge, { providerRefundId: 'ref_y', outcome: 'failed', amount: 300 }),
      stoppedRenewal(await accountSubscription(env), 'evt_renewal')
    );

    const enqueued = await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    if (!enqueued.ok) {
      throw new Error('expected a job');
    }
    const ran = await env.billfn.runReconciliationJob({ jobId: enqueued.data.job.id });
    expect(ran.ok && ran.data.job.status).toBe('succeeded');

    expect((await accountSubscription(env)).autoRenew).toBe(false);
    const receipts = await env.rows<{ providerEventId: string; processedAt: string | null; processingJobId: string | null }>(
      'webhookReceipts'
    );
    expect(receipts.find((receipt) => receipt.providerEventId === 'evt_renewal')?.processedAt).toEqual(expect.any(String));
    expect(receipts.find((receipt) => receipt.providerEventId === 'evt_either')).toMatchObject({
      processedAt: null,
      processingJobId: null
    });
    answerA({ operationStatus: 'applied', providerRefundId: 'ref_x' });
    answerB({ operationStatus: 'applied', providerRefundId: 'ref_y' });
    await Promise.all([refundA, refundB]);
  });

  it.each([
    ['after its cursor moved on', undefined],
    ['after an explicitly retryable write conflict cleared', true],
    ['after a write conflict with default retryability cleared', false]
  ] as const)('settles a deferred history event without a queue %s', async (_case, retryable) => {
    const env = await setup([SUBJECT], { now: () => new Date('2026-11-30T09:00:00.000Z') });
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_unqueued', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));
    await backfill(env);
    expect(await env.rows('reconciliationCursors')).toEqual([expect.objectContaining({ cursor: HISTORY_END })]);

    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    if (retryable !== undefined) {
      env.hooks.beforeUpdateMany = ({ model }) => {
        if (model === 'refundLedgers') {
          throw createBillFnError({
            code: 'BILLFN_CONFLICT',
            message: 'Refund ledger contended',
            retryable: retryable || undefined,
            details: { reason: 'refund_ledger_contended' }
          });
        }
      };
      await backfill(env);
      expect(await deferredRetries(env)).toMatchObject([{ attempts: 1, status: 'failed', deferredHistoryRetry: 'unqueued' }]);
      env.hooks.beforeUpdateMany = undefined;
    }
    await backfill(env);

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_unqueued' }) }
    });
    expect(await env.rows('reconciliationCursors')).toEqual([expect.objectContaining({ cursor: HISTORY_END })]);
  });

  it.each([
    ['after a default backfill stored its cursor', true],
    ['before any default backfill stored a cursor', false]
  ])('settles a refund event an explicit backfill deferred without a queue at the next default backfill, %s', async (_label, stored) => {
    const env = await setup([SUBJECT], { now: () => new Date('2026-11-30T09:00:00.000Z') });
    const backfill = async (cursor?: string) => {
      const enqueued = await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo', cursor });
      if (!enqueued.ok) {
        throw new Error('expected a job');
      }
      const ran = await env.billfn.runReconciliationJob({ jobId: enqueued.data.job.id });
      expect(ran.ok && ran.data.job.status).toBe('succeeded');
    };
    if (stored) {
      await backfill();
      expect(await env.rows('reconciliationCursors')).toEqual([expect.objectContaining({ cursor: HISTORY_END })]);
    }
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_older', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));

    await backfill('history-older-page');
    // The cursor moves on past the page; the deferred event keeps its own job.
    expect(await env.rows('reconciliationCursors')).toEqual([expect.objectContaining({ cursor: HISTORY_END })]);

    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    await backfill();
    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_older' }) }
    });
  });

  it('settles a deferred history refund event without a queue after an overlapping default backfill moved the cursor on', async () => {
    const env = await setup([SUBJECT], { now: () => new Date('2026-11-30T09:00:00.000Z') });
    const run = async (cursor?: string) => {
      const enqueued = await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo', cursor });
      if (!enqueued.ok) {
        throw new Error('expected a job');
      }
      return env.billfn.runReconciliationJob({ jobId: enqueued.data.job.id });
    };
    await run();
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_overlap', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));
    // A default backfill reads the stored cursor's page and pauses before writing its cursor.
    const dodo = env.billfnConfig.providers.dodo!;
    const fetchPage = dodo.fetchNotificationHistory!.bind(dodo);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let reads = 0;
    dodo.fetchNotificationHistory = async (input) => {
      const page = await fetchPage(input);
      if ((reads += 1) === 1) {
        await paused;
      }
      return page;
    };
    const overlapping = run();
    await vi.waitFor(() => expect(reads).toBe(1));
    // An explicit backfill defers the event on an older page; the overlapping one then writes the later cursor.
    await run('history-older-page');
    resume();
    await overlapping;

    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    await run();

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_overlap' }) }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  async function storeMissingHistoryRetry(env: Awaited<ReturnType<typeof setup>>, id: string, providerEventId: string) {
    await env.db.create({
      model: 'reconciliationJobs',
      data: {
        id,
        kind: 'webhook-event',
        status: 'failed',
        provider: 'dodo',
        providerEventId,
        attempts: 1,
        deferredHistoryRetry: 'unqueued',
        createdAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z'
      },
      namespace: 'billfn'
    });
  }

  it('exhausts terminal history retries without a queue and processes a newer retry', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const run = async () => {
      now += 1_000;
      await backfill(env);
    };
    const terminalRetries = async () => (await deferredRetries(env)).filter((job) => job.id.startsWith('rcj_stuck_'));
    // Twenty older retries whose events can never be processed.
    for (let index = 0; index < 20; index += 1) {
      await storeMissingHistoryRetry(env, `rcj_stuck_${index}`, `evt_missing_${index}`);
    }
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_newer', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));
    await run();
    const exhausted = await terminalRetries();
    expect(exhausted).toHaveLength(20);
    for (const retry of exhausted) {
      expect(retry).toMatchObject({ attempts: 2, status: 'failed', deferredHistoryRetry: 'exhausted' });
    }
    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;

    await run();
    await run();

    expect(await terminalRetries()).toEqual(exhausted);
    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_newer' }) }
    });
  });

  it('keeps a terminal history retry eligible when its exhaustion write fails', async () => {
    const env = await setup();
    const retryId = 'test-history-retry';
    await storeMissingHistoryRetry(env, retryId, 'test-missing-receipt');

    env.hooks.beforeUpdateMany = ({ data }) => {
      if (data?.deferredHistoryRetry === 'exhausted') {
        throw new Error('Mark unavailable');
      }
    };
    await backfill(env);
    expect(await deferredRetries(env)).toMatchObject([{ id: retryId, attempts: 2, deferredHistoryRetry: 'unqueued' }]);

    env.hooks.beforeUpdateMany = undefined;
    await backfill(env);
    expect(await deferredRetries(env)).toMatchObject([{ id: retryId, attempts: 3, deferredHistoryRetry: 'exhausted' }]);
  });

  it('records its own job for a history refund event whose receipt an interrupted runner holds, without a queue', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const event = refundEvent('evt_history_claimed', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 });
    await env.deliverRetried([event]);
    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    // Another runner holds the receipt and is then interrupted.
    await env.db.updateMany({
      model: 'webhookReceipts',
      where: [],
      data: { processingJobId: 'job_interrupted', processingClaimedAt: new Date(now).toISOString() },
      namespace: 'billfn'
    });
    type Job = { id: string; kind: string; providerEventId?: string; createdAt: string };
    const eventJobs = async () =>
      (await env.rows<Job>('reconciliationJobs')).filter((job) => job.kind === 'webhook-event' && job.providerEventId === 'evt_history_claimed');
    const before = (await eventJobs()).map((job) => job.id);
    env.history.push(event);

    const enqueued = await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    if (!enqueued.ok) {
      throw new Error('expected a job');
    }
    await env.billfn.runReconciliationJob({ jobId: enqueued.data.job.id });

    const retry = (await eventJobs()).find((job) => !before.includes(job.id));
    expect(retry).toBeDefined();
    const backfill = async () => {
      const next = await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
      if (!next.ok) {
        throw new Error('expected a job');
      }
      await env.billfn.runReconciliationJob({ jobId: next.data.job.id });
    };
    const retryStatus = async () =>
      (await env.rows<Job & { status: string }>('reconciliationJobs')).find((job) => job.id === retry!.id)?.status;
    // While the interrupted runner's claim is fresh the retry cannot run, and stays to be run again, however often.
    for (let run = 0; run < 13; run += 1) {
      await backfill();
      expect(await retryStatus()).toBe('failed');
    }
    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded' });
    // The retry's own runner is then interrupted.
    await env.db.updateMany({
      model: 'reconciliationJobs',
      where: [{ field: 'id', value: retry!.id }],
      data: { status: 'running', updatedAt: new Date(now).toISOString() },
      namespace: 'billfn'
    });
    now += 60 * 60 * 1000;
    // The next backfill runs it once both claims have expired.
    await backfill();
    expect(await retryStatus()).toBe('succeeded');
    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_claimed' }) }
    });
  });

  it('retries a refund event a notification history backfill deferred as its own job, after the cursor moved on', async () => {
    let now = Date.parse('2026-11-30T09:00:00.000Z');
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const env = await setup([SUBJECT], { queue, now: () => new Date(now) });
    const worker = createBillFnReconciliationWorker(env.billfnConfig);
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_failed', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));

    await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'notification-history-backfill', status: 'succeeded' });
    // The history has moved past the event; only its own job can apply it now.
    env.history.length = 0;
    expect(await worker.runNext()).toBeNull();

    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded' });
    now += 15_000;
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'webhook-event', status: 'succeeded' });

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_failed' }) }
    });
    const receipts = await env.rows<{ providerEventId: string; processedAt: string | null }>('webhookReceipts');
    expect(receipts.find((receipt) => receipt.providerEventId === 'evt_history_failed')?.processedAt).toEqual(expect.any(String));
  });

  it('leaves a deferred history retry whose enqueue fails unqueued, so a later backfill queues it and it settles the refund', async () => {
    let now = Date.parse('2026-11-30T09:00:00.000Z');
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const enqueue = queue.enqueue.bind(queue);
    let refusedEnqueues = 0;
    queue.enqueue = (async (...args: Parameters<typeof enqueue>) => {
      if (args[1].type === 'webhook-event' && refusedEnqueues === 0) {
        refusedEnqueues += 1;
        throw new Error('queue unavailable');
      }
      return enqueue(...args);
    }) as typeof queue.enqueue;
    const env = await setup([SUBJECT], { queue, now: () => new Date(now) });
    const worker = createBillFnReconciliationWorker(env.billfnConfig);
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_enqueue_failed', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));

    await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    await expect(worker.runNext()).rejects.toThrow('queue unavailable');
    expect(refusedEnqueues).toBe(1);
    // Recorded, but never put on the queue: it is left for a backfill to queue.
    expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'unqueued' });

    // The history has moved past the event; only its own job can apply it now.
    env.history.length = 0;
    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    now += 16 * 60 * 1000;
    await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    for (let run = 0; run < 6; run += 1) {
      if ((await worker.runNext().catch(() => 'failed')) === null) {
        break;
      }
      now += 16 * 60 * 1000;
    }

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_enqueue_failed' }) }
    });
    expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'queued', status: 'succeeded' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });
});

describe('refund dispatch failures', () => {
  it('keeps a refund pending when the adapter does not say how far a provider error got, and fails one it never sent', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Bad gateway' }));
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'gateway' })).rejects.toBeDefined();
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending', operationStatus: 'unknown' });

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'gateway' });
    expect(retried.ok && retried.data.refund.status).toBe('pending');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    const second = await setup();
    second.refundCharge.mockRejectedValueOnce(createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'no charge' }));
    await expect(second.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    expect((await second.refunds())[0]).toMatchObject({ status: 'failed', metadata: { dispatchError: { refundDispatch: 'not_sent' } } });
  });
});

describe('refund settlement order', () => {
  it('keeps a newer settlement that lands while an older event is applied, with one clock reading for every write', async () => {
    const env = await setup([SUBJECT], { now: () => new Date('2026-11-30T09:00:00.000Z') });
    await env.billfn.refundCharge({ subject: SUBJECT });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let olderPaused = false;
    env.hooks.beforeUpdateMany = async (args) => {
      if (args.data?.metadata?.billfnSettlement?.providerEventId === 'evt_older' && !olderPaused) {
        olderPaused = true;
        await held;
      }
    };

    const older = env.deliver([
      refundEvent('evt_older', env.charge, { providerRefundId: 'ref_1', outcome: 'succeeded' }, '2026-11-30T11:00:00.000Z')
    ]);
    await vi.waitFor(() => expect(olderPaused).toBe(true));
    await env.deliver([
      refundEvent('evt_newer', env.charge, { providerRefundId: 'ref_1', outcome: 'failed' }, '2026-11-30T12:00:00.000Z')
    ]);
    release();
    await older;

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: { providerEventId: 'evt_newer' } }
    });
  });

  it("orders settlements by the provider's own event time when the adapter gives it", async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    await env.deliver([
      refundEvent('evt_failed', env.charge, { providerRefundId: 'ref_1', outcome: 'failed', occurredAt: '2026-11-30T12:00:00.000Z' })
    ]);
    // Read late, so its event time is later, but the provider issued it first.
    await env.deliver([
      refundEvent(
        'evt_succeeded_earlier',
        env.charge,
        { providerRefundId: 'ref_1', outcome: 'succeeded', occurredAt: '2026-11-30T11:00:00.000Z' },
        '2026-11-30T13:00:00.000Z'
      )
    ]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed' });
  });

  it('keeps a dated settlement when an event the provider did not date arrives after it', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    await env.deliver([
      refundEvent('evt_dated_failed', env.charge, { providerRefundId: 'ref_1', outcome: 'failed', occurredAt: '2026-11-30T12:00:00.000Z' })
    ]);
    // No provider time: its event time is only when it was read, which says nothing about when the provider issued it.
    await env.deliver([
      refundEvent('evt_undated', env.charge, { providerRefundId: 'ref_1', outcome: 'succeeded', occurredAt: undefined }, '2026-11-30T13:00:00.000Z')
    ]);

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: { providerEventId: 'evt_dated_failed' } }
    });
  });
});

describe('refund settlements the provider dated the same', () => {
  it.each([
    ['succeeded, then failed', ['succeeded', 'failed'] as const],
    ['failed, then succeeded', ['failed', 'succeeded'] as const]
  ])('keeps a full refund succeeded when events at one provider time arrive %s', async (_order, outcomes) => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    for (const outcome of outcomes) {
      await env.deliver([refundEvent(`evt_tied_${outcome}`, env.charge, { providerRefundId: 'ref_1', outcome, amount: 1200 })]);
    }

    expect((await env.refunds())[0]).toMatchObject({
      status: 'succeeded',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_tied_succeeded' }) }
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });
});

type LegacyRefundFixture = Partial<Omit<BillFnRefund, 'operationStatus'>> & Pick<BillFnRefund, 'id'> & {
  operationStatus?: BillFnRefund['operationStatus'] | 'pending';
};

/** Stores a refund as BillFn wrote it before charge ledgers existed: after its dispatch, with no dispatchReference. */
async function storeLegacyRefund(env: Awaited<ReturnType<typeof setup>>, refund: LegacyRefundFixture) {
  const [subscription] = await env.rows<BillFnSubscription>('subscriptions');
  await env.db.create({
    model: 'refunds',
    data: {
      billingAccountId: subscription!.billingAccountId,
      subscriptionId: subscription!.id,
      provider: 'dodo',
      providerChargeId: env.charge,
      mode: 'full',
      currency: 'USD',
      status: 'succeeded',
      operationStatus: 'applied',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      ...refund
    },
    namespace: 'billfn'
  });
}

describe('refunds stored before charge ledgers existed', () => {
  it.each([
    { scenario: 'legacy refund at the answer window boundary', legacy: true, earlyBy: 90_000, amount: 300, matches: true },
    { scenario: 'legacy refund beyond the answer window', legacy: true, earlyBy: 90_001, amount: 300, matches: false },
    { scenario: 'current refund at the clock skew boundary', legacy: false, earlyBy: 60_000, amount: 300, matches: true },
    { scenario: 'current refund beyond the clock skew', legacy: false, earlyBy: 60_001, amount: 300, matches: false },
    { scenario: 'legacy refund without an event amount', legacy: true, earlyBy: 75_000, amount: undefined, matches: false },
    { scenario: 'legacy refund with a different amount', legacy: true, earlyBy: 75_000, amount: 400, matches: false },
    { scenario: 'undated legacy settlement', legacy: true, earlyBy: null, amount: 300, matches: false },
    { scenario: 'undated current settlement', legacy: false, earlyBy: null, amount: 300, matches: false }
  ])('correlates an unnamed refund only with sufficient evidence, $scenario', async ({ legacy, earlyBy, amount, matches }) => {
    const recordedAt = Date.parse(ADMITTED_AT);
    let now = recordedAt;
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    if (legacy) {
      await storeLegacyRefund(env, {
        id: 'rfd_legacy_unnamed', mode: 'custom', status: 'pending', operationStatus: 'unknown',
        amount: 300, createdAt: ADMITTED_AT, updatedAt: ADMITTED_AT
      });
    } else {
      env.refundCharge.mockRejectedValueOnce(unknownOutcome());
      await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 })).rejects.toBeDefined();
    }
    now += 180_000;
    const event = refundEvent(
      'evt_unnamed_early', env.charge, { providerRefundId: 'ref_unnamed_early', outcome: 'succeeded', amount },
      new Date(recordedAt - (earlyBy ?? 0)).toISOString()
    );
    await env.deliver([earlyBy === null ? undated(event) : event]);

    const [refund] = await env.refunds();
    expect(refund?.status).toBe(matches ? 'succeeded' : 'pending');
    expect(refund?.providerRefundId).toBe(matches ? 'ref_unnamed_early' : undefined);
    expect(env.refundCharge).toHaveBeenCalledTimes(legacy ? 0 : 1);
  });

  it('refuses a full refund of a charge a legacy full refund refunded, with no provider call', async () => {
    const env = await setup();
    await storeLegacyRefund(env, { id: 'rfd_legacy_full', providerRefundId: 'ref_legacy_full' });

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    // A partial refund creates the charge's ledger, which carries the legacy refund.
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'after-ledger' })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('refuses a full refund once legacy partial refunds and a new one cover the total the provider reports', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      return { operationStatus: 'applied', providerRefundId: `ref_partial_${input.amount}` };
    });
    await storeLegacyRefund(env, { id: 'rfd_legacy_a', mode: 'custom', amount: 700, providerRefundId: 'ref_legacy_a' });
    await storeLegacyRefund(env, { id: 'rfd_legacy_b', mode: 'custom', amount: 300, providerRefundId: 'ref_legacy_b' });

    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      details: { reason: 'partial_refunds_cover_charge' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['refuses', [700, 500], 0],
    ['sends', [700], 1]
  ])('%s a full refund when only legacy partial refunds %j are stored, deciding on the total read before sending', async (_verb, amounts, posts) => {
    const env = await setup();
    let posted = 0;
    // As the Dodo adapter does for a full refund: read the payment total, record it, then post the refund.
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      posted += 1;
      return { operationStatus: 'applied', providerRefundId: 'ref_full' };
    });
    for (const [index, amount] of amounts.entries()) {
      await storeLegacyRefund(env, { id: `rfd_legacy_${index}`, mode: 'custom', amount, providerRefundId: `ref_legacy_${index}` });
    }

    const full = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'full-after-legacy' });

    if (posts === 0) {
      await expect(full).rejects.toMatchObject({
        code: 'BILLFN_CONFLICT',
        details: { reason: 'partial_refunds_cover_charge', refundDispatch: 'not_sent' }
      });
      expect((await env.refunds()).find((row) => row.idempotencyKey === 'full-after-legacy')).toMatchObject({
        status: 'failed',
        metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) }
      });
    } else {
      const sent = await full;
      expect(sent.ok && sent.data.refund.status).toBe('succeeded');
    }
    expect(posted).toBe(posts);
  });

  it('settles a legacy pending refund by the event naming its refund id, which frees the charge', async () => {
    const env = await setup();
    await storeLegacyRefund(env, {
      id: 'rfd_legacy_pending',
      status: 'pending',
      operationStatus: 'pending',
      providerRefundId: 'ref_legacy_pending'
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });

    await env.deliver([refundEvent('evt_legacy_failed', env.charge, { providerRefundId: 'ref_legacy_pending', outcome: 'failed' })]);

    expect((await env.refunds()).find((row) => row.id === 'rfd_legacy_pending')).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_legacy_failed' }) }
    });
    const fresh = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });
});

describe('refunds an earlier release writes after the charge ledger exists', () => {
  it('refuses a full refund once a legacy full refund is stored after a partial refund created the ledger', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    // Written by a 0.8.x instance during a rolling deploy, after the ledger exists.
    await storeLegacyRefund(env, { id: 'rfd_legacy_after', providerRefundId: 'ref_legacy_after' });

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'after-legacy' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('settles a legacy pending refund stored after the ledger exists by its own id, and then sends a full refund once', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    await storeLegacyRefund(env, {
      id: 'rfd_legacy_late',
      status: 'pending',
      operationStatus: 'pending',
      providerRefundId: 'ref_legacy_late'
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });

    await env.deliver([refundEvent('evt_legacy_late_failed', env.charge, { providerRefundId: 'ref_legacy_late', outcome: 'failed' })]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.id === 'rfd_legacy_late')).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_legacy_late_failed' }) }
    });
    expect(rows.find((row) => row.mode === 'custom')).toMatchObject({ status: 'succeeded' });
    const fresh = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('refuses a full refund once legacy partial refunds stored after the ledger recorded its total cover it', async () => {
    const env = await setup();
    // A refused partial refund records the charge total in the ledger and holds nothing.
    env.refundCharge.mockImplementationOnce(async (input) => {
      await input.recordChargeTotal?.(1200);
      throw refused();
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 })).rejects.toBeDefined();
    await storeLegacyRefund(env, { id: 'rfd_legacy_a', mode: 'custom', amount: 700, providerRefundId: 'ref_legacy_a' });
    await storeLegacyRefund(env, { id: 'rfd_legacy_b', mode: 'custom', amount: 500, providerRefundId: 'ref_legacy_b' });

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      details: { reason: 'partial_refunds_cover_charge' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });
});

describe('legacy full refunds read from the provider before a full refund is refused', () => {
  type GetRefund = NonNullable<BillFnProviderAdapter['getRefund']>;
  /** Gives the test provider the refund read; `getRefund` answers as `read` does. */
  function withRefundRead(env: Awaited<ReturnType<typeof setup>>, read: GetRefund) {
    const getRefund = vi.fn<GetRefund>(read);
    env.billfnConfig.providers.dodo!.getRefund = getRefund;
    return getRefund;
  }
  const legacyRow = async (env: Awaited<ReturnType<typeof setup>>) =>
    (await env.refunds()).find((row) => row.id === 'rfd_legacy_full');

  it.each([
    ['after a partial refund created the ledger', true],
    ['with no ledger yet', false]
  ])('sends a full refund once the provider reports the legacy full refund failed, %s', async (_when, partialFirst) => {
    const env = await setup();
    if (partialFirst) {
      await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    }
    // 0.8.x stored the accepted refund as succeeded and consumed its later refund.failed without touching the row.
    await storeLegacyRefund(env, { id: 'rfd_legacy_full', providerRefundId: 'ref_legacy' });
    const getRefund = withRefundRead(env, async (input) => ({ providerRefundId: input.providerRefundId, status: 'failed' }));

    const fresh = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'after-legacy-failed' });

    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(getRefund).toHaveBeenCalledWith({ providerRefundId: 'ref_legacy', providerChargeId: env.charge });
    expect(env.refundCharge).toHaveBeenCalledTimes(partialFirst ? 2 : 1);
    expect(await legacyRow(env)).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: { outcome: 'failed', source: 'provider_read' } }
    });
    // The charge is held again by the refund just sent.
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(partialFirst ? 2 : 1);
  });

  it.each([
    ['succeeded', { providerRefundId: 'ref_legacy', status: 'succeeded' }],
    ['pending', { providerRefundId: 'ref_legacy', status: 'pending' }],
    ['failed under another refund id', { providerRefundId: 'ref_other', status: 'failed' }]
  ] as const)('keeps refusing when the provider reports the legacy full refund %s', async (_state, state) => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    await storeLegacyRefund(env, { id: 'rfd_legacy_full', providerRefundId: 'ref_legacy' });
    const getRefund = withRefundRead(env, async () => ({ ...state }));

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(getRefund).toHaveBeenCalledTimes(1);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    const row = await legacyRow(env);
    expect(row).toMatchObject({ status: 'succeeded' });
    expect(row?.metadata).toBeUndefined();
  });

  it('keeps refusing when the refund read fails', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    await storeLegacyRefund(env, { id: 'rfd_legacy_full', providerRefundId: 'ref_legacy' });
    withRefundRead(env, async () => {
      throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Dodo HTTP deadline' });
    });

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await legacyRow(env)).toMatchObject({ status: 'succeeded' });
  });

  it('does not read a legacy full refund stored without its provider refund id, and keeps refusing', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    await storeLegacyRefund(env, { id: 'rfd_legacy_full' });
    const getRefund = withRefundRead(env, async (input) => ({ providerRefundId: input.providerRefundId, status: 'failed' }));

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(getRefund).not.toHaveBeenCalled();
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('keeps refusing with an adapter that cannot read a refund', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    await storeLegacyRefund(env, { id: 'rfd_legacy_full', providerRefundId: 'ref_legacy' });
    expect(env.billfnConfig.providers.dodo!.getRefund).toBeUndefined();

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('does not read when a full refund this release sent holds the charge beside a legacy one', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });
    await storeLegacyRefund(env, { id: 'rfd_legacy_full', providerRefundId: 'ref_legacy' });
    const getRefund = withRefundRead(env, async (input) => ({ providerRefundId: input.providerRefundId, status: 'failed' }));

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(getRefund).not.toHaveBeenCalled();
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['dated before the read', '2026-11-30T08:00:00.000Z', 'failed'],
    ['undated', undefined, 'failed'],
    ['dated after the read', '2026-11-30T10:00:00.000Z', 'succeeded']
  ] as const)('orders a later refund.succeeded %s against the read that settled the legacy refund failed', async (_when, occurredAt, status) => {
    const env = await setup();
    await storeLegacyRefund(env, { id: 'rfd_legacy_full', providerRefundId: 'ref_legacy' });
    const getRefund = withRefundRead(env, async (input) => ({ providerRefundId: input.providerRefundId, status: 'failed' }));
    // The replacement is refused without being created, so only the legacy refund can hold the charge afterwards.
    env.refundCharge.mockImplementationOnce(async () => {
      throw refused();
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    expect(await legacyRow(env)).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: { outcome: 'failed', source: 'provider_read', occurredAt: ADMITTED_AT } }
    });

    await env.deliver([refundEvent('evt_legacy_late', env.charge, { providerRefundId: 'ref_legacy', outcome: 'succeeded', occurredAt })]);

    expect(await legacyRow(env)).toMatchObject({ status });
    const next = env.billfn.refundCharge({ subject: SUBJECT });
    if (status === 'failed') {
      const sent = await next;
      expect(sent.ok && sent.data.refund.status).toBe('succeeded');
      expect(env.refundCharge).toHaveBeenCalledTimes(2);
    } else {
      await expect(next).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
      expect(env.refundCharge).toHaveBeenCalledTimes(1);
    }
    expect(getRefund).toHaveBeenCalledTimes(1);
  });

  it('writes the legacy row on the next call when its write failed after the ledger settled it', async () => {
    const env = await setup();
    await storeLegacyRefund(env, { id: 'rfd_legacy_full', providerRefundId: 'ref_legacy' });
    const getRefund = withRefundRead(env, async (input) => ({ providerRefundId: input.providerRefundId, status: 'failed' }));
    let failed = false;
    env.hooks.beforeUpdateMany = (args) => {
      if (args.model === 'refunds' && !failed && args.where?.some((clause) => clause.value === 'rfd_legacy_full')) {
        failed = true;
        throw new Error('refund store unavailable');
      }
    };

    const fresh = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'replacement' });

    expect(failed).toBe(true);
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await legacyRow(env)).toMatchObject({ status: 'succeeded' });

    // The replacement holds the charge; the call still finishes the legacy row and reads nothing again.
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(await legacyRow(env)).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: { outcome: 'failed', source: 'provider_read' } }
    });
    expect(getRefund).toHaveBeenCalledTimes(1);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('keeps refusing when the legacy row changes while the provider is read', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    await storeLegacyRefund(env, { id: 'rfd_legacy_full', status: 'pending', operationStatus: 'pending', providerRefundId: 'ref_legacy' });
    withRefundRead(env, async (input) => {
      // A 0.8.x instance records the refund's answer meanwhile.
      await env.db.updateMany({
        model: 'refunds',
        where: [{ field: 'id', operator: 'eq', value: 'rfd_legacy_full' }],
        data: { status: 'succeeded', operationStatus: 'applied', updatedAt: '2026-11-02T00:00:00.000Z' },
        namespace: 'billfn'
      });
      return { providerRefundId: input.providerRefundId, status: 'failed' };
    });

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    expect(await legacyRow(env)).toMatchObject({ status: 'succeeded' });
  });
});

describe('a refund call that stops between its admission and the provider', () => {
  it('marks the refund failed and not sent when its admission was written but not acknowledged', async () => {
    const env = await setup();
    env.hooks.afterCreate = (args) => {
      if (args.model === 'refundLedgers') {
        env.hooks.afterCreate = undefined;
        throw new Error('ledger store answer lost');
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'lost-ack' })).rejects.toThrow('ledger store answer lost');
    expect(env.refundCharge).not.toHaveBeenCalled();
    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) }
    });

    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'lost-ack' });
    expect(retried.ok && retried.data.refund.status).toBe('failed');
    const fresh = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'fresh' });
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'creates the ledger but reports a duplicate',
      false,
      (env: Awaited<ReturnType<typeof setup>>) => {
        env.hooks.afterCreate = (args) => {
          if (args.model === 'refundLedgers') {
            env.hooks.afterCreate = undefined;
            throw new DuplicateKeyError('refundLedgers', 'id');
          }
        };
      }
    ],
    [
      'updates the ledger but reports no row written',
      true,
      (env: Awaited<ReturnType<typeof setup>>) => {
        env.hooks.afterUpdateMany = (args) => {
          if (args.model === 'refundLedgers') {
            env.hooks.afterUpdateMany = undefined;
            return 0;
          }
        };
      }
    ]
  ])('sends a refund once whose admission %s, leaving no unsent hold on the charge', async (_case, ledgerExists, interrupt) => {
    const env = await setup();
    if (ledgerExists) {
      // A partial refund first, so the full refund's admission updates an existing ledger.
      await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    }
    const before = env.refundCharge.mock.calls.length;
    interrupt(env);

    const sent = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'landed' });

    expect(sent.ok && sent.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: `ref_${before + 1}` });
    const retried = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'landed' });
    expect(retried.ok && retried.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(before + 1);
  });

  it('marks an unkeyed refund failed and not sent when its row was written but not acknowledged, leaving the charge free', async () => {
    const env = await setup();
    env.hooks.afterCreate = (args) => {
      if (args.model === 'refunds') {
        env.hooks.afterCreate = undefined;
        throw new Error('refund store answer lost');
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toThrow('refund store answer lost');
    expect(env.refundCharge).not.toHaveBeenCalled();
    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) }
    });

    const fresh = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(fresh.ok && fresh.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it("leaves another call's in-flight refund with the same key alone when this call's row write fails", async () => {
    const env = await setup();
    let answer!: (result: BillFnProviderRefundResult) => void;
    let first!: ReturnType<typeof env.billfn.refundCharge>;
    env.hooks.beforeCreate = async (args) => {
      if (args.model === 'refunds' && args.data?.mode === 'custom') {
        env.hooks.beforeCreate = undefined;
        // The first call with the key writes its refund and is admitted and sent meanwhile.
        answer = heldAnswer(env);
        first = env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'shared' });
        await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
        // The store rejects this call's write behind a transport error.
        throw new Error('refund store connection reset');
      }
    };

    await expect(
      env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'shared', mode: 'custom', amount: 100 })
    ).rejects.toThrow('refund store connection reset');
    expect((await env.refunds())[0]).toMatchObject({ mode: 'full', status: 'pending' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'another' })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });

    answer({ operationStatus: 'applied', providerRefundId: 'ref_first' });
    const sent = await first;
    expect(sent.ok && sent.data.refund).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_first' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it("leaves another charge's refund with the same key and that ledger alone when this call's row write fails", async () => {
    const env = await setup();
    const renewal = 'pay_renewal_charge';
    const setCharge = (providerChargeId: string) =>
      env.db.updateMany({ model: 'subscriptions', where: [], data: { providerChargeId }, namespace: 'billfn' });
    await setCharge(renewal);
    env.hooks.beforeCreate = async (args) => {
      if (args.model === 'refunds' && args.data?.providerChargeId === renewal) {
        env.hooks.beforeCreate = undefined;
        await setCharge(env.charge);
        const first = await env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: env.charge, idempotencyKey: 'shared' });
        expect(first.ok && first.data.refund.status).toBe('succeeded');
        await setCharge(renewal);
        throw new Error('refund store connection reset');
      }
    };

    await expect(
      env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: renewal, idempotencyKey: 'shared' })
    ).rejects.toThrow('refund store connection reset');

    expect(await env.refunds()).toEqual([expect.objectContaining({ providerChargeId: env.charge, status: 'succeeded' })]);
    const ledgers = await env.rows<{ reference: string }>('refundLedgers');
    expect(ledgers.map((ledger) => ledger.reference)).toEqual([env.charge]);
    const renewed = await env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: renewal, idempotencyKey: 'fresh' });
    expect(renewed.ok && renewed.data.refund).toMatchObject({ status: 'succeeded', providerChargeId: renewal });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('sends nothing when the refusal that legacy partial refunds cover the total is written but not acknowledged', async () => {
    const env = await setup();
    let posted = 0;
    env.refundCharge.mockImplementation(async (input) => {
      env.hooks.afterUpdateMany = (args) => {
        if (args.model === 'refundLedgers') {
          env.hooks.afterUpdateMany = undefined;
          return 0;
        }
      };
      await input.recordChargeTotal?.(1200);
      posted += 1;
      return { operationStatus: 'applied', providerRefundId: 'ref_full' };
    });
    await storeLegacyRefund(env, { id: 'rfd_legacy_a', mode: 'custom', amount: 700, providerRefundId: 'ref_legacy_a' });
    await storeLegacyRefund(env, { id: 'rfd_legacy_b', mode: 'custom', amount: 500, providerRefundId: 'ref_legacy_b' });

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'covered' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'partial_refunds_cover_charge', refundDispatch: 'not_sent' }
    });
    expect(posted).toBe(0);
    expect((await env.refunds()).find((row) => row.idempotencyKey === 'covered')).toMatchObject({
      status: 'failed',
      metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) }
    });
  });

  it('sends nothing when the subscription renews after the refund is admitted, and leaves the charge free', async () => {
    const env = await setup();
    const setCharge = (providerChargeId: string, updatedAt: string) =>
      env.db.updateMany({ model: 'subscriptions', where: [], data: { providerChargeId, updatedAt }, namespace: 'billfn' });
    env.hooks.afterCreate = async (args) => {
      if (args.model === 'refundLedgers') {
        env.hooks.afterCreate = undefined;
        await setCharge('pay_renewal_charge', '2026-11-30T09:30:00.000Z');
      }
    };

    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: true,
      details: { reason: 'refund_target_changed' }
    });
    expect(env.refundCharge).not.toHaveBeenCalled();
    expect((await env.refunds())[0]).toMatchObject({
      providerChargeId: env.charge,
      status: 'failed',
      metadata: { dispatchError: expect.objectContaining({ refundDispatch: 'not_sent' }) }
    });

    await setCharge(env.charge, '2026-11-30T09:40:00.000Z');
    const fresh = await env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: env.charge });
    expect(fresh.ok && fresh.data.refund).toMatchObject({ status: 'succeeded', providerChargeId: env.charge });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });
});

describe('a refund that names only its charge', () => {
  it('refuses a repeated full refund of a purchase its first refund ended, with no provider call', async () => {
    const env = await setup();
    env.refundCharge.mockResolvedValueOnce({
      operationStatus: 'applied',
      providerRefundId: 'ref_lifetime',
      billingState: { subscriptionStatus: 'canceled', checkoutStatus: 'succeeded', autoRenew: false }
    });
    const first = await env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: env.charge });
    expect(first.ok && first.data.subscription).toMatchObject({ status: 'canceled' });

    await expect(env.billfn.refundCharge({ subject: SUBJECT, providerChargeId: env.charge })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });
});

describe('refund events naming an unknown id when another refund could be theirs', () => {
  it('keeps a lost-answer full refund pending when a refund the provider refused without naming it could be the event', async () => {
    const env = await setup();
    // Full refund A: the provider created it, then its answer reported it failed without naming it.
    env.refundCharge.mockRejectedValueOnce(refusedAfterCreate());
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'a' })).rejects.toMatchObject({
      details: { refundDispatch: 'refused' }
    });
    // Full refund B: sent, its answer lost.
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'b' })).rejects.toBeDefined();

    // A's own late failure names an id BillFn never learned: it could be A's or B's.
    await env.deliver([refundEvent('evt_a_failed', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 1200 })]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.idempotencyKey === 'b')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    expect(rows.find((row) => row.idempotencyKey === 'b')?.providerRefundId).toBeUndefined();
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('settles a lost-answer full refund by its own failed event when an earlier refund was refused without being created', async () => {
    const env = await setup();
    // Full refund A: the provider rejected the request (a 4xx answer) and created no refund.
    env.refundCharge.mockRejectedValueOnce(refused());
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'a' })).rejects.toMatchObject({
      details: { refundDispatch: 'refused' }
    });
    // Full refund B: sent, its answer lost.
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'b' })).rejects.toBeDefined();

    // B's own failure names an id BillFn never learned; A never existed at the provider, so only B can be it.
    await env.deliver([refundEvent('evt_b_failed', env.charge, { providerRefundId: 'ref_b', outcome: 'failed', amount: 1200 })]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.idempotencyKey === 'b')).toMatchObject({ status: 'failed', providerRefundId: 'ref_b' });
    const again = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(again.ok && again.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('releases a lost-answer full refund by a failed event that reports no amount, and a fresh full refund is sent once', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([refundEvent('evt_amountless_failed', env.charge, { providerRefundId: 'ref_lost', outcome: 'failed' })]);

    expect((await env.refunds())[0]).toMatchObject({ status: 'failed', providerRefundId: 'ref_lost' });
    const again = await env.billfn.refundCharge({ subject: SUBJECT });
    expect(again.ok && again.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a lost-answer full refund pending for a failed event without an amount while another refund could be it', async () => {
    const env = await setup();
    env.refundCharge.mockRejectedValueOnce(refusedAfterCreate());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    await env.deliver([refundEvent('evt_amountless_failed', env.charge, { providerRefundId: 'ref_unknown', outcome: 'failed' })]);

    expect((await env.refunds()).filter((row) => row.status === 'pending')).toHaveLength(1);
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });
});

describe('a failed settlement after a succeeded one', () => {
  it.each([
    ['an undated failed event', undefined],
    ['a failed event the provider dated', '2026-11-30T12:00:00.000Z']
  ])('keeps a full refund an undated event settled succeeded when %s arrives after it', async (_case, failedAt) => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    await env.deliver([refundEvent('evt_undated_succeeded', env.charge, { providerRefundId: 'ref_1', outcome: 'succeeded', occurredAt: undefined })]);
    await env.deliver([refundEvent('evt_later_failed', env.charge, { providerRefundId: 'ref_1', outcome: 'failed', occurredAt: failedAt })]);

    expect((await env.refunds())[0]).toMatchObject({
      status: 'succeeded',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_undated_succeeded' }) }
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('settles a full refund succeeded when a dated succeeded event follows an undated failed one', async () => {
    const env = await setup();
    await env.billfn.refundCharge({ subject: SUBJECT });

    await env.deliver([refundEvent('evt_undated_failed', env.charge, { providerRefundId: 'ref_1', outcome: 'failed', occurredAt: undefined })]);
    await env.deliver([refundEvent('evt_dated_succeeded', env.charge, { providerRefundId: 'ref_1', outcome: 'succeeded' })]);

    expect((await env.refunds())[0]).toMatchObject({
      status: 'succeeded',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_dated_succeeded' }) }
    });
  });
});

describe('keyed refunds recorded as not sent', () => {
  it.each([
    [
      'the subscription changed after the admission',
      'refund_target_changed',
      (env: Awaited<ReturnType<typeof setup>>) => {
        // The subscription renews as the refund's admission is written, after the refund resolved it.
        env.hooks.beforeUpdateMany = async (args) => {
          if (args.model === 'refundLedgers') {
            env.hooks.beforeUpdateMany = undefined;
            await env.db.updateMany({
              model: 'subscriptions',
              where: [],
              data: { updatedAt: '2026-11-30T09:30:00.000Z' },
              namespace: 'billfn'
            });
          }
        };
      }
    ],
    [
      'the ledger kept changing',
      'refund_ledger_contended',
      (env: Awaited<ReturnType<typeof setup>>) => {
        // Every admission write misses its revision; the abandon that follows lands.
        let missed = 0;
        env.hooks.beforeUpdateMany = (args) => {
          if (args.model === 'refundLedgers' && missed < 8) {
            missed += 1;
            args.where = args.where?.map((clause) => (clause.field === 'revision' ? { ...clause, value: -1 } : clause));
          }
        };
      }
    ]
  ])('tells a keyed caller to retry with a new key when %s, and the key answers the failed refund', async (_case, reason, arrange) => {
    const env = await setup();
    // A partial refund first, so the charge's ledger exists.
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    arrange(env);

    await expect(env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'not-sent' })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      retryable: true,
      message: expect.stringContaining('new idempotencyKey'),
      details: { reason, refundDispatch: 'not_sent', retryWithNewIdempotencyKey: true }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    const sameKey = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'not-sent' });
    expect(sameKey.ok && sameKey.data.refund).toMatchObject({ status: 'failed', idempotencyKey: 'not-sent' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    const newKey = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'not-sent-retry' });
    expect(newKey.ok && newKey.data.refund.status).toBe('succeeded');
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps the retry advice of an unkeyed refund and of a keyed refund whose outcome is unknown', async () => {
    const env = await setup();
    env.hooks.afterCreate = async (args) => {
      if (args.model === 'refundLedgers') {
        env.hooks.afterCreate = undefined;
        await env.db.updateMany({ model: 'subscriptions', where: [], data: { updatedAt: '2026-11-30T09:30:00.000Z' }, namespace: 'billfn' });
      }
    };
    const unkeyed = await env.billfn.refundCharge({ subject: SUBJECT }).catch((error: unknown) => error);
    expect(unkeyed).toMatchObject({ details: { reason: 'refund_target_changed' } });
    expect((unkeyed as { details: Record<string, unknown> }).details).not.toHaveProperty('retryWithNewIdempotencyKey');

    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    const unknown = await env.billfn.refundCharge({ subject: SUBJECT, idempotencyKey: 'timed-out' }).catch((error: unknown) => error);
    expect(unknown).toMatchObject({ code: 'BILLFN_PROVIDER_ERROR' });
    expect((unknown as { details?: Record<string, unknown> }).details ?? {}).not.toHaveProperty('retryWithNewIdempotencyKey');
  });
});

describe('full refund remainder settlement in any delivery order', () => {
  it('settles a timed-out full refund by its event for what one of two partial refunds left, after both failed', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: `ref_partial_${input.amount}` };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    // The 300 failed before the provider ran the full refund and the 200 after it, so it refunded 1000; both failures
    // are delivered first.
    await env.deliver([refundEvent('evt_p300_failed', env.charge, { providerRefundId: 'ref_partial_300', outcome: 'failed', amount: 300 })]);
    await env.deliver([refundEvent('evt_p200_failed', env.charge, { providerRefundId: 'ref_partial_200', outcome: 'failed', amount: 200 })]);
    // No combination of the partial refunds leaves 1100: that event is not the full refund's.
    await env.deliver([refundEvent('evt_other_1100', env.charge, { providerRefundId: 'ref_other', outcome: 'succeeded', amount: 1100 })]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });

    // Nor, unmarked, does 1000: both partial refunds failed, so a full refund refunds the whole 1200.
    await env.deliver([refundEvent('evt_unmarked_1000', env.charge, { providerRefundId: 'ref_unmarked', outcome: 'succeeded', amount: 1000 })]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });

    // The provider's refund record names the BillFn refund, whatever its amount.
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_1000', env.charge, { providerRefundId: 'ref_full_1000', outcome: 'succeeded', amount: 1000, billfnRefundId })
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full_1000' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      code: 'BILLFN_CONFLICT',
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('keeps a timed-out full refund pending for an unmarked whole-charge event in either order with a partial failure, and settles it by its marked one', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial' };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    // The partial refund reached the provider, so whether it held part of the balance when the full refund ran is not
    // known: the unmarked whole-charge event is ambiguous before and after the partial refund's failure, and not retried.
    const whole = refundEvent('evt_unmarked_whole', env.charge, { providerRefundId: 'ref_unmarked', outcome: 'succeeded', amount: 1200 });
    await env.deliver([whole]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    await env.deliver([refundEvent('evt_partial_failed', env.charge, { providerRefundId: 'ref_partial', outcome: 'failed', amount: 300 })]);
    await env.deliver([whole]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_whole', env.charge, { providerRefundId: 'ref_full_whole', outcome: 'succeeded', amount: 1200, billfnRefundId })
    ]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full_whole' });
    expect(rows.find((row) => row.mode === 'custom')).toMatchObject({ status: 'failed' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({
      details: { reason: 'charge_fully_refunded' }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('settles a timed-out full refund by what a partial refund admitted while it was in flight left', async () => {
    const env = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        await held;
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_200' };
    });
    const full = env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    // Admitted after the full refund read the charge total, before its dispatch ended: the provider ran it first.
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });
    release();
    await expect(full).rejects.toBeDefined();

    // Whether the provider ran the partial refund first is known only from the record naming the BillFn refund.
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_1000', env.charge, { providerRefundId: 'ref_full_1000', outcome: 'succeeded', amount: 1000, billfnRefundId })
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full_1000' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a full refund whose answer was lost for an event matching only what a partial refund admitted after the event leaves', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        // The call is interrupted after sending: no answer is ever recorded.
        return new Promise<BillFnProviderRefundResult>(() => undefined);
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_later' };
    });
    void env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    now += 20_000;
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    now += 180_000;

    // Another refund of 900, dated before the partial refund was admitted, fails.
    const at = new Date(Date.parse(ADMITTED_AT) + 10_000).toISOString();
    await env.deliver([refundEvent('evt_other_900', env.charge, { providerRefundId: 'ref_other', outcome: 'failed', amount: 900 }, at)]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
  });

  it('keeps a timed-out full refund for an event matching only what a partial refund admitted after the event leaves', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        await held;
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_later' };
    });
    const full = env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    now += 20_000;
    // Admitted while the full refund is in flight, before its timeout is recorded.
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    release();
    await expect(full).rejects.toBeDefined();
    now += 180_000;

    const at = new Date(Date.parse(ADMITTED_AT) + 10_000).toISOString();
    // The partial refund reached the provider: the event is ambiguous, settling nothing and not retried.
    const other = refundEvent('evt_other_900', env.charge, { providerRefundId: 'ref_other', outcome: 'failed', amount: 900 }, at);
    await env.deliver([other]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });

    // Nor once it succeeded: it may still have come after the event.
    await env.deliver([refundEvent('evt_p300', env.charge, { providerRefundId: 'ref_partial_later', outcome: 'succeeded', amount: 300 })]);
    await env.deliver([other]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
  });

  it('keeps a lost-answer full refund pending for an unmarked remainder of a partial refund finished before its charge-total read, and settles it by its marked one', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    env.refundCharge.mockImplementation(async (input) => {
      if (input.mode === 'full') {
        await paused;
        await input.recordChargeTotal?.(1200);
        // The caller is interrupted after sending: no answer is ever recorded.
        return new Promise<BillFnProviderRefundResult>(() => undefined);
      }
      await input.recordChargeTotal?.(1200);
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_200' };
    });
    void env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });
    resume();
    await vi.waitFor(async () => expect((await env.rows<{ chargeTotal?: number }>('refundLedgers'))[0]?.chargeTotal).toBe(1200));
    now += 180_000;

    await env.deliver([refundEvent('evt_p200', env.charge, { providerRefundId: 'ref_partial_200', outcome: 'succeeded', amount: 200 })]);
    await env.deliver([refundEvent('evt_unmarked_1000', env.charge, { providerRefundId: 'ref_unmarked', outcome: 'succeeded', amount: 1000 })]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_1000', env.charge, { providerRefundId: 'ref_full_1000', outcome: 'succeeded', amount: 1000, billfnRefundId })
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full_1000' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a timed-out full refund of a large charge pending for an unmarked remainder, and settles it by its marked one', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(100_000_000);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: `ref_partial_${input.amount}` };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 30_000_000 });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 10_000_000 });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    await env.deliver([
      refundEvent('evt_p10m_failed', env.charge, { providerRefundId: 'ref_partial_10000000', outcome: 'failed', amount: 10_000_000 })
    ]);
    await env.deliver([
      refundEvent('evt_p30m', env.charge, { providerRefundId: 'ref_partial_30000000', outcome: 'succeeded', amount: 30_000_000 })
    ]);

    await env.deliver([refundEvent('evt_unmarked_70m', env.charge, { providerRefundId: 'ref_unmarked', outcome: 'succeeded', amount: 70_000_000 })]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_70m', env.charge, { providerRefundId: 'ref_full_70m', outcome: 'succeeded', amount: 70_000_000, billfnRefundId })
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full_70m' });
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['13', 20_000, 12],
    ['18', 400_000, 17]
  ])('keeps a timed-out full refund after %s partial refunds pending for an unmarked remainder, and settles it by its marked one', async (_count, total, top) => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(total);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: `ref_partial_${input.amount}` };
    });
    for (let power = 0; power <= top; power += 1) {
      await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 2 ** power });
    }
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    for (let power = 0; power <= top; power += 1) {
      const amount = 2 ** power;
      await env.deliver([refundEvent(`evt_p${amount}`, env.charge, { providerRefundId: `ref_partial_${amount}`, outcome: 'succeeded', amount })]);
    }

    // The provider refunded what all the partial refunds left; unmarked, neither that nor another amount settles it.
    const rest = total - (2 ** (top + 1) - 1);
    await env.deliver([refundEvent('evt_other', env.charge, { providerRefundId: 'ref_other', outcome: 'succeeded', amount: rest - 1 })]);
    await env.deliver([refundEvent('evt_unmarked_rest', env.charge, { providerRefundId: 'ref_unmarked', outcome: 'succeeded', amount: rest })]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_rest', env.charge, { providerRefundId: 'ref_full_rest', outcome: 'succeeded', amount: rest, billfnRefundId })
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full_rest' });
    expect(env.refundCharge).toHaveBeenCalledTimes(top + 2);
  });
});

describe('full refund events correlated by the BillFn refund the provider record names', () => {
  it('keeps a lost-answer full refund pending for an unmarked event dated 15 s behind BillFn, and settles it by the marked one', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        // The caller is interrupted after sending: no answer is ever recorded.
        return new Promise<BillFnProviderRefundResult>(() => undefined);
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_300' };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    now += 1_000;
    void env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
    now += 180_000;
    const behind = new Date(Date.parse(ADMITTED_AT) + 1_000 - 15_000).toISOString();
    const full = refundEvent('evt_full_900', env.charge, { providerRefundId: 'ref_full_900', outcome: 'succeeded', amount: 900 }, behind);

    // The partial refund reached the provider before it, so the unmarked event is ambiguous whether it is delivered
    // before or after the partial refund's own event, and is not retried.
    await env.deliver([full]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    await env.deliver([refundEvent('evt_p300', env.charge, { providerRefundId: 'ref_partial_300', outcome: 'succeeded', amount: 300 })]);
    await env.deliver([full]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });

    // Dodo returns the BillFn refund it was sent with in the refund's event, which settles it.
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_900_marked', env.charge, { providerRefundId: 'ref_full_900', outcome: 'succeeded', amount: 900, billfnRefundId }, behind)
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full_900' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a lost-answer full refund pending for an unmarked event the provider dated after the partial refund before it succeeded, and settles it by the marked one', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        return new Promise<BillFnProviderRefundResult>(() => undefined);
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_300' };
    });
    const at = (seconds: number) => new Date(Date.parse(ADMITTED_AT) + seconds * 1_000).toISOString();
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await env.deliver([refundEvent('evt_p300', env.charge, { providerRefundId: 'ref_partial_300', outcome: 'succeeded', amount: 300 }, at(5))]);
    now += 10_000;
    void env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
    now += 180_000;

    // Provider dates are no proof of the balance the full refund ran against: the unmarked event is ambiguous.
    await env.deliver([refundEvent('evt_unmarked_900', env.charge, { providerRefundId: 'ref_unmarked', outcome: 'succeeded', amount: 900 }, at(20))]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full_900', env.charge, { providerRefundId: 'ref_full_900', outcome: 'succeeded', amount: 900, billfnRefundId }, at(20))
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full_900' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a lost-answer full refund pending for an unmarked whole-charge event after the partial refund before it succeeded', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_300' };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await env.deliver([refundEvent('evt_p300', env.charge, { providerRefundId: 'ref_partial_300', outcome: 'succeeded', amount: 300 })]);
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();

    // The provider cannot refund 1200 after refunding 300: the event is another refund's.
    await env.deliver([refundEvent('evt_other_1200', env.charge, { providerRefundId: 'ref_other', outcome: 'succeeded', amount: 1200 })]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ details: { reason: 'charge_fully_refunded' } });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it.each(['before', 'after'])('settles a lost-answer full refund after 60 partial refunds by its marked event, an unmarked one %s their settlements leaving it pending', async (kind) => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(2_000_000);
      if (input.mode === 'full') {
        throw unknownOutcome();
      }
      return { operationStatus: 'applied', providerRefundId: `ref_partial_${env.refundCharge.mock.calls.length}` };
    });
    const amounts = [500_001, ...Array.from({ length: 59 }, () => 20_000)];
    for (const amount of amounts) {
      await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount });
    }
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    const unmarked = refundEvent('evt_unmarked', env.charge, { providerRefundId: 'ref_unmarked', outcome: 'succeeded', amount: 1_100_000 });
    if (kind === 'before') {
      await env.deliver([unmarked]);
    }
    // The 500,001 and 14 of the 20,000 refunds failed; 45 succeeded.
    for (const [index, amount] of amounts.entries()) {
      const outcome = index < 15 ? 'failed' : 'succeeded';
      await env.deliver([refundEvent(`evt_p${index}`, env.charge, { providerRefundId: `ref_partial_${index + 1}`, outcome, amount })]);
    }
    if (kind === 'after') {
      await env.deliver([unmarked]);
    }
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });

    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full', env.charge, { providerRefundId: 'ref_full', outcome: 'succeeded', amount: 1_100_000, billfnRefundId })
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full' });
    expect(env.refundCharge).toHaveBeenCalledTimes(61);
  });

  it('decides an unmarked event for a full refund with 10,000 settled partial refunds before it as ambiguous within a second', async () => {
    const env = await setup();
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(20_000_000);
      throw unknownOutcome();
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    const [ledger] = await env.rows<{ id: string; entries: Record<string, Record<string, unknown>> }>('refundLedgers');
    const refundId = await fullRefundId(env);
    const partialIds = Array.from({ length: 10_000 }, (_, index) => `rfd_p${index}`);
    const entries: Record<string, Record<string, unknown>> = {};
    for (const [index, id] of partialIds.entries()) {
      entries[id] = {
        mode: 'custom',
        amount: 1,
        status: 'succeeded',
        operationStatus: 'applied',
        sentAt: '2026-11-30T08:00:00.000Z',
        answered: true,
        providerRefundId: `ref_p${index}`,
        settlement: { providerEventId: `evt_p${index}`, outcome: 'succeeded', occurredAt: '2026-11-30T08:00:00.000Z' }
      };
    }
    entries[refundId] = ledger!.entries[refundId]!;
    await env.db.updateMany({ model: 'refundLedgers', where: [{ field: 'id', operator: 'eq', value: ledger!.id }], data: { entries }, namespace: 'billfn' });

    let correlationReads = 0;
    const countCorrelationRead = ({ model }: DbArgs) => {
      if (model === 'refundLedgers' || model === 'refunds') correlationReads += 1;
    };
    env.hooks.afterFindOne = countCorrelationRead;
    env.hooks.afterFindMany = countCorrelationRead;
    const started = performance.now();
    await env.deliver([refundEvent('evt_unmarked', env.charge, { providerRefundId: 'ref_unmarked', outcome: 'succeeded', amount: 19_990_000 })]);

    expect(performance.now() - started).toBeLessThan(1_000);
    // Two ledger snapshots confirm the ambiguous result without one store lookup per entry.
    expect(correlationReads).toBeLessThanOrEqual(8);
    env.hooks.afterFindOne = undefined;
    env.hooks.afterFindMany = undefined;
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending', operationStatus: 'unknown' });
    await env.deliver([
      refundEvent('evt_full', env.charge, { providerRefundId: 'ref_full', outcome: 'succeeded', amount: 19_990_000, billfnRefundId: refundId })
    ]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['marked', true],
    ['unmarked', false]
  ] as const)('leaves both charges unchanged when a %s event contradicts a known provider refund ID', async (_kind, marked) => {
    const other = { principalId: 'refund_user_other' };
    const track = vi.fn();
    const env = await setup([SUBJECT, other], { metrics: { track } });
    env.refundCharge
      .mockResolvedValueOnce({ operationStatus: 'unknown', providerRefundId: 'ref_known' })
      .mockRejectedValueOnce(unknownOutcome());
    await env.billfn.refundCharge({ subject: SUBJECT });
    await expect(env.billfn.refundCharge({ subject: other, mode: 'custom', amount: 300 })).rejects.toBeDefined();
    const beforeRows = structuredClone(await env.refunds());
    const beforeLedgers = structuredClone(await env.rows('refundLedgers'));
    const refundId = await fullRefundId(env);
    const settlement = {
      providerRefundId: 'ref_known',
      outcome: 'failed' as const,
      amount: 300,
      ...(marked ? { billfnRefundId: refundId } : {})
    };

    await env.deliver([refundEvent('evt_conflicting_charge', env.charges[1], settlement)]);

    expect(await env.refunds()).toEqual(beforeRows);
    expect(await env.rows('refundLedgers')).toEqual(beforeLedgers);
    expect(track).toHaveBeenCalledWith(expect.stringMatching(/refund\.settlement\.unmatched$/), expect.objectContaining({
      providerEventId: 'evt_conflicting_charge'
    }));
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);

    await env.deliver([refundEvent('evt_correct_refund', marked ? env.charge : undefined, settlement)]);
    expect((await env.refunds()).find((row) => row.id === refundId)).toMatchObject({ status: 'failed' });
    expect((await env.refunds()).find((row) => row.id !== refundId)).toMatchObject({ status: 'pending' });
  });

  it.each([
    ['exact', 'ref_event', 'failed'],
    ['unbound', undefined, 'pending'],
    ['awaiting answer', 'ref_event', 'failed']
  ] as const)('settles only the exact charge-ledger match when the indexed refund row is stale (%s)', async (scenario, refundReference, expectedStatus) => {
    const other = { principalId: 'refund_user_other' };
    const env = await setup([SUBJECT, other]);
    env.refundCharge.mockResolvedValueOnce({ operationStatus: 'unknown', providerRefundId: 'ref_corrected' });
    await env.billfn.refundCharge({ subject: SUBJECT });
    const refundId = await fullRefundId(env);
    // Simulate a late answer already reflected in the ledger, with its row still carrying the old provider refund ID.
    await env.db.updateMany({
      model: 'refunds',
      where: [{ field: 'id', operator: 'eq', value: refundId }],
      data: { providerRefundId: 'ref_event' },
      namespace: 'billfn'
    });
    env.hooks.beforeUpdateMany = ({ model, data }) => {
      if (model === 'refunds' && data?.providerRefundId === 'ref_event') {
        throw new DuplicateKeyError('refunds', 'providerRefundId');
      }
    };
    const answer = scenario === 'awaiting answer' ? heldAnswer(env) : undefined;
    if (!answer) {
      env.refundCharge.mockResolvedValueOnce({ operationStatus: 'unknown', providerRefundId: refundReference });
    }
    const otherRefund = env.billfn.refundCharge({ subject: other, mode: 'custom', amount: 300 });
    const stale = (await env.refunds()).find((row) => row.id === refundId);
    const event = refundEvent('evt_named_charge', env.charges[1], {
      providerRefundId: 'ref_event',
      outcome: 'failed',
      amount: 300
    });
    if (answer) {
      await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
      try {
        await expect(env.deliverRetried([event])).resolves.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
      } finally {
        answer({ operationStatus: 'unknown', providerRefundId: refundReference });
        await otherRefund;
      }
    } else {
      await otherRefund;
    }
    await env.deliver([event]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.id === refundId)).toEqual(stale);
    expect(rows.find((row) => row.providerChargeId === env.charges[1])).toMatchObject({ status: expectedStatus });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it("settles nothing by an event naming another charge's refund or another billing account, and the full refund by its own", async () => {
    const other = { principalId: 'refund_user_other' };
    const env = await setup([SUBJECT, other]);
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      throw unknownOutcome();
    });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toBeDefined();
    await expect(env.billfn.refundCharge({ subject: other, mode: 'custom', amount: 300 })).rejects.toBeDefined();
    const rows = await env.refunds();
    const full = rows.find((row) => row.mode === 'full')!;
    const partial = rows.find((row) => row.mode === 'custom')!;

    await env.deliver([
      refundEvent('evt_other_charge', env.charge, { outcome: 'succeeded', amount: 300, billfnRefundId: partial.id }),
      refundEvent('evt_other_account', env.charge, {
        outcome: 'succeeded',
        amount: 1200,
        billfnRefundId: full.id,
        billfnBillingAccountId: partial.billingAccountId
      })
    ]);
    expect((await env.refunds()).map((row) => row.status)).toEqual(['pending', 'pending']);

    await env.deliver([
      refundEvent('evt_own', env.charge, {
        providerRefundId: 'ref_own',
        outcome: 'succeeded',
        amount: 1200,
        billfnRefundId: full.id,
        billfnBillingAccountId: full.billingAccountId
      })
    ]);
    expect((await env.refunds()).find((row) => row.id === full.id)).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_own' });
    expect((await env.refunds()).find((row) => row.id === partial.id)).toMatchObject({ status: 'pending' });
    expect(env.refundCharge.mock.calls.map(([input]) => input.refundId)).toEqual([full.id, partial.id]);
  });
});

describe('deferred history retries across a queue cutover', () => {
  it('queues a retry a backfill without a queue recorded once a queue is configured, which then settles the refund', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_cutover', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));
    const enqueued = await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    await env.billfn.runReconciliationJob({ jobId: enqueued.ok ? enqueued.data.job.id : '' });
    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    expect(await env.rows('reconciliationJobs')).toContainEqual(expect.objectContaining({ deferredHistoryRetry: 'unqueued' }));

    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const queuedConfig = { ...env.billfnConfig, queue };
    const queued = createBillFn(queuedConfig);
    const worker = createBillFnReconciliationWorker(queuedConfig);
    const reads: DbArgs[] = [];
    env.hooks.afterFindMany = (args) => {
      if (args.where?.some((condition) => condition.field === 'deferredHistoryRetry')) {
        reads.push(args);
      }
    };
    now += 1_000;
    await queued.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'notification-history-backfill', status: 'succeeded' });
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'webhook-event', status: 'succeeded' });

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_cutover' }) }
    });
    expect(await env.rows('reconciliationJobs')).toContainEqual(expect.objectContaining({ deferredHistoryRetry: 'queued' }));
    // Read by the retry marker's own index, oldest first and bounded, never the whole webhook job backlog.
    expect(reads).toHaveLength(2);
    expect(reads.map(({ limit }) => limit)).toEqual([20, 10]);
    for (const { orderBy } of reads) {
      expect(orderBy).toEqual([{ field: 'updatedAt', direction: 'asc' }]);
    }
  });

  it('keeps a retry moved onto the queue while an interrupted runner holds its receipt, and settles the refund once the claim expires', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_held', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));
    const enqueued = await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    await env.billfn.runReconciliationJob({ jobId: enqueued.ok ? enqueued.data.job.id : '' });
    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    env.history.length = 0;
    // Another runner holds the receipt and is then interrupted.
    await env.db.updateMany({
      model: 'webhookReceipts',
      where: [],
      data: { processingJobId: 'job_interrupted', processingClaimedAt: new Date(now).toISOString() },
      namespace: 'billfn'
    });

    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const queuedConfig = { ...env.billfnConfig, queue };
    const worker = createBillFnReconciliationWorker(queuedConfig);
    await createBillFn(queuedConfig).enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'notification-history-backfill', status: 'succeeded' });
    // The held receipt fails the retry instead of completing it unprocessed.
    await expect(worker.runNext()).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded' });

    now += 16 * 60 * 1000;
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'webhook-event', status: 'succeeded' });
    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_held' }) }
    });
  });

  it('marks a deferred history retry without a queue whose receipt time is unreadable exhausted by its first deferral decided at its settleBy, and runs it no more', async () => {
    let now = Date.parse(ADMITTED_AT);
    const exhausted: unknown[] = [];
    const metrics = {
      track: (event: string, properties?: Record<string, unknown>) => {
        if (event.endsWith('refund.settlement.unmatched') && properties?.reason === 'deferred_retry_exhausted') {
          exhausted.push(properties);
        }
      }
    };
    const env = await setup([SUBJECT], { now: () => new Date(now), metrics: metrics as never });
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    // Without the provider's time, the event's settleBy counts from its job's first deferral (t+15): t+210.
    env.history.push(undated(refundEvent('evt_history_spent', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 })));
    await backfill(env);
    env.history.length = 0;
    await unreadableReceiptTimes(env);
    // Refunds of the charge keep a dispatch it may be awaiting its answer, so the event keeps being deferred.
    for (let run = 1; run <= 15; run += 1) {
      for (const [at, amount] of [[6, 200], [13, 100]] as const) {
        if (run === at) {
          heldAnswer(env);
          void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount });
          await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(run === 6 ? 2 : 3));
        }
      }
      if (run === 14) {
        // One tick before its settleBy it is still retried.
        now = Date.parse(ADMITTED_AT) + 210_000 - 1;
        await backfill(env);
        expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'unqueued' });
        expect(exhausted).toHaveLength(0);
      }
      now = Date.parse(ADMITTED_AT) + run * 15_000;
      await backfill(env);
      const [retry] = await deferredRetries(env);
      expect(retry).toMatchObject({ deferredHistoryRetry: run < 14 ? 'unqueued' : 'exhausted' });
    }

    const [retry] = await deferredRetries(env);
    expect(retry).toMatchObject({ status: 'failed', attempts: 15 });
    expect(retry!.payload).toMatchObject({ firstDeferredAt: new Date(Date.parse(ADMITTED_AT) + 15_000).toISOString() });
    expect(exhausted).toHaveLength(1);
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });
});

/** Runs one notification history backfill without a queue. */
async function backfill(env: Awaited<ReturnType<typeof setup>>) {
  const enqueued = await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
  if (!enqueued.ok) {
    throw new Error('expected a job');
  }
  await env.billfn.runReconciliationJob({ jobId: enqueued.data.job.id });
}

/** Simulates deliveries without a run, leaving the message ready for the next attempt. */
async function spendDeliveriesBeforeCap(queue: MemoryQueueAdapter<BillFnQueuedJob>, through = 39) {
  for (;;) {
    const message = (await queue.claim('billfn-reconciliation', { leaseMs: 1_000 }))!;
    await queue.fail(message.id, { retryAt: 0, reason: 'spent by the test', attempt: message.attempt });
    if (message.attempt >= through) {
      return;
    }
  }
}

async function deferredRetries(env: Awaited<ReturnType<typeof setup>>) {
  return (await env.rows<BillFnReconciliationJob>('reconciliationJobs')).filter((job) => job.deferredHistoryRetry);
}

function expectRetryCleanupFailure(track: ReturnType<typeof vi.fn>, jobId: string) {
  expect(track).toHaveBeenCalledWith('billfn.reconciliation.job.cleanup_failed', { step: 'retry-record', jobId });
}

async function expectCappedRetryPending(queue: MemoryQueueAdapter<BillFnQueuedJob>, track: ReturnType<typeof vi.fn>, jobId: string) {
  expectRetryCleanupFailure(track, jobId);
  expect(await queue.peek('billfn-reconciliation', 1)).toMatchObject([{ state: 'pending', attempt: 40 }]);
}

/**
 * Leaves every receipt's time unreadable, so an undated event's settleBy counts from its job's first deferral: the only
 * way a deferral can still be decided at or after its settleBy (the exhaustion backstop).
 */
async function unreadableReceiptTimes(env: Awaited<ReturnType<typeof setup>>) {
  await env.db.updateMany({ model: 'webhookReceipts', where: [], data: { createdAt: 'unreadable' }, namespace: 'billfn' });
}

async function holdReceipts(env: Awaited<ReturnType<typeof setup>>, at: number) {
  await env.db.updateMany({
    model: 'webhookReceipts',
    where: [],
    data: { processingJobId: 'job_interrupted', processingClaimedAt: new Date(at).toISOString() },
    namespace: 'billfn'
  });
}

describe('unmarked full refund events after another refund of the charge reached the provider', () => {
  const at = (seconds: number) => new Date(Date.parse(ADMITTED_AT) + seconds * 1_000).toISOString();
  /** A 300 partial refund answered applied, then a full refund whose answer is lost, `gapMs` after it. */
  async function lostAnswerAfterPartial(env: Awaited<ReturnType<typeof setup>>, advance: (ms: number) => void, gapMs: number) {
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        return new Promise<BillFnProviderRefundResult>(() => undefined);
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_300' };
    });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    advance(gapMs);
    void env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
    advance(180_000);
  }

  it('keeps the full refund pending when a partial refund admitted 90 s before it succeeded after the event by provider time', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    await lostAnswerAfterPartial(env, (ms) => (now += ms), 90_000);
    await env.deliver([refundEvent('evt_p300', env.charge, { providerRefundId: 'ref_partial_300', outcome: 'succeeded', amount: 300 }, at(115))]);
    await env.deliver([refundEvent('evt_unmarked_900', env.charge, { providerRefundId: 'ref_unmarked_900', outcome: 'succeeded', amount: 900 }, at(95))]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([
      refundEvent('evt_full', env.charge, { providerRefundId: 'ref_full', outcome: 'succeeded', amount: 900, billfnRefundId }, at(95))
    ]);
    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_full' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps the full refund pending for a whole-charge event when a partial refund that reached the provider later failed', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    await lostAnswerAfterPartial(env, (ms) => (now += ms), 10_000);
    await env.deliver([refundEvent('evt_p300_failed', env.charge, { providerRefundId: 'ref_partial_300', outcome: 'failed', amount: 300 }, at(200))]);
    await env.deliver([refundEvent('evt_unmarked_1200', env.charge, { providerRefundId: 'ref_unmarked_1200', outcome: 'succeeded', amount: 1200 }, at(20))]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('decides an unmarked event while the partial refund before it is unresolved without retrying it', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    await lostAnswerAfterPartial(env, (ms) => (now += ms), 10_000);
    await env.deliver([refundEvent('evt_unmarked_900', env.charge, { providerRefundId: 'ref_unmarked_900', outcome: 'succeeded', amount: 900 }, at(20))]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('settles the full refund by its marked failure whatever the partial refund before it did', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    await lostAnswerAfterPartial(env, (ms) => (now += ms), 90_000);
    await env.deliver([refundEvent('evt_p300', env.charge, { providerRefundId: 'ref_partial_300', outcome: 'succeeded', amount: 300 }, at(115))]);
    const billfnRefundId = await fullRefundId(env);
    await env.deliver([refundEvent('evt_full', env.charge, { providerRefundId: 'ref_full', outcome: 'failed', amount: 1200, billfnRefundId }, at(95))]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'failed', providerRefundId: 'ref_full' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  /** A full refund whose answer is lost at t+0, then a 300 partial refund answered with its provider id `gapMs` later. */
  async function partialAfterLostFullAnswer(env: Awaited<ReturnType<typeof setup>>, advance: (ms: number) => void, gapMs: number) {
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode === 'full') {
        return new Promise<BillFnProviderRefundResult>(() => undefined);
      }
      return { operationStatus: 'applied', providerRefundId: 'ref_partial_300' };
    });
    void env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    advance(gapMs);
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    advance(180_000);
  }

  // Pullfrog PRRT_kwDOP-e7KM6-D7B3: a refund admitted after the event cannot have preceded it at the provider.
  it('settles a lost-answer full refund by its unmarked failure dated before a later partial refund was admitted', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    await partialAfterLostFullAnswer(env, (ms) => (now += ms), 90_000);
    await env.deliver([refundEvent('evt_full_failed', env.charge, { providerRefundId: 'ref_full_failed', outcome: 'failed', amount: 1200 }, at(5))]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'failed', providerRefundId: 'ref_full_failed' });
    expect((await env.refunds()).find((row) => row.mode === 'custom')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_partial_300' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a lost-answer full refund pending for an unmarked event that calls itself partial, even for the whole amount, and refuses another full refund', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    await partialAfterLostFullAnswer(env, (ms) => (now += ms), 90_000);
    await env.deliver([
      refundEvent('evt_other_partial', env.charge, { providerRefundId: 'ref_other', outcome: 'failed', amount: 1200, partial: true }, at(5))
    ]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    await expect(env.billfn.refundCharge({ subject: SUBJECT })).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a lost-answer full refund pending for an unmarked event when a later partial refund was admitted within the clock skew of it', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    await partialAfterLostFullAnswer(env, (ms) => (now += ms), 30_000);
    await env.deliver([refundEvent('evt_full_failed', env.charge, { providerRefundId: 'ref_full_failed', outcome: 'failed', amount: 1200 }, at(5))]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'pending' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('keeps a lost-answer full refund pending for an unmarked event when a legacy refund of the charge is stored, whatever its row time', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    // Written by an earlier release after its answer, so its row time says nothing about when it reached the provider.
    await storeLegacyRefund(env, { id: 'rfd_legacy_300', mode: 'custom', amount: 300, providerRefundId: 'ref_legacy_300', createdAt: at(170), updatedAt: at(170) });
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      return new Promise<BillFnProviderRefundResult>(() => undefined);
    });
    void env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    now += 180_000;
    await env.deliver([refundEvent('evt_full_failed', env.charge, { providerRefundId: 'ref_full_failed', outcome: 'failed', amount: 1200 }, at(5))]);

    expect((await env.refunds()).find((row) => row.mode === 'full' && row.id !== 'rfd_legacy_300')).toMatchObject({ status: 'pending' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['as the only refund of the charge', undefined],
    ['after a partial refund recorded as never sent', 'not_sent']
  ])('settles a lost-answer full refund by an unmarked whole-charge event %s', async (_case, phase) => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    env.refundCharge.mockImplementation(async (input) => {
      await input.recordChargeTotal?.(1200);
      if (input.mode !== 'full') {
        throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'not sent', details: { refundDispatch: phase } });
      }
      return new Promise<BillFnProviderRefundResult>(() => undefined);
    });
    if (phase) {
      await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 })).rejects.toBeDefined();
    }
    void env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(phase ? 2 : 1));
    now += 180_000;
    await env.deliver([refundEvent('evt_whole', env.charge, { providerRefundId: 'ref_whole', outcome: 'succeeded', amount: 1200 }, at(5))]);

    expect((await env.refunds()).find((row) => row.mode === 'full')).toMatchObject({ status: 'succeeded', providerRefundId: 'ref_whole' });
    expect(env.refundCharge).toHaveBeenCalledTimes(phase ? 2 : 1);
  });
});

describe('deferred settlement retries spend a time window, apart from receipt contention', () => {
  it.each([1_000, 15_000])('settles a history refund event without a queue after backfills %i ms apart before the answer', async (spacing) => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_rapid', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));
    const runs = Math.ceil(14_000 / spacing);
    for (let run = 0; run < runs; run += 1) {
      await backfill(env);
      now += spacing;
    }
    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    now += 15_000;
    await backfill(env);

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_rapid' }) }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  async function queuedDeferral(dated = true) {
    let now = Date.parse(ADMITTED_AT);
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const env = await setup([SUBJECT], { queue, now: () => new Date(now) });
    const worker = createBillFnReconciliationWorker(env.billfnConfig);
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const event = refundEvent('evt_history_queued', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 });
    env.history.push(dated ? event : undated(event));
    await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    await worker.runNext();
    env.history.length = 0;
    return { env, worker, queue, answer, refund, advance: (ms: number) => (now += ms), now: () => now };
  }

  it('settles a queued history retry deferred six times that then meets a held receipt, once the claim expires', async () => {
    const { env, worker, answer, refund, advance, now } = await queuedDeferral();
    for (let run = 0; run < 6; run += 1) {
      advance(15_000);
      await worker.runNext().catch(() => null);
    }
    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    await holdReceipts(env, now());
    advance(15_000);
    await expect(worker.runNext()).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    for (let run = 0; run < 2; run += 1) {
      advance(20 * 60 * 1000);
      await worker.runNext().catch(() => null);
    }

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_queued' }) }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('dead-letters a queued history retry whose receipt time is unreadable and marks it exhausted only by its first deferral decided at its settleBy', async () => {
    // Without the provider's or the receipt's time, the event's settleBy counts from its job's first deferral (t+15):
    // t+210 (run 14).
    const { env, worker, queue, advance } = await queuedDeferral(false);
    await unreadableReceiptTimes(env);
    const states: Array<string | undefined> = [];
    for (let run = 1; run <= 15; run += 1) {
      advance(15_000);
      for (const [at, amount] of [[6, 200], [13, 100]] as const) {
        if (run === at) {
          // Further refunds of the charge keep a dispatch awaiting its answer past the first one's window.
          heldAnswer(env);
          void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount });
          await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(run === 6 ? 2 : 3));
        }
      }
      await worker.runNext().catch(() => null);
      states.push((await deferredRetries(env))[0]!.deferredHistoryRetry);
    }

    expect(states).toEqual([...Array.from({ length: 13 }, () => 'queued'), 'exhausted', 'exhausted']);
    const [retry] = await deferredRetries(env);
    expect(retry).toMatchObject({ status: 'failed', attempts: 14 });
    expect(retry!.payload).toMatchObject({ firstDeferredAt: new Date(Date.parse(ADMITTED_AT) + 15_000).toISOString() });
    expect(await queue.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('keeps a queued retry whose settlement was decided before its settleBy, though its failure is recorded after', async () => {
    const { env, worker, queue, advance } = await queuedDeferral(false);
    await unreadableReceiptTimes(env);
    for (let run = 1; run <= 10; run += 1) {
      advance(15_000);
      if (run === 6) {
        heldAnswer(env);
        void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });
        await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
      }
      await worker.runNext().catch(() => null);
    }
    // The event's settleBy is t+210 (first deferral t+15). This run decides at t+205, while the 200 refund still awaits
    // its answer, and records its failure at t+215.
    expect((await deferredRetries(env))[0]!.payload).toMatchObject({ firstDeferredAt: new Date(Date.parse(ADMITTED_AT) + 15_000).toISOString() });
    advance(55_000);
    let crossed = false;
    env.hooks.beforeUpdateMany = (args) => {
      if (args.model === 'reconciliationJobs' && args.data?.status === 'failed' && !crossed) {
        crossed = true;
        advance(10_000);
      }
    };
    await expect(worker.runNext()).rejects.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    env.hooks.beforeUpdateMany = undefined;

    expect(crossed).toBe(true);
    expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'queued', status: 'failed' });
    advance(15_000);
    expect(await queue.claim('billfn-reconciliation', { leaseMs: 1_000 })).not.toBeNull();
  });

  it('retries a queued webhook replay whose refund settlement is deferred, and settles the refund once the answer names it', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    await env.deliverRetried([refundEvent('evt_replayed', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 })]);
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const queuedConfig = { ...env.billfnConfig, queue };
    const worker = createBillFnReconciliationWorker(queuedConfig);
    await createBillFn(queuedConfig).enqueueReconciliationJob({ kind: 'webhook-replay', provider: 'dodo', providerEventId: 'evt_replayed' });
    await expect(worker.runNext()).rejects.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });

    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    now += 15_000;
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'webhook-replay', status: 'succeeded' });

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_replayed' }) }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('settles a queued history retry once a refund admitted late in its window has answered', async () => {
    const { env, worker, advance } = await queuedDeferral();
    let answerLate!: (result: BillFnProviderRefundResult) => void;
    for (let run = 1; run <= 11; run += 1) {
      advance(15_000);
      if (run === 7) {
        answerLate = heldAnswer(env);
        void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });
        await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
      }
      if (run === 11) {
        answerLate({ operationStatus: 'applied', providerRefundId: 'ref_late' });
        await vi.waitFor(async () => expect((await env.refunds()).find((row) => row.amount === 200)).toMatchObject({ providerRefundId: 'ref_late' }));
      }
      await worker.runNext().catch(() => null);
    }

    // Run 10 was deferred past the window by the 200 refund; run 11 came after its answer.
    expect((await env.refunds()).find((row) => row.amount === 300)).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_queued' }) }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('stops a queued retry after five held receipts, each once the last claim may have expired, whatever its settlement window', async () => {
    const { env, worker, queue, answer, refund, advance, now } = await queuedDeferral();
    advance(15_000);
    await worker.runNext().catch(() => null);
    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    const conflicts: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      advance(run === 0 ? 15_000 : 15 * 60 * 1000);
      // An interrupted runner keeps refreshing its claim on the receipt.
      await holdReceipts(env, now());
      await expect(worker.runNext()).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
      conflicts.push(Number((await deferredRetries(env))[0]!.payload?.receiptConflicts));
    }

    expect(conflicts).toEqual([1, 2, 3, 4, 5]);
    const [retry] = await deferredRetries(env);
    expect(retry).toMatchObject({ status: 'failed', deferredHistoryRetry: 'exhausted' });
    expect(Date.parse(String(retry!.payload?.firstDeferredAt))).toBe(Date.parse(ADMITTED_AT) + 15_000);
    expect(await queue.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    expect((await env.refunds())[0]).toMatchObject({ status: 'succeeded' });
  });

  it('counts receipts held in a burst of backfills without a queue once per claim lease', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_burst', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));
    await backfill(env);
    env.history.length = 0;
    answer({ operationStatus: 'applied', providerRefundId: 'ref_a' });
    await refund;
    await holdReceipts(env, now);
    for (let run = 0; run < 10; run += 1) {
      now += 1_000;
      await backfill(env);
    }
    expect(await deferredRetries(env)).toEqual([
      expect.objectContaining({ deferredHistoryRetry: 'unqueued', payload: expect.objectContaining({ receiptConflicts: 1 }) })
    ]);

    now += 16 * 60 * 1000;
    await backfill(env);
    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_history_burst' }) }
    });
  });

  it('keeps the settlement window a retry recorded without a queue once it is moved onto one', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    env.history.push(refundEvent('evt_history_window', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }));
    await backfill(env);
    env.history.length = 0;
    now += 1_000;
    await backfill(env);
    const firstDeferredAt = (await deferredRetries(env))[0]!.payload?.firstDeferredAt;
    expect(firstDeferredAt).toBe(new Date(Date.parse(ADMITTED_AT) + 1_000).toISOString());

    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const queuedConfig = { ...env.billfnConfig, queue };
    const worker = createBillFnReconciliationWorker(queuedConfig);
    now += 15_000;
    await createBillFn(queuedConfig).enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
    await worker.runNext();
    await expect(worker.runNext()).rejects.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });

    expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'queued', payload: expect.objectContaining({ firstDeferredAt }) });
  });
});

describe("deferred settlement retries end by their event's settleBy, which later refunds never move", () => {
  const at = (seconds: number) => Date.parse(ADMITTED_AT) + seconds * 1000;

  /**
   * Refund A (300) loses its answer; its own failure event (dated t+5 unless `eventAt` says otherwise, `null` for none)
   * is read by a history backfill at t+0.
   */
  async function lostAnswerWithEvent(queued: boolean, eventAt: string | null = new Date(at(5)).toISOString()) {
    let now = at(0);
    let bumpOnDeferral = 0;
    // Fires between the settlement decision (its clock reading) and the failure record (a later reading).
    const track = vi.fn((event: string) => {
      if (event.endsWith('refund.settlement.deferred') && bumpOnDeferral) {
        now += bumpOnDeferral;
        bumpOnDeferral = 0;
      }
    });
    const queue = queued ? new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now }) : undefined;
    const env = await setup([SUBJECT], { now: () => new Date(now), metrics: { track }, ...(queue ? { queue } : {}) });
    const worker = queue ? createBillFnReconciliationWorker(env.billfnConfig) : undefined;
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const event = refundEvent('evt_a_failed', env.charge, { providerRefundId: 'ref_a', outcome: 'failed', amount: 300 }, eventAt ?? undefined);
    env.history.push(eventAt === null ? undated(event) : event);
    if (worker) {
      await env.billfn.enqueueReconciliationJob({ kind: 'notification-history-backfill', provider: 'dodo' });
      await worker.runNext();
    } else {
      await backfill(env);
    }
    env.history.length = 0;
    const run = async () => (worker ? worker.runNext().catch(() => null) : backfill(env));
    const dispatch = async (amount: number, calls: number) => {
      const answer = heldAnswer(env);
      void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount });
      await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(calls));
      return answer;
    };
    return {
      env,
      queue,
      track,
      run,
      dispatch,
      set: (seconds: number) => (now = at(seconds)),
      bumpOnDeferral: (ms: number) => (bumpOnDeferral = ms),
      pendingBump: () => bumpOnDeferral
    };
  }

  async function expectEventApplied(env: Awaited<ReturnType<typeof setup>>) {
    const a = (await env.refunds()).find((row) => row.amount === 300)!;
    expect(a).toMatchObject({ status: 'failed', metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_a_failed' }) } });
  }

  // Pullfrog PRRT_kwDOP-e7KM6-D7Bn: decided before the old window closed, recorded after it.
  it('without a queue, a deferral decided at +149 s and recorded at +151 s does not exhaust the retry, and a later dispatch never defers it', async () => {
    const { env, run, dispatch, set, bumpOnDeferral, pendingBump } = await lostAnswerWithEvent(false);
    set(15); await run();
    set(30); const answerC = await dispatch(100, 2); // C, admitted by the event's time + 60 s: awaits until +150
    for (const s of [30, 45, 60, 75, 90, 105, 120, 134]) { set(s); await run(); }
    set(149);
    bumpOnDeferral(2_000); // decided at +149 s, recorded at +151 s
    await run();
    expect(pendingBump()).toBe(0);
    expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'unqueued', status: 'failed' });
    set(155); answerC({ operationStatus: 'applied', providerRefundId: 'ref_c' });
    set(160); const answerD = await dispatch(200, 3); // D, admitted after the event's time + 60 s
    set(211); await run();
    set(225); answerD({ operationStatus: 'applied', providerRefundId: 'ref_d' });
    for (const s of [240, 300, 400]) { set(s); await run(); }
    await expectEventApplied(env);
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('without a queue, the same fixture decided and recorded at +149 s settles A from its event', async () => {
    const { env, run, dispatch, set } = await lostAnswerWithEvent(false);
    set(15); await run();
    set(30); const answerC = await dispatch(100, 2);
    for (const s of [30, 45, 60, 75, 90, 105, 120, 134, 149]) { set(s); await run(); }
    set(155); answerC({ operationStatus: 'applied', providerRefundId: 'ref_c' });
    set(160); const answerD = await dispatch(200, 3);
    set(211); await run();
    set(225); answerD({ operationStatus: 'applied', providerRefundId: 'ref_d' });
    for (const s of [240, 300, 400]) { set(s); await run(); }
    await expectEventApplied(env);
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  // Delta sibling refund-deferred-retry-premature-exhaustion: a deadline fixed from an earlier snapshot.
  it.each([false, true])('(queued=%s) a dispatch admitted late in the retries does not exhaust them before it can answer', async (queued) => {
    const { env, run, dispatch, set } = await lostAnswerWithEvent(queued);
    set(15); await run();
    for (const s of [30, 45, 60, 75, 90]) { set(s); await run(); }
    set(100); const answerC = await dispatch(100, 2);
    for (const s of [105, 120, 135, 150, 165, 180, 195]) { set(s); await run(); }
    set(198); answerC({ operationStatus: 'applied', providerRefundId: 'ref_c' });
    set(200); const answerD = await dispatch(200, 3);
    set(225); await run();
    set(240); answerD({ operationStatus: 'applied', providerRefundId: 'ref_d' });
    for (const s of [255, 330, 400, 500]) { set(s); await run(); }
    await expectEventApplied(env);
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])('(queued=%s) without the later dispatch the event settles A', async (queued) => {
    const { env, run, dispatch, set } = await lostAnswerWithEvent(queued);
    set(15); await run();
    for (const s of [30, 45, 60, 75, 90]) { set(s); await run(); }
    set(100); const answerC = await dispatch(100, 2);
    for (const s of [105, 120, 135, 150, 165, 180, 195]) { set(s); await run(); }
    set(198); answerC({ operationStatus: 'applied', providerRefundId: 'ref_c' });
    for (const s of [225, 255, 330]) { set(s); await run(); }
    await expectEventApplied(env);
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('(queued=%s) a refund admitted after the event time + 60 s never defers the event, which settles once A can no longer answer', async (queued) => {
    const { env, run, dispatch, set } = await lostAnswerWithEvent(queued);
    set(15); await run();
    set(70); await dispatch(200, 2); // B, admitted 65 s after the event's time; never answers
    for (const s of [30, 45, 60, 75, 90, 105]) { set(s); await run(); }
    expect((await env.refunds()).find((row) => row.amount === 300)).toMatchObject({ status: 'pending' });
    // A's answer window ends at +120; B still awaits its answer (until +190), but cannot be the event's refund.
    set(120); await run();
    await expectEventApplied(env);
    expect((await env.refunds()).find((row) => row.amount === 200)).toMatchObject({ status: 'pending' });
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'succeeded' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('dead-letters a queued webhook replay at its settleBy rather than after a count of deliveries, and settles a late-named one', async () => {
    let now = at(0);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    // Received at t+0, dated t+5: settleBy t+195.
    await env.deliverRetried([refundEvent('evt_replayed_late', env.charge, { providerRefundId: 'ref_late', outcome: 'failed', amount: 300 }, new Date(at(5)).toISOString())]);
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const queuedConfig = { ...env.billfnConfig, queue };
    const worker = createBillFnReconciliationWorker(queuedConfig);
    await createBillFn(queuedConfig).enqueueReconciliationJob({ kind: 'webhook-replay', provider: 'dodo', providerEventId: 'evt_replayed_late' });
    for (let delivery = 1; delivery <= 8; delivery += 1) {
      await expect(worker.runNext()).rejects.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated', settleBy: new Date(at(195)).toISOString() } });
      now += 15_000;
    }
    answer({ operationStatus: 'applied', providerRefundId: 'ref_late' });
    await refund;
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'webhook-replay', status: 'succeeded' });
    expect((await env.refunds())[0]).toMatchObject({ status: 'failed', providerRefundId: 'ref_late' });

    // An undated replay whose receipt time is unreadable and whose refunds keep awaiting is retried past 12 deliveries
    // until its settleBy (first deferral + 195 s), then dead-lettered.
    const second = await setup([SUBJECT], { now: () => new Date(now) });
    now = at(0);
    heldAnswer(second);
    void second.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(second.refundCharge).toHaveBeenCalledTimes(1));
    await second.deliverRetried([undated(refundEvent('evt_replayed_undated', second.charge, { providerRefundId: 'ref_x', outcome: 'failed', amount: 300 }))]);
    await unreadableReceiptTimes(second);
    const secondQueue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const secondConfig = { ...second.billfnConfig, queue: secondQueue };
    const secondWorker = createBillFnReconciliationWorker(secondConfig);
    await createBillFn(secondConfig).enqueueReconciliationJob({ kind: 'webhook-replay', provider: 'dodo', providerEventId: 'evt_replayed_undated' });
    for (let delivery = 1; delivery <= 14; delivery += 1) {
      if (delivery === 7) {
        heldAnswer(second);
        void second.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });
        await vi.waitFor(() => expect(second.refundCharge).toHaveBeenCalledTimes(2));
      }
      await expect(secondWorker.runNext()).rejects.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
      now += 15_000;
    }
    const replay = (await second.rows<BillFnReconciliationJob>('reconciliationJobs')).find((job) => job.kind === 'webhook-replay');
    expect(replay).toMatchObject({ status: 'failed', attempts: 14, payload: expect.objectContaining({ firstDeferredAt: new Date(at(0)).toISOString() }) });
    expect(await secondQueue.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    expect(second.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('dead-letters a redelivered message of a retry marked exhausted when its dead-lettering was interrupted, without running it', async () => {
    const { env, queue, run, dispatch, set } = await lostAnswerWithEvent(true, null);
    await unreadableReceiptTimes(env);
    set(15); await run(); // first deferral: settleBy t+210
    set(90); await dispatch(200, 2);
    set(195); await dispatch(100, 3);
    const fail = queue!.fail.bind(queue);
    let interrupted = false;
    queue!.fail = (async (id: string, options: Parameters<typeof fail>[1]) => {
      if (options?.deadLetter && !interrupted) {
        interrupted = true;
        throw new Error('worker stopped');
      }
      return fail(id, options);
    }) as typeof queue.fail;
    for (const s of [30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210]) { set(s); await run(); }
    expect(interrupted).toBe(true);
    const [retry] = await deferredRetries(env);
    expect(retry).toMatchObject({ deferredHistoryRetry: 'exhausted', status: 'failed' });

    set(210 + 16 * 60);
    // The job record, not null: a worker draining the queue goes on to the next message.
    await expect(run()).resolves.toMatchObject({ id: retry!.id, status: 'failed' });
    expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'exhausted', status: 'failed', attempts: retry!.attempts });
    set(210 + 40 * 60);
    expect(await queue!.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  // Pullfrog PRRT_kwDOP-e7KM6-Hky4: the spent mark is fenced at the claim, not only by runNext's check.
  it('never claims a retry marked exhausted: not a run that read it just before the mark, nor runNext, worker.run or the by-ID route, while a new replay runs', async () => {
    const { env, queue, run, dispatch, set } = await lostAnswerWithEvent(true, null);
    await unreadableReceiptTimes(env);
    set(15); await run(); // first deferral: settleBy t+210
    set(90); await dispatch(200, 2);
    set(195); await dispatch(100, 3);
    for (const s of [30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195]) { set(s); await run(); }
    const [pending] = await deferredRetries(env);
    expect(pending).toMatchObject({ status: 'failed', deferredHistoryRetry: 'queued' });
    const message = { type: 'webhook-event' as const, jobId: pending!.id, provider: 'dodo' as const, providerEventId: 'evt_a_failed' };
    const other = createBillFnReconciliationWorker(env.billfnConfig);

    // A second runner reads the failed record after the deciding run recorded it, and claims it once the mark is written.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let atClaim!: () => void;
    const otherAtClaim = new Promise<void>((resolve) => (atClaim = resolve));
    let phase: 'armed' | 'racing' | 'done' = 'armed';
    let racing: Promise<unknown> | undefined;
    env.hooks.beforeUpdateMany = async (args) => {
      if (args.model !== 'reconciliationJobs') {
        return;
      }
      if (phase === 'armed' && args.data?.deferredHistoryRetry === 'exhausted') {
        phase = 'racing';
        racing = other.run(message).then(
          () => 'ran',
          (error: unknown) => error
        );
        await otherAtClaim;
      } else if (phase === 'racing' && args.data?.status === 'running') {
        phase = 'done';
        atClaim();
        await gate;
      }
    };
    set(210); await run();
    release();
    await expect(racing).resolves.toMatchObject({ code: 'BILLFN_CONFLICT', message: 'Reconciliation job was claimed by another runner' });
    env.hooks.beforeUpdateMany = undefined;
    const [spent] = await deferredRetries(env);
    expect(spent).toMatchObject({ status: 'failed', deferredHistoryRetry: 'exhausted' });

    set(210 + 16 * 60);
    await expect(other.run(message)).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', message: 'Webhook event retry is exhausted' });
    await expect(createBillFn(env.billfnConfig).runReconciliationJob({ jobId: spent!.id })).rejects.toMatchObject({
      message: 'Webhook event retry is exhausted'
    });
    await queue!.enqueue('billfn-reconciliation', message);
    await expect(other.runNext()).resolves.toMatchObject({ id: spent!.id, status: 'failed' });
    expect(await queue!.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'exhausted', attempts: spent!.attempts });

    // An operator's new replay is its own job and runs.
    await createBillFn(env.billfnConfig).enqueueReconciliationJob({ kind: 'webhook-replay', provider: 'dodo', providerEventId: 'evt_a_failed' });
    await expect(other.runNext()).resolves.toMatchObject({ kind: 'webhook-replay', status: 'succeeded', attempts: 1 });
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('does not mark a retry spent by a run whose failure a later run on the same clock reading replaced, and retries its message', async () => {
    const { env, queue, run, dispatch, set } = await lostAnswerWithEvent(true, null);
    await unreadableReceiptTimes(env);
    set(15); await run(); // first deferral: settleBy t+210
    set(90); await dispatch(200, 2);
    set(195); await dispatch(100, 3);
    for (const s of [30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195]) { set(s); await run(); }
    const [before] = await deferredRetries(env);
    const message = { type: 'webhook-event' as const, jobId: before!.id, provider: 'dodo' as const, providerEventId: 'evt_a_failed' };
    const other = createBillFnReconciliationWorker(env.billfnConfig);
    // Once the deciding run recorded its failure and read it to judge it, a by-ID run fails it again at the same time.
    let armed = true;
    env.hooks.afterFindOne = async (args, found) => {
      const job = found as BillFnReconciliationJob | null;
      if (armed && args.model === 'reconciliationJobs' && job?.status === 'failed' && job.attempts === before!.attempts + 1) {
        armed = false;
        await expect(other.run(message)).rejects.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
      }
    };
    set(210); await run();
    env.hooks.afterFindOne = undefined;
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'queued', attempts: before!.attempts + 2 });

    // Its message is retried and meets the later run's outcome.
    set(225); await run();
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'exhausted', attempts: before!.attempts + 3 });
    set(225 + 40 * 60);
    expect(await queue!.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('never claims a retry marked exhausted by a run whose clock was behind, even when the mark repeats the time a claimant read', async () => {
    const { env, run, dispatch, set } = await lostAnswerWithEvent(true, null);
    await unreadableReceiptTimes(env);
    set(15); await run(); // first deferral: settleBy t+210
    set(90); await dispatch(200, 2);
    set(195); await dispatch(100, 3);
    for (const s of [30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195]) { set(s); await run(); }
    const [first] = await deferredRetries(env);
    const message = { type: 'webhook-event' as const, jobId: first!.id, provider: 'dodo' as const, providerEventId: 'evt_a_failed' };
    const other = createBillFnReconciliationWorker(env.billfnConfig);
    // A by-ID run fails it at t+225 without judging it; a claimant then reads that record and pauses before claiming.
    set(225);
    await expect(other.run(message)).rejects.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    const [read] = await deferredRetries(env);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let atClaim!: () => void;
    const claimantAtClaim = new Promise<void>((resolve) => (atClaim = resolve));
    let armed = true;
    env.hooks.beforeUpdateMany = async (args) => {
      if (armed && args.model === 'reconciliationJobs' && args.data?.status === 'running') {
        armed = false;
        atClaim();
        await gate;
      }
    };
    const claimant = other.run(message).then(
      () => 'ran',
      (error: unknown) => error
    );
    await claimantAtClaim;
    // The queue's run, 1 ms behind, fails it at t+225 - 1 ms and marks it spent at t+225, the time the claimant read.
    set(224.999); await run();
    const [spent] = await deferredRetries(env);
    expect(spent).toMatchObject({ status: 'failed', deferredHistoryRetry: 'exhausted', attempts: read!.attempts + 1, updatedAt: read!.updatedAt });
    release();
    await expect(claimant).resolves.toMatchObject({ code: 'BILLFN_CONFLICT', message: 'Reconciliation job was claimed by another runner' });
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'exhausted', attempts: read!.attempts + 1 });
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('releases the receipt when the failure record is lost and leaves exhaustion to the next run', async () => {
    const { env, queue, run, dispatch, set } = await lostAnswerWithEvent(true, null);
    await unreadableReceiptTimes(env);
    set(15); await run(); // first deferral: settleBy t+210
    set(90); await dispatch(200, 2);
    set(195); await dispatch(100, 3);
    for (const s of [30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195]) { set(s); await run(); }
    let lose = true;
    env.hooks.afterUpdateMany = (args) => {
      if (lose && args.model === 'reconciliationJobs' && args.data?.status === 'failed') {
        lose = false;
        return 0;
      }
    };
    set(210); await run();
    env.hooks.afterUpdateMany = undefined;
    expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'queued' });
    expect(await env.rows('webhookReceipts')).toContainEqual(expect.objectContaining({
      providerEventId: 'evt_a_failed', processedAt: null, processingJobId: null
    }));
    // The next run can take the released receipt and record its own deferral past the deadline.
    set(225); await run();
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'exhausted' });
    set(225 + 60 * 60);
    expect(await queue!.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it('never claims a retry marked exhausted without a queue: a backfill, worker.run and the by-ID route leave it as marked', async () => {
    const { env, run, dispatch, set } = await lostAnswerWithEvent(false, null);
    await unreadableReceiptTimes(env);
    set(15); await run();
    set(90); await dispatch(200, 2);
    set(195); await dispatch(100, 3);
    for (const s of [30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210]) { set(s); await run(); }
    const [spent] = await deferredRetries(env);
    expect(spent).toMatchObject({ status: 'failed', deferredHistoryRetry: 'exhausted' });

    set(210 + 16 * 60);
    const message = { type: 'webhook-event' as const, jobId: spent!.id, provider: 'dodo' as const, providerEventId: 'evt_a_failed' };
    await expect(createBillFnReconciliationWorker(env.billfnConfig).run(message)).rejects.toMatchObject({ message: 'Webhook event retry is exhausted' });
    await expect(createBillFn(env.billfnConfig).runReconciliationJob({ jobId: spent!.id })).rejects.toMatchObject({
      message: 'Webhook event retry is exhausted'
    });
    await run();
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'exhausted', attempts: spent!.attempts });
    expect(env.refundCharge).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])('(queued=%s) an undated event is never deferred by a refund admitted after BillFn received it, and is decided once the refunds it may be can no longer answer', async (queued) => {
    const { env, run, dispatch, set } = await lostAnswerWithEvent(queued, null);
    set(15); await run();
    set(70); await dispatch(200, 2); // B, admitted 70 s after the receipt; never answers
    for (const s of [30, 45, 60, 75, 90, 105]) { set(s); await run(); }
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed' });
    // A's answer window ends at +120: the undated event names no refund it can settle, and is processed.
    set(120); await run();
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'succeeded', deferredHistoryRetry: queued ? 'queued' : 'unqueued' });
    expect((await env.refunds()).map((row) => row.status)).toEqual(['pending', 'pending']);
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('dead-letters a redelivered replay message marked spent when its dead-lettering was interrupted, without running it, and a new replay still runs', async () => {
    let now = at(0);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    await env.deliverRetried([undated(refundEvent('evt_replay_interrupted', env.charge, { providerRefundId: 'ref_x', outcome: 'failed', amount: 300 }))]);
    await unreadableReceiptTimes(env);
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>({ now: () => now });
    const queuedConfig = { ...env.billfnConfig, queue };
    const worker = createBillFnReconciliationWorker(queuedConfig);
    const fail = queue.fail.bind(queue);
    let interrupted = false;
    queue.fail = (async (id: string, options: Parameters<typeof fail>[1]) => {
      if (options?.deadLetter && !interrupted) {
        interrupted = true;
        throw new Error('worker stopped');
      }
      return fail(id, options);
    }) as typeof queue.fail;
    await createBillFn(queuedConfig).enqueueReconciliationJob({ kind: 'webhook-replay', provider: 'dodo', providerEventId: 'evt_replay_interrupted' });
    // First deferral at t+0: settleBy t+195. A 200 refund admitted at t+90 keeps one awaiting past it.
    for (let delivery = 1; delivery <= 14; delivery += 1) {
      if (delivery === 7) {
        heldAnswer(env);
        void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 200 });
        await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(2));
      }
      await worker.runNext().catch(() => null);
      now += 15_000;
    }
    expect(interrupted).toBe(true);
    const replay = (await env.rows<BillFnReconciliationJob>('reconciliationJobs')).find((job) => job.kind === 'webhook-replay')!;
    expect(replay).toMatchObject({ status: 'failed', attempts: 14, deferredHistoryRetry: 'exhausted' });

    now += 16 * 60 * 1000;
    await expect(worker.runNext()).resolves.toMatchObject({ id: replay.id, status: 'failed', attempts: 14 });
    expect(await queue.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    // An operator's new replay is its own job and runs.
    await createBillFn(queuedConfig).enqueueReconciliationJob({ kind: 'webhook-replay', provider: 'dodo', providerEventId: 'evt_replay_interrupted' });
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'webhook-replay', status: 'succeeded' });
    expect(env.refundCharge).toHaveBeenCalledTimes(2);
  });

  it('defers an event whose provider time cannot be represented by its receipt time, and never places a refund by that time', async () => {
    const now = at(0);
    let clock = now;
    const env = await setup([SUBJECT], { now: () => new Date(clock) });
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const event = refundEvent('evt_far_future', env.charge, { providerRefundId: 'ref_x', outcome: 'failed', amount: 300 }, '9999999999999999');
    await expect(env.deliverRetried([event])).resolves.toMatchObject({
      details: { reason: 'refund_settlement_uncorrelated', settleBy: new Date(at(195)).toISOString() }
    });
    clock = at(121);
    await env.deliver([event]);
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('counts a legacy refund among those an event may be whatever its row time, leaving the event ambiguous rather than settling another refund', async () => {
    let now = at(0);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    env.refundCharge.mockRejectedValueOnce(unknownOutcome());
    await expect(env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 })).rejects.toBeDefined();
    // A 0.8.x instance sent B at t+0 and wrote its row once its unreadable answer came back, at t+70.
    await storeLegacyRefund(env, {
      id: 'rfd_legacy_b',
      mode: 'custom',
      amount: 300,
      status: 'pending',
      operationStatus: 'pending',
      createdAt: new Date(at(70)).toISOString(),
      updatedAt: new Date(at(70)).toISOString()
    });
    now = at(130);
    await env.deliver([refundEvent('evt_b_failed', env.charge, { providerRefundId: 'ref_b', outcome: 'failed', amount: 300 }, new Date(at(5)).toISOString())]);

    const rows = await env.refunds();
    expect(rows.find((row) => row.id === 'rfd_legacy_b')).toMatchObject({ status: 'pending' });
    const current = rows.find((row) => row.id !== 'rfd_legacy_b')!;
    expect(current.status).toBe('pending');
    expect(current.providerRefundId).toBeUndefined();
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it("runs a replay enqueued with a payload naming the retry state, which BillFn keeps for itself", async () => {
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>();
    const env = await setup([SUBJECT], { queue });
    const worker = createBillFnReconciliationWorker(env.billfnConfig);
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await env.deliver([refundEvent('evt_reserved', env.charge, { providerRefundId: 'ref_1', outcome: 'succeeded', amount: 300 })]);
    while (await worker.runNext()) {
      // Drains the event's own job.
    }
    const enqueued = await env.billfn.enqueueReconciliationJob({
      kind: 'webhook-replay',
      provider: 'dodo',
      providerEventId: 'evt_reserved',
      payload: {
        note: 'kept',
        retryExhaustedAt: '2000-01-01T00:00:00.000Z',
        firstDeferredAt: '2000-01-01T00:00:00.000Z',
        receiptConflicts: 5,
        receiptConflictAt: '2000-01-01T00:00:00.000Z',
        webhookDeliveryHandedOff: true
      },
      deferredHistoryRetry: 'exhausted'
    } as never);
    // The retry budget and handoff are internal; other payload keys remain the caller's.
    expect(enqueued.ok && enqueued.data.job.payload).toEqual({ note: 'kept', retryExhaustedAt: '2000-01-01T00:00:00.000Z' });
    expect(enqueued.ok && enqueued.data.job.deferredHistoryRetry).toBeUndefined();
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'webhook-replay', status: 'succeeded' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  // Pullfrog PRRT_kwDOP-e7KM6-KR3S: the delivery cap ends the message even when the job cannot be marked spent.
  it('dead-letters a retry message at its delivery cap while a concurrent worker.run holds its job, leaving that run and its record unmarked, and a backfill settles the event', async () => {
    const { env, queue, run, set } = await lostAnswerWithEvent(true);
    set(15); await run(); // first deferral (settleBy t+200): failed, retried at t+30
    set(30);
    await spendDeliveriesBeforeCap(queue!);
    const [retry] = await deferredRetries(env);
    expect(retry).toMatchObject({ status: 'failed', deferredHistoryRetry: 'queued' });
    const message = { type: 'webhook-event' as const, jobId: retry!.id, provider: 'dodo' as const, providerEventId: 'evt_a_failed' };
    const other = createBillFnReconciliationWorker(env.billfnConfig);
    // The concurrent run claims the job and pauses once it reads its receipt.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    let armed = true;
    env.hooks.afterFindOne = async (args) => {
      if (armed && args.model === 'webhookReceipts') {
        armed = false;
        held();
        await gate;
      }
    };
    const concurrent = other.run(message).then(() => 'ran', (error: unknown) => error);
    await holding;
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'running' });

    await expect(createBillFnReconciliationWorker(env.billfnConfig).runNext()).rejects.toMatchObject({
      message: 'Reconciliation job is already running'
    });
    // Dead-lettered, not put back: no message is left, now or after any claim lease.
    expect(await queue!.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    set(30 + 60 * 60);
    expect(await queue!.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();
    // The held run is undisturbed and its record is not marked spent; the retry goes back to backfills.
    set(31);
    release();
    await expect(concurrent).resolves.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    env.hooks.afterFindOne = undefined;
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'unqueued', attempts: retry!.attempts + 1 });

    // Once A's answer window has passed, a backfill queues the retry again and it settles A from its event.
    set(150);
    await backfill(env);
    expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'queued' });
    for (let delivery = 0; delivery < 3; delivery += 1) {
      await run();
    }
    await expectEventApplied(env);
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'succeeded' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('dead-letters a retry message at its delivery cap whose run lost its claim, recording no failure, and a backfill settles the event', async () => {
    const { env, queue, run, set } = await lostAnswerWithEvent(true);
    set(15); await run();
    set(30);
    await spendDeliveriesBeforeCap(queue!);
    const [retry] = await deferredRetries(env);
    // Another runner's write lands first: the claim of the delivery at the cap matches nothing.
    let armed = true;
    env.hooks.beforeUpdateMany = (args) => {
      if (armed && args.model === 'reconciliationJobs' && args.data?.status === 'running') {
        armed = false;
        args.where = [...(args.where ?? []), { field: 'id', value: 'claim-lost' }].map((clause) => ({ operator: 'eq', ...clause }));
      }
    };
    await expect(createBillFnReconciliationWorker(env.billfnConfig).runNext()).rejects.toMatchObject({
      message: 'Reconciliation job was claimed by another runner'
    });
    env.hooks.beforeUpdateMany = undefined;
    expect(armed).toBe(false);
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'unqueued', attempts: retry!.attempts });
    set(30 + 60 * 60);
    expect(await queue!.claim('billfn-reconciliation', { leaseMs: 1_000 })).toBeNull();

    set(150);
    await backfill(env);
    for (let delivery = 0; delivery < 3; delivery += 1) {
      await run();
    }
    await expectEventApplied(env);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['its run lost its claim and the return to backfills', 'unqueued'],
    ['its run recorded the failure and the spent mark', 'exhausted']
  ])('keeps a capped retry message recoverable when %s cannot be written', async (_case, failingWrite) => {
    const { env, queue, run, set, track } = await lostAnswerWithEvent(true);
    set(15); await run();
    set(30);
    await spendDeliveriesBeforeCap(queue!);
    const [retry] = await deferredRetries(env);
    let claimArmed = failingWrite === 'unqueued';
    let failed = false;
    env.hooks.beforeUpdateMany = (args) => {
      if (args.model !== 'reconciliationJobs') {
        return;
      }
      if (claimArmed && args.data?.status === 'running') {
        claimArmed = false;
        args.where = [...(args.where ?? []), { field: 'id', value: 'claim-lost' }].map((clause) => ({ operator: 'eq', ...clause }));
      } else if (args.data?.deferredHistoryRetry === failingWrite) {
        failed = true;
        throw new Error('job store unavailable');
      }
    };
    await expect(createBillFnReconciliationWorker(env.billfnConfig).runNext()).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    env.hooks.beforeUpdateMany = undefined;
    expect(failed).toBe(true);
    await expectCappedRetryPending(queue!, track, retry!.id);
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'queued' });

    set(30 + 60 * 60);
    await expect(run()).resolves.toMatchObject({ id: retry!.id, status: 'succeeded' });
    await expectEventApplied(env);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('keeps a capped retry message recoverable when the spent-state lookup fails before the run', async () => {
    const { env, queue, run, set, track } = await lostAnswerWithEvent(true);
    set(15); await run();
    set(30);
    await spendDeliveriesBeforeCap(queue!);
    const [retry] = await deferredRetries(env);
    let armed = true;
    env.hooks.afterFindOne = (args) => {
      if (armed && args.model === 'reconciliationJobs') {
        armed = false;
        throw new Error('job store unavailable');
      }
    };
    await expect(createBillFnReconciliationWorker(env.billfnConfig).runNext()).rejects.toThrow('job store unavailable');
    env.hooks.afterFindOne = undefined;
    await expectCappedRetryPending(queue!, track, retry!.id);
    expect((await deferredRetries(env))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'queued', attempts: retry!.attempts });
    set(30 + 60 * 60);
    await expect(run()).resolves.toMatchObject({ id: retry!.id, status: 'succeeded' });
    await expectEventApplied(env);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });
});

describe('terminal refund event decisions confirmed on what the ledgers read, legacy refunds included', () => {
  /** A succeeded partial refund (which creates the charge's ledger) and the metrics the service tracked. */
  async function settledPartial() {
    const tracked: string[] = [];
    const env = await setup([SUBJECT], { metrics: { track: (event: string) => void tracked.push(event) } as never });
    await env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 100 });
    return { env, tracked };
  }

  function legacyPending(env: Awaited<ReturnType<typeof setup>>) {
    return storeLegacyRefund(env, { id: 'rfd_legacy_mid', status: 'pending', operationStatus: 'pending', providerRefundId: 'ref_legacy_mid' });
  }

  function expectLegacySettled(rows: BillFnRefund[]) {
    expect(rows.find((row) => row.id === 'rfd_legacy_mid')).toMatchObject({
      status: 'failed',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_legacy_mid' }) }
    });
  }

  // CodeRabbit PRRT_kwDOP-e7KM6-NRxH, pullfrog PRRT_kwDOP-e7KM6-NTqs: a legacy row moves no ledger revision.
  it('settles the legacy refund an earlier release stores between the scan and its confirming read', async () => {
    const { env, tracked } = await settledPartial();
    let ledgerRead = false;
    let stored = false;
    env.hooks.afterFindOne = (args) => {
      ledgerRead ||= args.model === 'refundLedgers';
    };
    env.hooks.afterFindMany = async (args) => {
      // After the first scan's legacy read: the 0.8.x instance stores the event's refund.
      if (ledgerRead && !stored && args.model === 'refunds') {
        stored = true;
        await legacyPending(env);
      }
    };

    await env.deliver([refundEvent('evt_legacy_mid', env.charge, { providerRefundId: 'ref_legacy_mid', outcome: 'failed' })]);
    env.hooks.afterFindOne = undefined;
    env.hooks.afterFindMany = undefined;

    expect(stored).toBe(true);
    expect(tracked.some((name) => name.endsWith('refund.settlement.unmatched'))).toBe(false);
    expectLegacySettled(await env.refunds());
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('settles the legacy refund an earlier release stores while the settling update confirms a write-nothing decision', async () => {
    let now = Date.parse(ADMITTED_AT);
    const tracked: string[] = [];
    const env = await setup([SUBJECT], { now: () => new Date(now), metrics: { track: (event: string) => void tracked.push(event) } as never });
    const answerA = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    // Dated t+100 and delivered at t+120, once A's answer window has closed: the scan chooses A, the lost answer.
    const event = refundEvent('evt_legacy_mid', env.charge, { providerRefundId: 'ref_legacy_mid', outcome: 'failed', amount: 300 }, new Date(now + 100_000).toISOString());
    now += 120_000;
    let reads = 0;
    let nested = false;
    env.hooks.afterFindOne = async (args) => {
      if (nested || args.model !== 'refundLedgers') {
        return;
      }
      reads += 1;
      nested = true;
      if (reads === 1) {
        // After the scan's read: A answers with its own refund id, so the update's pass names nothing for the event.
        answerA({ operationStatus: 'applied', providerRefundId: 'ref_a' });
        await refundA;
      } else if (reads === 3) {
        // The update's confirming read: the 0.8.x instance has just stored the event's refund.
        await legacyPending(env);
      }
      nested = false;
    };

    await env.deliver([event]);
    env.hooks.afterFindOne = undefined;

    expect(reads).toBeGreaterThanOrEqual(3);
    const rows = await env.refunds();
    expectLegacySettled(rows);
    expect(rows.find((row) => row.providerRefundId === 'ref_a')).toMatchObject({ status: 'succeeded' });
    expect(rows.find((row) => row.providerRefundId === 'ref_a')?.metadata?.billfnSettlement).toBeUndefined();
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  // Delta review (gpt-6.2-sol): a pass that writes only the legacy refunds it folded confirms its decision too.
  it('settles the legacy refund stored while the settling update writes an unrelated legacy refund it folded', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    const answerA = heldAnswer(env);
    const refundA = env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const event = refundEvent('evt_legacy_mid', env.charge, { providerRefundId: 'ref_legacy_mid', outcome: 'failed', amount: 300 }, new Date(now + 100_000).toISOString());
    now += 120_000;
    let reads = 0;
    let nested = false;
    let otherStored = false;
    env.hooks.afterFindOne = async (args) => {
      if (nested || args.model !== 'refundLedgers') {
        return;
      }
      reads += 1;
      nested = true;
      if (reads === 1) {
        answerA({ operationStatus: 'applied', providerRefundId: 'ref_a' });
        await refundA;
      } else if (reads === 3) {
        await legacyPending(env);
      }
      nested = false;
    };
    env.hooks.afterFindMany = async (args) => {
      // After the scan's legacy read: an unrelated legacy refund the update's pass folds, and so writes.
      if (nested || otherStored || reads !== 1 || args.model !== 'refunds') {
        return;
      }
      otherStored = true;
      nested = true;
      await storeLegacyRefund(env, { id: 'rfd_legacy_other', mode: 'custom', amount: 50, providerRefundId: 'ref_legacy_other' });
      nested = false;
    };

    await env.deliver([event]);
    env.hooks.afterFindOne = undefined;
    env.hooks.afterFindMany = undefined;

    expect(otherStored).toBe(true);
    const rows = await env.refunds();
    expectLegacySettled(rows);
    expect(rows.find((row) => row.id === 'rfd_legacy_other')).toMatchObject({ status: 'succeeded' });
    expect(rows.find((row) => row.id === 'rfd_legacy_other')?.metadata?.billfnSettlement).toBeUndefined();
    expect(rows.find((row) => row.providerRefundId === 'ref_a')).toMatchObject({ status: 'succeeded' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  // Delta review (gpt-6.2-sol): a pass that settles a refund the event does not name confirms its read too.
  it('settles the legacy refund an earlier release stores while the settling update would settle a lost-answer refund in its place', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    // B's answer is lost; the event, dated t+100 and delivered at t+120, is the legacy refund's.
    const event = refundEvent('evt_legacy_mid', env.charge, { providerRefundId: 'ref_legacy_mid', outcome: 'failed', amount: 300 }, new Date(now + 100_000).toISOString());
    now += 120_000;
    let reads = 0;
    let nested = false;
    let stored = false;
    env.hooks.afterFindOne = (args) => {
      reads += !nested && args.model === 'refundLedgers' ? 1 : 0;
    };
    env.hooks.afterFindMany = async (args) => {
      // After the settling update's legacy read: the 0.8.x instance stores the event's refund.
      if (nested || stored || reads !== 2 || args.model !== 'refunds') {
        return;
      }
      stored = true;
      nested = true;
      await legacyPending(env);
      nested = false;
    };

    await env.deliver([event]);
    env.hooks.afterFindOne = undefined;
    env.hooks.afterFindMany = undefined;

    expect(stored).toBe(true);
    const rows = await env.refunds();
    expectLegacySettled(rows);
    const lostAnswer = rows.find((row) => row.mode === 'custom');
    expect(lostAnswer).toMatchObject({ status: 'pending' });
    expect(lostAnswer?.providerRefundId).toBeUndefined();
    expect(lostAnswer?.metadata?.billfnSettlement).toBeUndefined();
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('still leaves an event unmatched when neither read finds a refund it could be', async () => {
    const { env, tracked } = await settledPartial();

    await env.deliver([refundEvent('evt_nobody', env.charge, { providerRefundId: 'ref_nobody', outcome: 'failed' })]);

    expect(tracked.some((name) => name.endsWith('refund.settlement.unmatched'))).toBe(true);
    expect(await env.refunds()).toEqual([expect.objectContaining({ status: 'succeeded', providerRefundId: 'ref_1' })]);
    expect((await env.refunds())[0]!.metadata?.billfnSettlement).toBeUndefined();
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  /** The adapter carries BillFn's refund id back in its refund events, as Dodo's refund metadata does. */
  function carryRefundMarker(env: Awaited<ReturnType<typeof setup>>) {
    (env.billfnConfig.providers.dodo!.capabilities as { refundMarker?: boolean }).refundMarker = true;
  }

  /** A marked lost-answer refund B (held answer), and the 0.8.x refund's unmarked event, delivered at +120 s. */
  async function markedLostAnswer() {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    carryRefundMarker(env);
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const event = refundEvent('evt_legacy_mid', env.charge, { providerRefundId: 'ref_legacy_mid', outcome: 'failed', amount: 300 }, new Date(now + 100_000).toISOString());
    now += 120_000;
    return { env, event };
  }

  async function expectLostAnswerUntouched(env: Awaited<ReturnType<typeof setup>>) {
    const lostAnswer = (await env.refunds()).find((row) => row.mode === 'custom');
    expect(lostAnswer).toMatchObject({ status: 'pending' });
    expect(lostAnswer?.providerRefundId).toBeUndefined();
    expect(lostAnswer?.metadata?.billfnSettlement).toBeUndefined();
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  }

  // Pullfrog PRRT_kwDOP-e7KM6-QKJd: no read or write fence sees a 0.8.x row stored after the event was decided, so an
  // unmarked event never infers onto a refund whose dispatch sent BillFn's marker.
  it('never settles a marked lost-answer refund for an unmarked event delivered before the 0.8.x refund it reports is stored', async () => {
    const { env, event } = await markedLostAnswer();

    await env.deliver([event]);
    await legacyPending(env);

    await expectLostAnswerUntouched(env);
  });

  it('never settles a marked lost-answer refund for an unmarked event while a 0.8.x refund is stored after the confirming read', async () => {
    const { env, event } = await markedLostAnswer();
    let stored = false;
    env.hooks.beforeUpdateMany = async (args) => {
      // A settling write, after its confirming read and before its conditional ledger write, is where a 0.8.x row
      // insert (which moves no revision) goes unseen.
      if (stored || args.model !== 'refundLedgers') {
        return;
      }
      stored = true;
      await legacyPending(env);
    };

    await env.deliver([event]);
    env.hooks.beforeUpdateMany = undefined;

    // The event settles nothing, so there is no ledger write to interleave with; the 0.8.x row then lands afterwards.
    expect(stored).toBe(false);
    await legacyPending(env);
    await expectLostAnswerUntouched(env);
    expect((await env.refunds()).find((row) => row.id === 'rfd_legacy_mid')).toMatchObject({ status: 'pending' });
  });

  it('still settles a marked lost-answer refund from its own marked event', async () => {
    const { env } = await markedLostAnswer();
    const b = (await env.refunds()).find((row) => row.mode === 'custom')!;

    await env.deliver([
      refundEvent('evt_marked', env.charge, { providerRefundId: 'ref_b', outcome: 'failed', amount: 300, billfnRefundId: b.id })
    ]);

    expect((await env.refunds()).find((row) => row.id === b.id)).toMatchObject({
      status: 'failed',
      providerRefundId: 'ref_b',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_marked' }) }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  // Delta review (gpt-6.2-sol) refund-settlement-unknown-failure-unreachable: the answer may still name the event's id.
  it('defers an unmarked event while a marked refund awaits its answer, and settles that refund by the id its answer names', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    carryRefundMarker(env);
    const answer = heldAnswer(env);
    const refund = env.billfn.refundCharge({ subject: SUBJECT });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    now += 30_000;
    const event = refundEvent('evt_unmarked_own', env.charge, { providerRefundId: 'ref_b', outcome: 'failed', amount: 1200 }, new Date(now).toISOString());

    await expect(env.deliverRetried([event])).resolves.toMatchObject({ details: { reason: 'refund_settlement_uncorrelated' } });
    expect((await env.refunds())[0]).toMatchObject({ status: 'pending' });
    answer({ operationStatus: 'applied', providerRefundId: 'ref_b' });
    await refund;
    now += 1_000;
    await env.deliver([event]);

    expect((await env.refunds())[0]).toMatchObject({
      status: 'failed',
      providerRefundId: 'ref_b',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_unmarked_own' }) }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('still settles the single unnamed refund from an unmarked event on an adapter without the marker (Apple)', async () => {
    let now = Date.parse(ADMITTED_AT);
    const env = await setup([SUBJECT], { now: () => new Date(now) });
    heldAnswer(env);
    void env.billfn.refundCharge({ subject: SUBJECT, mode: 'custom', amount: 300 });
    await vi.waitFor(() => expect(env.refundCharge).toHaveBeenCalledTimes(1));
    const event = refundEvent('evt_unmarked', env.charge, { providerRefundId: 'ref_b', outcome: 'failed', amount: 300 }, new Date(now + 100_000).toISOString());
    now += 120_000;

    await env.deliver([event]);

    expect((await env.refunds()).find((row) => row.mode === 'custom')).toMatchObject({
      status: 'failed',
      providerRefundId: 'ref_b',
      metadata: { billfnSettlement: expect.objectContaining({ providerEventId: 'evt_unmarked' }) }
    });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });
});

describe('queued refund events that meet a conflict', () => {
  const queueName = 'billfn-reconciliation';
  const settlementDelay = 15_000;
  const jobLease = REFUND_RECEIPT_LEASE;

  function expectLedgerContended(run: Promise<unknown>) {
    return expect(run).rejects.toMatchObject({ details: { reason: 'refund_ledger_contended' } });
  }

  async function queuedSettledPartial(kind: 'webhook-event' | 'webhook-replay' | 'history' = 'webhook-event', idless = false) {
    const fixture = await setupPartialRefundReceipt('evt_contended');
    const { env, queue, advance, event } = fixture;
    if (kind !== 'history') await env.deliver([event]);
    if (kind === 'webhook-replay') {
      // The earlier delivery ended before applying the event. Replay its receipt once the claim expires.
      await acknowledgeNextDelivery(queue, queueName, jobLease);
      advance(jobLease);
      const target = { provider: 'dodo' as const, providerEventId: event.providerEventId };
      if (idless) {
        await queue.enqueue(queueName, { type: kind, ...target });
      } else {
        await env.billfn.enqueueReconciliationJob({ kind, ...target });
      }
    }
    /** Every read of the charge's ledger is followed by another writer's revision. */
    const contend = () => {
      env.hooks.afterFindOne = async (args, found) => {
        if (args.model === 'refundLedgers' && found) {
          const ledger = found as { id: string; revision: number };
          await env.db.updateMany({
            model: 'refundLedgers',
            where: [{ field: 'id', operator: 'eq', value: ledger.id }],
            data: { revision: ledger.revision + 1 },
            namespace: 'billfn'
          });
        }
      };
    };
    return { ...fixture, contend };
  }

  it.each([
    ['webhook-event', 'refund_ledger_contended'],
    ['webhook-event', 'refund_row_contended'],
    ['webhook-replay', 'refund_ledger_contended'],
    ['webhook-replay without a job ID', 'refund_ledger_contended']
  ] as const)('retries a %s run that meets %s on the settlement schedule', async (delivery, reason) => {
    const idless = delivery === 'webhook-replay without a job ID';
    const kind = idless ? 'webhook-replay' : delivery;
    const fixture = await queuedSettledPartial(kind, idless);
    const { env, queue, worker, contend, advance } = fixture;
    if (reason === 'refund_ledger_contended') {
      contend();
    } else {
      env.hooks.beforeUpdateMany = (args) => {
        if (args.model === 'refunds') {
          args.where = args.where?.map((clause) => (clause.field === 'id' ? { ...clause, value: 'no-such-refund' } : clause));
        }
      };
    }
    await expect(worker.runNext()).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', retryable: true, details: { reason } });
    env.hooks.afterFindOne = undefined;
    env.hooks.beforeUpdateMany = undefined;
    if (idless) {
      const jobs = (await env.rows<BillFnReconciliationJob>('reconciliationJobs')).filter((job) => job.kind === kind);
      expect(jobs).toMatchObject([{ status: 'failed', attempts: 1 }]);
      expect(await queue.peek(queueName, 2)).toMatchObject([
        { state: 'pending', attempt: 0, payload: { jobId: jobs[0]!.id } }
      ]);
    } else {
      expect(await queue.peek(queueName, 1)).toMatchObject([{ state: 'pending', attempt: 1 }]);
      expect(await deferredRetries(env)).toMatchObject([{ kind, deferredHistoryRetry: 'queued' }]);
    }
    advance(settlementDelay - 1);
    expect(await worker.runNext()).toBeNull();
    advance(1);
    await expect(worker.runNext()).resolves.toMatchObject({ kind, status: 'succeeded', attempts: 2 });
    await expectRefundReceiptSettled(fixture);
  });

  it('releases a receipt claim whose write landed before the store failed to answer', async () => {
    const fixture = await queuedSettledPartial();
    const { env, worker } = fixture;
    const [job] = await env.rows<BillFnReconciliationJob>('reconciliationJobs');
    const lostAnswer = new Error('test store answer lost');
    let armed = true;
    env.hooks.afterUpdateMany = (args) => {
      const claimId = args.data?.processingJobId;
      if (armed && args.model === 'webhookReceipts' && typeof claimId === 'string' && claimId !== job!.id) {
        armed = false;
        throw lostAnswer;
      }
    };
    await expect(worker.runNext()).rejects.toBe(lostAnswer);
    env.hooks.afterUpdateMany = undefined;
    expect(armed).toBe(false);
    expect((await env.rows<BillFnWebhookReceipt>('webhookReceipts'))[0]).toMatchObject({ processedAt: null, processingJobId: null });
    expect((await env.rows<BillFnReconciliationJob>('reconciliationJobs'))[0]).toMatchObject({ status: 'failed', deferredHistoryRetry: 'stopped' });
    await expect(env.billfn.runReconciliationJob({ jobId: job!.id })).resolves.toMatchObject({
      ok: true, data: { job: { id: job!.id, status: 'succeeded' } }
    });
    await expectRefundReceiptSettled(fixture);
  });

  it('stops the job a legacy replay without a job ID created when its run is dead-lettered', async () => {
    const fixture = await queuedSettledPartial('webhook-replay', true);
    const { env, queue, worker, advance } = fixture;
    const runError = createBillFnError({ code: 'BILLFN_CONFLICT', message: 'test domain conflict' });
    env.hooks.beforeUpdateMany = (args) => {
      if (args.model === 'refunds') throw runError;
    };
    await expect(worker.runNext()).rejects.toBe(runError);
    const [job] = (await env.rows<BillFnReconciliationJob>('reconciliationJobs')).filter(({ kind }) => kind === 'webhook-replay');
    expect(job).toMatchObject({ status: 'failed', attempts: 1, deferredHistoryRetry: 'stopped' });
    expect(await queue.peek(queueName, 2)).toMatchObject([{ state: 'pending', attempt: 0, payload: { jobId: job!.id } }]);

    // The follow-up the replay queued for its job does not run it again; run-by-ID still does.
    env.hooks.beforeUpdateMany = undefined;
    advance(settlementDelay);
    await expect(worker.runNext()).rejects.toMatchObject({ message: 'Webhook event retry is stopped' });
    expect(await queue.peek(queueName, 2)).toEqual([]);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
    await expect(env.billfn.runReconciliationJob({ jobId: job!.id })).resolves.toMatchObject({
      ok: true, data: { job: { id: job!.id, status: 'succeeded' } }
    });
    await expectRefundReceiptSettled(fixture);
  });

  it.each([false, true])('exhausts a contended webhook delivery only if it recorded its own failure (write lost: %s)', async (loseFailure) => {
    const fixture = await queuedSettledPartial();
    const { env, queue, worker, contend } = fixture;
    await spendDeliveriesBeforeCap(queue);
    contend();
    if (loseFailure) {
      rejectJobWrite(env, failsRunRecord);
    }

    await expectLedgerContended(worker.runNext());
    const [job] = await deferredRetries(env);
    expect(job).toMatchObject(loseFailure
      ? { status: 'running', deferredHistoryRetry: 'unqueued' }
      : { status: 'failed', deferredHistoryRetry: 'exhausted' });
    expect(await queue.claim(queueName, { leaseMs: 1_000 })).toBeNull();
    if (loseFailure) {
      await settleRefundReceiptAfterLease(fixture, { backfill: true, jobId: job!.id });
    } else {
      expect(env.refundCharge).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    { scenario: 'concurrent run', activeRun: true },
    { scenario: 'lost failed-run write' },
    { scenario: 'concurrent run after a lost retain write', activeRun: true, loseRetain: true },
    { scenario: 'direct run with a lost failed-run write', directRun: true },
    { scenario: 'concurrent run with a lost handback write', activeRun: true, loseHandback: true }
  ])(
    'keeps a contended event recoverable at the cap ($scenario)',
    async ({ activeRun, directRun, loseRetain, loseHandback }) => {
      const fixture = await queuedSettledPartial();
      const { env, queue, worker, contend, advance, event, track } = fixture;
      const [retry] = await env.rows<BillFnReconciliationJob>('reconciliationJobs');
      const payload = { type: 'webhook-event' as const, jobId: retry!.id, provider: 'dodo' as const, providerEventId: event.providerEventId };
      if (!activeRun) {
        rejectJobWrite(env, failsRunRecord);
      }
      if (loseRetain) {
        rejectJobWrite(env, rejectsMarkerWrite('queued'));
      }
      await spendDeliveriesBeforeCap(queue, directRun ? 39 : 38);
      contend();
      const firstRun = directRun ? worker.run(payload) : worker.runNext();
      await expectLedgerContended(firstRun);
      if (loseRetain) expectRetryCleanupFailure(track, retry!.id);
      if (loseRetain || directRun) expect(await deferredRetries(env)).toEqual([]);
      if (!directRun) advance(settlementDelay);

      const checkCap = async () => {
        if (loseHandback) {
          rejectJobWrite(env, rejectsMarkerWrite('unqueued'));
        }
        const [running] = await env.rows<BillFnReconciliationJob>('reconciliationJobs');
        expect(running).toMatchObject({ status: 'running' });
        await expect(worker.runNext()).rejects.toMatchObject({ message: 'Reconciliation job is already running' });
        expect((await env.rows<BillFnReconciliationJob>('reconciliationJobs'))[0]).toEqual(
          loseHandback ? running : { ...running, deferredHistoryRetry: 'unqueued' }
        );
        if (loseHandback) {
          await expectCappedRetryPending(queue, track, retry!.id);
        } else {
          expect(await queue.peek(queueName, 1)).toEqual([]);
        }
      };
      if (activeRun) {
        const interrupted = new Error('test concurrent run interrupted');
        const isReceiptRead = ({ model }: DbArgs) => model === 'webhookReceipts';
        const receiptRead = pauseStoreCall(isReceiptRead, (args) => {
          if (isReceiptRead(args)) throw interrupted;
        });
        env.hooks.afterFindOne = receiptRead.hook;
        const other = createBillFnReconciliationWorker(env.billfnConfig);
        await expect(receiptRead.around(() => other.run(payload), checkCap)).rejects.toBe(interrupted);
      } else {
        await checkCap();
      }
      await settleRefundReceiptAfterLease(fixture, { backfill: !loseHandback, jobId: retry!.id });
    }
  );

  it('keeps a retry visible to backfill after an expired delivery resumes', async () => {
    const fixture = await queuedSettledPartial();
    const { env, queue, worker, contend, advance } = fixture;
    await spendDeliveriesBeforeCap(queue, 38);
    contend();
    const [retry] = await env.rows<BillFnReconciliationJob>('reconciliationJobs');
    const jobId = retry!.id;
    const failureWrite = pauseStoreCall(failsRunRecord);
    env.hooks.beforeUpdateMany = failureWrite.hook;

    const staleRun = failureWrite.around(() => worker.runNext(), async () => {
      expect(await queue.peek(queueName, 1)).toMatchObject([{ state: 'leased', attempt: 39 }]);
      advance(jobLease);
      rejectJobWrite(env, failsRunRecord);
      await expectLedgerContended(worker.runNext());
      const [job] = await deferredRetries(env);
      expect(job).toMatchObject({ id: jobId, status: 'running', attempts: 2, deferredHistoryRetry: 'unqueued' });
      expect(await queue.peek(queueName, 1)).toEqual([]);
    });
    await expectLedgerContended(staleRun);

    expect((await deferredRetries(env))[0]).toMatchObject({ id: jobId, deferredHistoryRetry: 'unqueued' });
    await settleRefundReceiptAfterLease(fixture, { backfill: true, jobId });
  });

  type QueuedRefundFixture = Awaited<ReturnType<typeof queuedSettledPartial>>;

  function enqueueBackfill({ env }: QueuedRefundFixture, cursor?: string) {
    return env.billfn.enqueueReconciliationJob({
      kind: 'notification-history-backfill', provider: 'dodo', cursor
    });
  }

  async function startContendedHistory(trailingEventId?: string) {
    const fixture = await queuedSettledPartial('history');
    const { env, event } = fixture;
    env.history.push(event);
    if (trailingEventId) env.history.push({ ...event, providerEventId: trailingEventId, refund: undefined });
    fixture.contend();
    await enqueueBackfill(fixture);
    return fixture;
  }

  async function runBackfillById(fixture: QueuedRefundFixture) {
    const enqueued = await enqueueBackfill(fixture, HISTORY_END);
    if (!enqueued.ok) throw new Error('test backfill not enqueued');
    return fixture.worker.run({ type: 'notification-history-backfill', provider: 'dodo', jobId: enqueued.data.job.id });
  }

  async function loseInitialHistoryMessage({ queue, worker, advance }: QueuedRefundFixture) {
    await expect(worker.runNext()).resolves.toMatchObject({ status: 'succeeded' });
    advance(settlementDelay);
    const message = await acknowledgeNextDelivery(queue, queueName, jobLease);
    return message.payload;
  }

  async function queuedHistoryRetryIds(queue: MemoryQueueAdapter<BillFnQueuedJob>) {
    return (await queue.peek(queueName, 40))
      .filter(({ payload }) => payload.type === 'webhook-event').map(({ payload }) => payload.jobId);
  }

  async function expectBackfillQueues(fixture: QueuedRefundFixture, ids: Array<string | undefined>) {
    await expect(runBackfillById(fixture)).resolves.toMatchObject({ status: 'succeeded' });
    expect(await queuedHistoryRetryIds(fixture.queue)).toEqual(ids);
  }

  async function leaveHistoryRetryUnqueued({ queue, worker }: QueuedRefundFixture) {
    const enqueue = vi.spyOn(queue, 'enqueue').mockRejectedValueOnce(new Error('test queue unavailable'));
    try {
      await expect(worker.runNext()).rejects.toThrow('test queue unavailable');
    } finally {
      enqueue.mockRestore();
    }
  }

  async function duringBackfillQueueMark({ env, worker }: QueuedRefundFixture, check: () => Promise<void>) {
    const mark = pauseStoreCall(({ model, data }) =>
      model === 'reconciliationJobs' && data?.deferredHistoryRetry === 'queued'
    );
    env.hooks.beforeUpdateMany = mark.hook;
    const backfillRun = mark.around(() => worker.runNext(), async () => {
      env.hooks.beforeUpdateMany = undefined;
      await check();
    });
    await expect(backfillRun).resolves.toMatchObject({ kind: 'notification-history-backfill', status: 'succeeded' });
  }

  it.each(['new', 'redispatched'] as const)('keeps a %s history retry visible after a delayed queue mark', async (source) => {
    const fixture = await startContendedHistory();
    const { env, worker, queue, advance } = fixture;
    if (source === 'redispatched') {
      await leaveHistoryRetryUnqueued(fixture);
      await enqueueBackfill(fixture, HISTORY_END);
    }
    await duringBackfillQueueMark(fixture, async () => {
      const [retry] = await deferredRetries(env);
      expect(retry).toMatchObject({ deferredHistoryRetry: 'unqueued', attempts: 0 });
      advance(settlementDelay);
      if (source === 'redispatched') {
        await expectLedgerContended(worker.runNext());
        expect((await deferredRetries(env))[0]).toMatchObject({ deferredHistoryRetry: 'unqueued', attempts: 1 });
        advance(settlementDelay);
      }
      await spendDeliveriesBeforeCap(queue);
      rejectJobWrite(env, failsRunRecord);
      await expectLedgerContended(worker.runNext());
      expect(await queue.peek(queueName, 2)).toMatchObject([
        { state: 'leased', payload: { type: 'notification-history-backfill' } }
      ]);
    });
    const [job] = await deferredRetries(env);
    expect(job).toMatchObject({ status: 'running', deferredHistoryRetry: 'unqueued' });
    await settleRefundReceiptAfterLease(fixture, { backfill: true, jobId: job!.id });
  });

  it('redispatches an inactive queued retry after its only message hit the cap under another run', async () => {
    const fixture = await startContendedHistory();
    const { env, event, worker, queue, advance } = fixture;
    await leaveHistoryRetryUnqueued(fixture);
    const [retry] = await deferredRetries(env);
    const jobId = retry!.id;

    const ledgerRead = pauseStoreCall(({ model }) => model === 'refundLedgers', env.hooks.afterFindOne);
    env.hooks.afterFindOne = ledgerRead.hook;
    const runRetry = () => worker.run({ type: 'webhook-event', jobId, provider: 'dodo', providerEventId: event.providerEventId });
    const directRun = ledgerRead.around(runRetry, async () => {
      await enqueueBackfill(fixture, HISTORY_END);
      await duringBackfillQueueMark(fixture, async () => {
        await spendDeliveriesBeforeCap(queue);
        await expect(worker.runNext()).rejects.toMatchObject({ message: 'Reconciliation job is already running' });
      });
      expect((await deferredRetries(env))[0]).toMatchObject({ status: 'running', attempts: 1, deferredHistoryRetry: 'queued' });
      rejectJobWrite(env, failsRunRecord);
    });
    await expectLedgerContended(directRun);

    // The cap discarded the only message. A backfill just inside the inactivity bound still leaves the job alone.
    advance(2 * jobLease - 1);
    await enqueueBackfill(fixture, HISTORY_END);
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'notification-history-backfill', status: 'succeeded' });
    expect(await queue.peek(queueName, 1)).toEqual([]);

    await settleRefundReceiptAfterLease(fixture, { backfill: true, jobId, waitMs: 1 });
  });

  it('redispatches a stale retry once per window and gives the next batch a turn', async () => {
    const fixture = await startContendedHistory();
    const { env, queue, advance } = fixture;
    const original = await loseInitialHistoryMessage(fixture);
    const [retry] = await deferredRetries(env);

    // These older-format records have no redispatch time and no remaining queue message.
    const jobIds = [retry!.id];
    for (let index = 1; index <= 10; index++) {
      const id = `stale-retry-${index}`;
      await env.db.create({
        model: 'reconciliationJobs',
        namespace: 'billfn',
        data: {
          ...retry,
          id,
          providerEventId: `evt_stale_retry_${index}`,
          historyRetryDispatchAt: null,
          updatedAt: new Date(Date.parse(retry!.updatedAt) + index).toISOString()
        }
      });
      jobIds.push(id);
    }
    advance(2 * jobLease);
    const staleScan = pauseStoreCall(({ model, where }) => model === 'reconciliationJobs' &&
      Boolean(where?.some(({ field, value }) => field === 'deferredHistoryRetry' && value === 'queued')));
    env.hooks.afterFindMany = staleScan.hook;
    const first = staleScan.around(() => runBackfillById(fixture), async () => {
      await expect(runBackfillById(fixture)).resolves.toMatchObject({ status: 'succeeded' });
    });
    await expect(first).resolves.toMatchObject({ status: 'succeeded' });
    expect(await queuedHistoryRetryIds(queue)).toEqual(jobIds.slice(0, 10));

    await expectBackfillQueues(fixture, jobIds);

    await settleRefundReceiptAfterLease(fixture, { queuedJob: original, waitMs: 0 });
  });

  it('can redispatch again after an interrupted redispatch reservation expires', async () => {
    const fixture = await startContendedHistory();
    const { queue, advance } = fixture;
    const original = await loseInitialHistoryMessage(fixture);
    advance(2 * jobLease);

    const enqueue = queue.enqueue.bind(queue);
    const unavailable = vi.spyOn(queue, 'enqueue').mockImplementation(async (name, payload, options) => {
      if (payload.type === 'webhook-event') throw new Error('test queue unavailable');
      return enqueue(name, payload, options);
    });
    try {
      await expect(runBackfillById(fixture)).rejects.toThrow('test queue unavailable');
    } finally {
      unavailable.mockRestore();
    }
    advance(2 * jobLease - 1);
    await expectBackfillQueues(fixture, []);

    advance(1);
    await expectBackfillQueues(fixture, [original.jobId]);
    await settleRefundReceiptAfterLease(fixture, { queuedJob: original, waitMs: 0 });
  });

  it('keeps a contended history event in its own retry and advances the page', async () => {
    const { env, worker, event, advance } = await startContendedHistory('evt_next_on_page');
    await expect(worker.runNext()).resolves.toMatchObject({ status: 'succeeded' });
    const [retry] = await deferredRetries(env);
    expect(retry).toMatchObject({ providerEventId: event.providerEventId, deferredHistoryRetry: 'queued' });
    expect(await env.rows('webhookReceipts')).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerEventId: event.providerEventId, processedAt: null, processingJobId: null }),
      expect.objectContaining({ providerEventId: 'evt_next_on_page', processedAt: expect.any(String) })
    ]));
    expect(await env.rows('reconciliationCursors')).toEqual([expect.objectContaining({ cursor: HISTORY_END })]);

    env.hooks.afterFindOne = undefined;
    advance(15_000);
    await expect(worker.runNext()).resolves.toMatchObject({ id: retry!.id, status: 'succeeded' });
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed history retry on its message until its dead-letter stop lands', async () => {
    const fixture = await startContendedHistory();
    const { env, queue, worker, advance, track } = fixture;
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'notification-history-backfill', status: 'succeeded' });
    env.hooks.afterFindOne = undefined;
    advance(settlementDelay);
    const [job] = await deferredRetries(env);
    const jobId = job!.id;
    const runError = createBillFnError({ code: 'BILLFN_CONFLICT', message: 'test domain conflict' });
    const failRefundWrite = (args: Parameters<NonNullable<typeof env.hooks.beforeUpdateMany>>[0]) => {
      if (args.model === 'refunds') throw runError;
    };
    rejectJobWrite(env, rejectsMarkerWrite('stopped'));
    const rejectClear = env.hooks.beforeUpdateMany;
    env.hooks.beforeUpdateMany = (args) => {
      failRefundWrite(args);
      return rejectClear?.(args);
    };
    const fail = vi.spyOn(queue, 'fail');
    const deadLettered = () => fail.mock.calls.filter(([, options]) => 'deadLetter' in options);

    await expect(worker.runNext()).rejects.toBe(runError);
    expectRetryCleanupFailure(track, jobId);
    expect(deadLettered()).toEqual([]);
    const [held] = await queue.peek(queueName, 40);
    expect(held).toMatchObject({ state: 'pending', payload: { jobId } });

    // The store recovers before the held message comes back. The rerun fails the same way and its stop lands.
    env.hooks.beforeUpdateMany = failRefundWrite;
    advance(jobLease);
    await expect(worker.runNext()).rejects.toBe(runError);
    expect(deadLettered()).toEqual([[held!.id, expect.objectContaining({ deadLetter: true })]]);
    const failed = (await env.rows<BillFnReconciliationJob>('reconciliationJobs')).find(({ id }) => id === jobId);
    expect(failed).toMatchObject({ status: 'failed', deferredHistoryRetry: 'stopped' });

    env.hooks.beforeUpdateMany = undefined;
    advance(2 * jobLease + 1);
    await expectBackfillQueues(fixture, []);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it.each([
    { scenario: 'another message for it dead-lettered', manual: false },
    { scenario: 'a manual run left failed', manual: true }
  ])('settles a capped delivery after $scenario', async ({ manual }) => {
    const fixture = await queuedSettledPartial();
    const { env, queue, worker, contend, event, advance } = fixture;
    const [retry] = await env.rows<BillFnReconciliationJob>('reconciliationJobs');
    const jobId = retry!.id;
    await spendDeliveriesBeforeCap(queue);
    contend();
    const contendLedger = env.hooks.afterFindOne;
    let contending = true;
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let paused = false;
    env.hooks.afterFindOne = async (args, found) => {
      // Pause the capped delivery at its first read of its failed job. It resumes reading the job as it stands then.
      const job = found as BillFnReconciliationJob | null;
      if (!paused && args.model === 'reconciliationJobs' && job?.status === 'failed') {
        paused = true;
        reached.resolve();
        await released.promise;
        Object.assign(job, (await env.rows<BillFnReconciliationJob>('reconciliationJobs'))[0]);
      }
      if (contending) await contendLedger?.(args, found);
    };
    const capped = worker.runNext();
    const cappedSettled = capped.catch(() => undefined);
    await Promise.race([reached.promise, cappedSettled]);
    expect(paused).toBe(true);

    if (manual) {
      // An operator runs the job by ID meanwhile, and it meets contention again: nothing else carries the job.
      await expectLedgerContended(env.billfn.runReconciliationJob({ jobId }));
      contending = false;
    } else {
      // A second message for the job, such as a replay continuation, meets a domain conflict and dead-letters it.
      contending = false;
      await queue.enqueue(queueName, { type: 'webhook-event', jobId, provider: 'dodo', providerEventId: event.providerEventId });
      const runError = createBillFnError({ code: 'BILLFN_CONFLICT', message: 'test domain conflict' });
      env.hooks.beforeUpdateMany = (args) => {
        if (args.model === 'refunds') throw runError;
      };
      await expect(worker.runNext()).rejects.toBe(runError);
      env.hooks.beforeUpdateMany = undefined;
    }
    released.resolve();
    await expectLedgerContended(capped);

    // A dead-lettered job is stopped and the capped message leaves without running it again. A job the manual run
    // left failed goes back to backfills.
    expect((await env.rows<BillFnReconciliationJob>('reconciliationJobs'))[0]).toMatchObject({
      id: jobId, status: 'failed', deferredHistoryRetry: manual ? 'unqueued' : 'stopped'
    });
    expect(await queue.peek(queueName, 40)).toEqual([]);
    advance(2 * jobLease + 1);
    await expectBackfillQueues(fixture, manual ? [jobId] : []);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  async function failHistoryRetryWithConflict(fixture: QueuedRefundFixture) {
    const { env, worker, advance } = fixture;
    await expect(worker.runNext()).resolves.toMatchObject({ kind: 'notification-history-backfill', status: 'succeeded' });
    env.hooks.afterFindOne = undefined;
    advance(settlementDelay);
    const [job] = await deferredRetries(env);
    const runError = createBillFnError({ code: 'BILLFN_CONFLICT', message: 'test domain conflict' });
    env.hooks.beforeUpdateMany = (args) => {
      if (args.model === 'refunds') throw runError;
    };
    return { jobId: job!.id, runError };
  }

  it('stops an unqueued history retry that a delivery dead-letters', async () => {
    const fixture = await startContendedHistory();
    const { env, worker, advance } = fixture;
    const { jobId, runError } = await failHistoryRetryWithConflict(fixture);
    // The worker claimed the job before the backfill's queued mark landed.
    await env.db.updateMany({
      model: 'reconciliationJobs',
      where: [{ field: 'id', operator: 'eq', value: jobId }],
      data: { deferredHistoryRetry: 'unqueued' },
      namespace: 'billfn'
    });
    await expect(worker.runNext()).rejects.toBe(runError);
    expect((await deferredRetries(env)).find(({ id }) => id === jobId)).toMatchObject({ status: 'failed', deferredHistoryRetry: 'stopped' });
    env.hooks.beforeUpdateMany = undefined;
    advance(2 * jobLease + 1);
    await expectBackfillQueues(fixture, []);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);
  });

  it('does not run a stopped history retry from a message dispatched before it stopped', async () => {
    const fixture = await startContendedHistory();
    const { env, queue, worker } = fixture;
    const { jobId, runError } = await failHistoryRetryWithConflict(fixture);
    const [original] = await queue.peek(queueName, 40);
    // A stale redispatch put a second message for the job on the queue.
    await queue.enqueue(queueName, original!.payload);
    await expect(worker.runNext()).rejects.toBe(runError);
    const stopped = (await deferredRetries(env)).find(({ id }) => id === jobId);
    expect(stopped).toMatchObject({ status: 'failed', deferredHistoryRetry: 'stopped' });
    await expect(worker.runNext()).rejects.toMatchObject({ code: 'BILLFN_CONFLICT', message: 'Webhook event retry is stopped' });
    expect((await deferredRetries(env)).find(({ id }) => id === jobId)).toEqual(stopped);
    expect(await queue.peek(queueName, 40)).toEqual([]);
    expect(env.refundCharge).toHaveBeenCalledTimes(1);

    env.hooks.beforeUpdateMany = undefined;
    await expect(env.billfn.runReconciliationJob({ jobId })).resolves.toMatchObject({
      ok: true, data: { job: { id: jobId, status: 'succeeded' } }
    });
    await expectRefundReceiptSettled(fixture);
  });

  it.each([
    { scenario: 'contended delivery keeping its retry visible', atCap: false },
    { scenario: 'capped delivery handing back a run it left unrecorded', atCap: true }
  ])('does not let an expired $scenario requeue a job a later delivery dead-lettered', async ({ atCap }) => {
    const fixture = await queuedSettledPartial();
    const { env, queue, worker, contend, advance } = fixture;
    const [retry] = await env.rows<BillFnReconciliationJob>('reconciliationJobs');
    const jobId = retry!.id;
    if (atCap) await spendDeliveriesBeforeCap(queue);
    contend();
    const contendLedger = env.hooks.afterFindOne;
    let contending = true;
    // The capped delivery's failed-run write is rejected, so it reads a job it left running.
    let failureDone = !atCap;
    if (atCap) {
      env.hooks.beforeUpdateMany = (args) => {
        if (args.model === 'reconciliationJobs' && failsRunRecord(args)) {
          failureDone = true;
          throw new Error('test job write unavailable');
        }
      };
    }
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let paused = false;
    env.hooks.afterFindOne = async (args, found) => {
      // Pause the stale delivery at its read of the job after its run ended. The paused read returns the job as it
      // stands when the delivery resumes.
      const job = found as BillFnReconciliationJob | null;
      const ended = atCap ? failureDone : job?.status === 'failed';
      if (!paused && ended && args.model === 'reconciliationJobs') {
        paused = true;
        reached.resolve();
        await released.promise;
        Object.assign(job!, (await env.rows<BillFnReconciliationJob>('reconciliationJobs'))[0]);
      }
      if (contending) await contendLedger?.(args, found);
    };
    const staleRun = worker.runNext();
    const staleSettled = staleRun.catch(() => undefined);
    await Promise.race([reached.promise, staleSettled]);
    expect(paused).toBe(true);

    // Its message lease expires. The next delivery meets a domain conflict and dead-letters the job.
    contending = false;
    advance(jobLease + 1);
    const runError = createBillFnError({ code: 'BILLFN_CONFLICT', message: 'test domain conflict' });
    env.hooks.beforeUpdateMany = (args) => {
      if (args.model === 'refunds') throw runError;
    };
    await expect(worker.runNext()).rejects.toBe(runError);
    env.hooks.beforeUpdateMany = undefined;
    released.resolve();
    await expectLedgerContended(staleRun);

    expect((await env.rows<BillFnReconciliationJob>('reconciliationJobs'))[0]).toMatchObject({
      id: jobId, status: 'failed', deferredHistoryRetry: 'stopped'
    });
    advance(2 * jobLease + 1);
    await expectBackfillQueues(fixture, []);
  });

  it.each([
    { source: 'history', failure: 'domain conflict', atCap: false },
    { source: 'contended delivery', failure: 'domain conflict', atCap: false },
    { source: 'ordinary delivery', failure: 'lease extension rejected', atCap: false },
    { source: 'history', failure: 'missing receipt', atCap: false },
    { source: 'ordinary delivery', failure: 'lease extension rejected', atCap: true },
    { source: 'history', failure: 'domain conflict', atCap: true },
    { source: 'history', failure: 'missing receipt', atCap: true }
  ] as const)('dead-letters a webhook job from $source after $failure (at cap: $atCap)', async ({ source, failure, atCap }) => {
    const fixture = await (source === 'history' ? startContendedHistory() : queuedSettledPartial());
    const { env, event, queue, worker, advance } = fixture;
    if (source === 'history') {
      await expect(worker.runNext()).resolves.toMatchObject({ kind: 'notification-history-backfill', status: 'succeeded' });
    } else if (source === 'contended delivery') {
      fixture.contend();
      await expectLedgerContended(worker.runNext());
    }
    env.hooks.afterFindOne = undefined;
    advance(settlementDelay);
    if (atCap) await spendDeliveriesBeforeCap(queue);
    const [job] = (await env.rows<BillFnReconciliationJob>('reconciliationJobs')).filter(({ kind }) => kind === 'webhook-event');
    const jobId = job!.id;
    expect(job!.deferredHistoryRetry ?? null).toBe(source === 'ordinary delivery' ? null : 'queued');

    const missingReceipt = failure === 'missing receipt';
    if (missingReceipt) {
      await env.db.deleteMany({
        model: 'webhookReceipts',
        where: [{ field: 'providerEventId', operator: 'eq', value: event.providerEventId }],
        namespace: 'billfn'
      });
    }
    const leaseFailure = failure === 'lease extension rejected';
    const runError = leaseFailure
      ? new Error('test lease extension unavailable')
      : createBillFnError({ code: 'BILLFN_CONFLICT', message: 'test domain conflict' });
    if (leaseFailure) vi.spyOn(queue, 'extendLease').mockRejectedValueOnce(runError);
    const beforeUpdate = env.hooks.beforeUpdateMany;
    env.hooks.beforeUpdateMany = (args) => {
      if (args.model === 'refunds') throw runError;
      return beforeUpdate?.(args);
    };
    const fail = vi.spyOn(queue, 'fail');
    const run = worker.runNext();
    if (missingReceipt) {
      await expect(run).rejects.toMatchObject({ code: 'BILLFN_NOT_FOUND', message: 'Webhook receipt not found' });
    } else {
      await expect(run).rejects.toBe(runError);
    }
    const deadLetter = atCap ? { deadLetter: true, attempt: 40 } : { deadLetter: true };
    expect(fail).toHaveBeenCalledWith(expect.any(String), expect.objectContaining(deadLetter));
    const failed = (await env.rows<BillFnReconciliationJob>('reconciliationJobs')).find(({ id }) => id === jobId);
    expect(failed).toMatchObject({ status: 'failed' });
    expect(failed?.deferredHistoryRetry).toBe(missingReceipt ? 'exhausted' : 'stopped');
    advance(2 * jobLease + 1);
    await expectBackfillQueues(fixture, []);
    if (missingReceipt) {
      expect(env.refundCharge).toHaveBeenCalledTimes(1);
      return;
    }
    env.hooks.beforeUpdateMany = undefined;
    await expect(env.billfn.runReconciliationJob({ jobId })).resolves.toMatchObject({
      ok: true, data: { job: { id: jobId, status: 'succeeded' } }
    });
    await expectRefundReceiptSettled(fixture);
  });
});
