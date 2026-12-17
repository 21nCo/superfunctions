/**
 * Which StoreKit reads triggered by a signed revocation notice (a refund or revoke naming a charge) are older than the
 * state BillFn recorded. Dependency-free, so its Node test runs against this module without a build or install.
 *
 * A signed refund takes access away; a read it triggers may at most confirm that. StoreKit can lag behind the notice and
 * still answer an earlier charge, or the refunded one, as active with its old period. Such a read is refused when it shows
 * access and does not show a later period start than the one recorded, and either:
 * - the row grants no access (it was refunded, canceled, expired or paused), so the read would restore it; or
 * - it names an earlier charge: one the row replaced, the first charge (Apple's original transaction ID, which is also the
 *   subscription reference) while the row holds another, or the charge the notice refunds while the row holds another.
 *
 * A read that shows a later period start is a real renewal and is accepted, so the notice applies once StoreKit catches up.
 */

/** The subscription statuses that grant access; every other status grants none. */
const ACCESS_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing', 'grace', 'past_due']);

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
  /** The charge the signed notice names. */
  chargeId: string;
  /** The charges the row replaced (recorded or pending). */
  replacedChargeIds?: readonly string[];
}

export function grantsAccess(status: string): boolean {
  return ACCESS_STATUSES.has(status);
}

/** True when a read triggered by `notice` must be refused as older than the recorded `row`. */
export function isStaleRevocationRead(row: StaleReadRow, read: StaleReadState, notice: StaleReadNotice): boolean {
  if (!grantsAccess(read.subscriptionStatus)) {
    return false;
  }
  if (laterThan(read.currentPeriodStart, row.currentPeriodStart)) {
    return false;
  }
  if (!grantsAccess(row.status)) {
    return true;
  }
  const charge = read.providerChargeId;
  if (!charge || charge === row.providerChargeId) {
    return false;
  }
  return (
    (notice.replacedChargeIds ?? []).includes(charge) ||
    charge === notice.chargeId ||
    (Boolean(row.providerChargeId) && charge === row.providerSubscriptionId)
  );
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
