import type { ApiKeyAdmission, VerifiedApiKey } from './api-keys.js';
import { isIsoTime } from './api-key-rate-limits.js';
import { AuthFnConfigError } from './errors.js';

/**
 * Whose BillFn account a quota is read from: at least one field, and none blank.
 * A tenant or organization comes before a user in BillFn's own mapping.
 */
export interface ApiKeyQuotaSubject {
  actorId?: string;
  principalId?: string;
  tenantId?: string;
  organizationId?: string;
}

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

/** The part of BillFn that a quota needs: what `createBillFn` of `@billfn/core` returns has it. */
export interface ApiKeyQuotaSource {
  /** Null when the subject has no quota to use: no account, no active entitlement, or a plan without the limit. */
  getUsageQuota(input: { subject: ApiKeyQuotaSubject; resource: string }): Promise<ApiKeyQuota | null>;
}

export interface ApiKeyQuotaOptions {
  billing: ApiKeyQuotaSource;
  /**
   * The BillFn resource that requests with an API key use, or a function that
   * chooses it for a key. Null from the function means that this key has no quota.
   */
  resource: string | ((key: VerifiedApiKey) => string | null | Promise<string | null>);
  /**
   * Who pays for a key. By default its owner, as `{ principalId: key.userId }`.
   * Null, and by default a key without an owner, fail the check. An
   * `externalIdentity` is unique for its owner only, so it is no tenant ID by itself.
   */
  subject?: (key: VerifiedApiKey) => ApiKeyQuotaSubject | null | Promise<ApiKeyQuotaSubject | null>;
}

export type ApiKeyQuotaResolution =
  | { state: 'quota'; quota: ApiKeyQuota }
  /** The key needs a quota and its subject has none to use, so it must be refused. */
  | { state: 'not_entitled'; subject: ApiKeyQuotaSubject; resource: string }
  /** `resource` returned null: the key has no quota, and BillFn was not asked. */
  | { state: 'not_configured' };

/**
 * Reads the quota that applies to a key, with one call to BillFn. Throws when it
 * cannot be read or is malformed: that is never the same as having no quota.
 * It counts and reserves nothing for the key. BillFn can finish earlier writes
 * and release expired holds while it reads.
 */
export async function resolveApiKeyQuota(options: ApiKeyQuotaOptions, key: VerifiedApiKey): Promise<ApiKeyQuotaResolution> {
  assertValidQuotaOptions(options);
  const resource = typeof options.resource === 'string' ? options.resource : await options.resource(key);
  if (resource === null) return { state: 'not_configured' };
  if (!isName(resource)) throw new TypeError('The quota resource of an API key must be a name or null');
  const subject = options.subject
    ? await options.subject(key)
    : key.userId === null ? null : { principalId: key.userId };
  if (!isSubject(subject)) throw new TypeError('The API key has a quota but no subject to read it for');

  const quota: unknown = await options.billing.getUsageQuota({ subject, resource });
  if (quota === null) return { state: 'not_entitled', subject, resource };
  return { state: 'quota', quota: readQuota(quota, resource) };
}

/**
 * An `apiKeyAdmission` step that needs a BillFn quota for a key. It does not
 * enforce the quota yet: it reserves and counts no usage, and it admits a key
 * whose quota is used up. It refuses a key whose subject has no quota to use with
 * `usage_exceeded`. When the quota cannot be read it throws, so the check fails
 * and is never allowed.
 */
export function createApiKeyQuotaAdmission(options: ApiKeyQuotaOptions): ApiKeyAdmission {
  assertValidQuotaOptions(options);
  const fixed = { ...options };
  return async ({ key }) => {
    const { state } = await resolveApiKeyQuota(fixed, key);
    return { code: state === 'not_entitled' ? 'usage_exceeded' : 'admitted' };
  };
}

function assertValidQuotaOptions({ billing, resource, subject }: ApiKeyQuotaOptions): void {
  if (typeof billing?.getUsageQuota !== 'function') {
    throw new AuthFnConfigError('An API key quota needs BillFn with getUsageQuota', { option: 'billing' });
  }
  if (typeof resource !== 'function' && !isName(resource)) {
    throw new AuthFnConfigError('The quota resource must be a name or a function', { option: 'resource' });
  }
  if (subject !== undefined && typeof subject !== 'function') {
    throw new AuthFnConfigError('The quota subject must be a function', { option: 'subject' });
  }
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isSubject(value: ApiKeyQuotaSubject | null): value is ApiKeyQuotaSubject {
  const { actorId, principalId, tenantId, organizationId } = value ?? {};
  // A blank tenant next to a user would silently charge the user.
  const given = [actorId, principalId, tenantId, organizationId].filter((id) => id !== undefined);
  return given.length > 0 && given.every(isName);
}

/**
 * The known fields of a BillFn answer, each in the range that BillFn can give.
 * An answer for another meter, or outside a range, decides nothing.
 * - `limit`: any finite number, as BillFn takes the one in the plan unchecked. Below 0 is unlimited.
 * - `used`: 0 to 2^53 - 1. Usage from BillFn's older calls can have a fraction.
 * - `reserved`: whole units in the same range.
 * - `period`: exactly for a limit that refills, with times as `toISOString` writes them and an end after the start.
 */
function readQuota(value: unknown, asked: string): ApiKeyQuota {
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
