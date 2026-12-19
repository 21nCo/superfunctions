/** How far a provider's event clock may lag BillFn's refund admission clock. */
export const REFUND_EVENT_CLOCK_SKEW_MS = 60_000;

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
  return eventTime !== null && admittedByRefundEvent(entry, eventTime);
}
