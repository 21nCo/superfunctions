import { isIsoTime } from './api-key-rate-limits.js';

/** A usage limit as BillFn reads it. A reading, not a promise: others can use the room meanwhile. */
export interface ApiKeyQuota {
  billingAccountId: string;
  /** The meter. */
  resource: string;
  /** Below 0: unlimited. */
  limit: number;
  /** Used in the current period, or in total when the limit never refills. */
  used: number;
  /** Held by open reservations. */
  reserved: number;
  /** `never`, or BillFn's rule, such as `calendar_month`. */
  refill: string;
  /**
   * Null when the limit never refills. Otherwise the current period, up to but
   * not including `end`, when the limit refills; `end` is null when BillFn does
   * not know that moment.
   */
  period: { start: string; end: string | null } | null;
}

interface ApiKeyQuotaUse {
  /** Counted in the current period, or in total when the limit never refills. */
  used: number;
  /** Held by requests that are not settled yet. */
  reserved: number;
  /** When the limit refills, as BillFn says it. Left out when it never does, or BillFn does not know when. */
  refillsAt?: string;
}

/** Where a key stands with its quota. The numbers are those of who pays, over all keys that share the quota. */
export type ApiKeyQuotaStatus =
  | ApiKeyQuotaUse & {
      state: 'limited';
      limit: number;
      /** How many whole units BillFn would still grant: what is left of `limit`, or of its own ceiling, after both. Never below 0. */
      remaining: number;
    }
  | ApiKeyQuotaUse & { state: 'unlimited' }
  /** The key needs a quota and who pays has none to use, so its requests are refused. */
  | { state: 'not_entitled' }
  /** The key has no quota, so none of its requests is refused for one. */
  | { state: 'not_configured' };

/** What a caller may see of a checked quota; null when who pays has none to use. */
export function describeApiKeyQuota(quota: ApiKeyQuota | null): ApiKeyQuotaStatus {
  if (!quota) return { state: 'not_entitled' };
  const { limit, used, reserved, period } = quota;
  const use = { used, reserved, ...(period?.end ? { refillsAt: period.end } : {}) };
  return limit < 0
    ? { state: 'unlimited', ...use }
    : { state: 'limited', limit, remaining: remainingUnits(limit, used, reserved), ...use };
}

/**
 * The most units that BillFn takes at once. Whatever the limit, it also refuses a request that, when it is checked,
 * would take usage and holds together above this. BillFn sets it as `MAX_USAGE_UNITS` in `billfn/core/src/usage.ts`; a test on the real BillFn fails when it changes there.
 * @internal
 */
export const MAX_UNITS = 2 ** 31 - 1;

/**
 * The most whole units that fit, by the comparisons with which BillFn grants a reservation: its answer has no such field.
 * With fractions a subtraction alone can be one unit off, in both directions.
 */
function remainingUnits(limit: number, used: number, reserved: number): number {
  const most = Math.min(limit, MAX_UNITS);
  const fits = (units: number) => used + reserved + units <= most;
  const near = Math.max(0, Math.floor(most - (used + reserved)));
  if (fits(near + 1)) return near + 1;
  return near === 0 || fits(near) ? near : near - 1;
}

/**
 * The one check of BillFn's `getUsageQuota` answer: null, or the known fields, each read once and in its range.
 * An answer for another meter, or outside a range, decides nothing.
 * - `limit`: any finite number, as BillFn takes the one in the plan unchecked. Below 0 is unlimited.
 * - `used`: 0 to 2^53 - 1. Usage from BillFn's older calls can have a fraction. They can also take the total
 *   past this range, where a count is no longer exact, so such a total is refused: the check fails and never allows.
 * - `reserved`: whole units in the same range.
 * - `period`: exactly for a limit that refills, with times as `toISOString` writes them and an end after the start.
 */
export function readApiKeyQuota(value: unknown, asked: string): ApiKeyQuota | null {
  if (!isName(asked)) throw new TypeError('Unknown quota');
  if (value === null) return null;
  const { billingAccountId, resource, limit, used, reserved, refill, period } = (value ?? {}) as Record<keyof ApiKeyQuota, unknown>;
  if (
    !isName(billingAccountId) || resource !== asked || !isName(refill)
    || !Number.isFinite(limit) || !isUse(used) || !isUse(reserved) || !Number.isInteger(reserved)
    || (refill === 'never') !== (period === null)
  ) {
    throw new TypeError('Unknown quota');
  }
  return {
    billingAccountId,
    resource: asked,
    limit: limit as number,
    used,
    reserved,
    refill,
    period: period === null ? null : readPeriod(period)
  };
}

function isUse(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function readPeriod(value: unknown): NonNullable<ApiKeyQuota['period']> {
  const { start, end } = (value ?? {}) as Record<'start' | 'end', unknown>;
  if (!isIsoTime(start) || (end !== null && !(isIsoTime(end) && Date.parse(end) > Date.parse(start)))) {
    throw new TypeError('Unknown quota period');
  }
  return { start, end };
}

/** @internal */
export function isName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
