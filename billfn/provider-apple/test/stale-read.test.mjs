import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grantsAccess, isStaleRevocationRead, staleRevocationReadReason } from '../src/stale-read.ts';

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

const read = (providerChargeId, currentPeriodStart, subscriptionStatus = 'active') => ({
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
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_a', PERIOD_A, 'canceled'), notice), false);
  assert.equal(isStaleRevocationRead(refundedRow, read('txn_b', PERIOD_B, 'expired'), notice), false);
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
