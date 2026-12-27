/**
 * Which StoreKit reads triggered by a signed revocation notice (a refund or revoke naming a charge) are older than the
 * state BillFn recorded.
 *
 * A signed refund takes access away; a read it triggers may at most confirm that. StoreKit can lag behind the notice and
 * still answer an earlier charge, or the refunded one, as active. A read that shows access is refused:
 * - `refunded-charge`: when it names the charge the notice revokes, whatever its period;
 * - otherwise, only when it does not show a later period start than the one recorded, and either
 *   - `no-access`: the row grants no access (it was refunded, canceled, expired or paused), so the read would restore it; or
 *   - `earlier-charge`: it names a charge the row replaced, the first charge (Apple's original transaction ID, which is
 *     also the subscription reference) while the row holds another, or another charge whose period starts strictly
 *     earlier than the row's.
 *
 * A read that takes access away is refused only as `earlier-charge`, on a row that grants access and without a later
 * period start: applying it would rebind the row to the older charge and take the newer charge's access away.
 *
 * A read that shows a later period start of another charge is a real renewal and is accepted, so the notice applies once
 * StoreKit catches up. A partial refund keeps the charge it names, so `refunded-charge` does not apply to it.
 */

import type { SubscriptionStatus } from '@billfn/core';

export type StaleReadReason = 'refunded-charge' | 'no-access' | 'earlier-charge';

/**
 * Whether each subscription status grants access, as BillFn core entitles it. The type requires every status core
 * defines, and `stale-read.test.ts` compares each one with the entitlements core computes.
 */
export const STATUS_GRANTS_ACCESS: Readonly<Record<SubscriptionStatus, boolean>> = {
  pending: false,
  trialing: true,
  active: true,
  grace: true,
  past_due: true,
  canceled: false,
  expired: false,
  paused: false,
  failed: false
};

export interface StaleReadRow {
  status: string;
  providerSubscriptionId?: string | null;
  providerChargeId?: string | null;
  currentPeriodStart?: string | null;
}

export interface StaleReadState {
  subscriptionStatus: string;
  providerChargeId?: string | null;
  currentPeriodStart?: string | null;
}

export interface StaleReadNotice {
  /** The charge the signed notice revokes. */
  chargeId: string;
  /** The charges the row replaced (recorded or pending). */
  replacedChargeIds?: readonly string[];
  /** A partial refund, which keeps the charge it names. */
  partial?: boolean;
}

export function grantsAccess(status: string): boolean {
  return STATUS_GRANTS_ACCESS[status as SubscriptionStatus] === true;
}

/** Why a read triggered by `notice` must be refused as older than the recorded `row`, or null when it may apply. */
export function staleRevocationReadReason(row: StaleReadRow, read: StaleReadState, notice: StaleReadNotice): StaleReadReason | null {
  const charge = read.providerChargeId;
  if (!grantsAccess(read.subscriptionStatus)) {
    // On a row with access, a read of a charge it replaced, even one showing that charge's refund, would rebind the row
    // to the older charge and take away the newer charge's access.
    return grantsAccess(row.status) && isEarlierCharge(row, read, notice) ? 'earlier-charge' : null;
  }
  if (charge && charge === notice.chargeId && !notice.partial) {
    return 'refunded-charge';
  }
  if (laterThan(read.currentPeriodStart, row.currentPeriodStart)) {
    return null;
  }
  if (!grantsAccess(row.status)) {
    return 'no-access';
  }
  return isEarlierCharge(row, read, notice) ? 'earlier-charge' : null;
}

/**
 * Whether the read names another charge that is older than the row's: one the row replaced, the first charge while the
 * row holds another, or any charge whose period starts strictly earlier than the row's current period (a renewal BillFn
 * never recorded, such as one before the row was first verified). A read with a later period start is never older.
 */
function isEarlierCharge(row: StaleReadRow, read: StaleReadState, notice: StaleReadNotice): boolean {
  const charge = read.providerChargeId;
  if (!charge || charge === row.providerChargeId || laterThan(read.currentPeriodStart, row.currentPeriodStart)) {
    return false;
  }
  return (notice.replacedChargeIds ?? []).includes(charge) ||
    (Boolean(row.providerChargeId) && charge === row.providerSubscriptionId) ||
    laterThan(row.currentPeriodStart, read.currentPeriodStart);
}

/** True when a read triggered by `notice` must be refused as older than the recorded `row`. */
export function isStaleRevocationRead(row: StaleReadRow, read: StaleReadState, notice: StaleReadNotice): boolean {
  return staleRevocationReadReason(row, read, notice) !== null;
}

/** Whether `value` is a later instant than `than`; an unreadable or missing time is never later. */
function laterThan(value: string | null | undefined, than: string | null | undefined): boolean {
  const time = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) {
    return false;
  }
  const reference = than ? Date.parse(than) : Number.NaN;
  return Number.isFinite(reference) && time > reference;
}
