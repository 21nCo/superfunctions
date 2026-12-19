/** How far a provider's event clock may lag BillFn's refund admission clock. */
export const REFUND_EVENT_CLOCK_SKEW_MS = 60_000;

// The pre-ledger Dodo refund POST allowed up to 30 seconds for the response before BillFn wrote the refund row.
const LEGACY_REFUND_ANSWER_GRACE_MS = 30_000;

interface RefundTiming {
  sentAt: string;
  legacy?: boolean;
}

/** Legacy rows record when the answer was written, so their write time cannot bound dispatch. */
export function admittedByRefundEvent(entry: RefundTiming, bound: number): boolean {
  return entry.legacy === true || (Date.parse(entry.sentAt) || 0) - REFUND_EVENT_CLOCK_SKEW_MS <= bound;
}

/** Inferring an unnamed settlement always needs a usable provider event time. */
export function canSettleUnnamedRefundAt(entry: RefundTiming, eventTime: number | null): boolean {
  if (eventTime === null) return false;
  if (!entry.legacy) return admittedByRefundEvent(entry, eventTime);
  const writtenAt = Date.parse(entry.sentAt);
  return eventTime >= writtenAt - REFUND_EVENT_CLOCK_SKEW_MS - LEGACY_REFUND_ANSWER_GRACE_MS;
}
