import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canSettleUnnamedRefundAt, REFUND_EVENT_CLOCK_SKEW_MS } from '../src/refund-settlement-timestamps.ts';

const sentAt = '2026-11-30T08:00:00.000Z';
const earliest = Date.parse(sentAt) - REFUND_EVENT_CLOCK_SKEW_MS;

test('dated legacy settlement can precede the row write by more than the allowed skew', () => {
  assert.equal(canSettleUnnamedRefundAt({ sentAt, legacy: true }, earliest - 1), true);
  assert.equal(canSettleUnnamedRefundAt({ sentAt, legacy: true }, earliest - 30_000), true);
  assert.equal(canSettleUnnamedRefundAt({ sentAt, legacy: true }, earliest - 30_001), false);
});

test('dated current settlement must be within the admission skew', () => {
  assert.equal(canSettleUnnamedRefundAt({ sentAt }, earliest - 1), false);
  assert.equal(canSettleUnnamedRefundAt({ sentAt }, earliest), true);
});

test('unnamed settlements require a provider event date for current and legacy rows', () => {
  assert.equal(canSettleUnnamedRefundAt({ sentAt }, null), false);
  assert.equal(canSettleUnnamedRefundAt({ sentAt, legacy: true }, null), false);
});
