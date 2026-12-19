import assert from 'node:assert/strict';
import { test } from 'vitest';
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
