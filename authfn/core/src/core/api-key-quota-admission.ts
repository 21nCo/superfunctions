import type { ApiKeyAdmission, VerifiedApiKey } from './api-keys.js';
import { isIsoTime } from './api-key-rate-limits.js';
import { AuthFnConfigError } from './errors.js';

/**
 * Whose BillFn account a quota is read from: a plain object with at least one ID,
 * none of them blank, and no other field.
 * A tenant or organization comes before a user in BillFn's own mapping.
 */
export interface ApiKeyQuotaSubject {
  actorId?: string;
  /** What kind of actor `actorId` is, for a BillFn account resolver that tells them apart. */
  actorType?: 'user' | 'api-key' | 'service';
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
   * Null, any other answer that is no `ApiKeyQuotaSubject`, and by default a key without an owner fail the
   * check; the owner never pays instead. An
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
  // Taken before anything of the host runs, and copied for each function, so that none can change who pays.
  const stored = copyKey(key);
  const { billing, resource: meter, subject: payer } = readOptions(options);
  const resource = typeof meter === 'string' ? meter : await meter(copyKey(stored));
  if (resource === null) return { state: 'not_configured' };
  if (!isName(resource)) throw new TypeError('The quota resource of an API key must be a name or null');
  const subject = readSubject(payer
    ? await payer(copyKey(stored))
    : stored.userId === null ? null : { principalId: stored.userId });

  const quota: unknown = await billing.getUsageQuota({ subject: { ...subject }, resource });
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
  const fixed = readOptions(options);
  return async ({ key }) => {
    const { state } = await resolveApiKeyQuota(fixed, key);
    return { code: state === 'not_entitled' ? 'usage_exceeded' : 'admitted' };
  };
}

/**
 * The options, each read once and by name. A spread would drop what a class
 * instance inherits, and without its `subject` the wrong account would pay.
 */
function readOptions(options: ApiKeyQuotaOptions): ApiKeyQuotaOptions {
  const { billing, resource, subject } = options;
  const read = billing?.getUsageQuota;
  if (typeof read !== 'function') {
    throw new AuthFnConfigError('An API key quota needs BillFn with getUsageQuota', { option: 'billing' });
  }
  if (typeof resource !== 'function' && !isName(resource)) {
    throw new AuthFnConfigError('The quota resource must be a name or a function', { option: 'resource' });
  }
  if (subject !== undefined && typeof subject !== 'function') {
    throw new AuthFnConfigError('The quota subject must be a function', { option: 'subject' });
  }
  return {
    billing: { getUsageQuota: read.bind(billing) },
    resource: typeof resource === 'function' ? resource.bind(options) : resource,
    subject: subject?.bind(options)
  };
}

function copyKey({ keyId, userId, externalIdentity, expiresAt }: VerifiedApiKey): VerifiedApiKey {
  return { keyId, userId, externalIdentity, expiresAt: expiresAt && new Date(expiresAt) };
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** What each field of a subject must be. BillFn's own subject has the same fields; a test compares the two. */
const SUBJECT_FIELDS: Record<keyof ApiKeyQuotaSubject, (value: unknown) => boolean> = {
  actorId: isName,
  actorType: (value) => value === 'user' || value === 'api-key' || value === 'service',
  principalId: isName,
  tenantId: isName,
  organizationId: isName
};

/**
 * A new subject from a plain object, with each field read once, so that BillFn
 * gets what was checked. Anything else is refused and never left out: without a
 * misspelled or missing tenant, for one, the user next to it would pay.
 */
function readSubject(value: unknown): ApiKeyQuotaSubject {
  const prototype: unknown = typeof value === 'object' && value !== null ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== null && prototype !== Object.prototype) {
    throw new TypeError('The API key has a quota but no subject to read it for');
  }
  const subject: Record<string, unknown> = {};
  for (const field of Reflect.ownKeys(value as object)) {
    const read = (value as Record<PropertyKey, unknown>)[field];
    if (typeof field !== 'string' || !Object.hasOwn(SUBJECT_FIELDS, field) || !SUBJECT_FIELDS[field as keyof ApiKeyQuotaSubject](read)) {
      throw new TypeError('The quota subject of an API key has an unknown field or a wrong value');
    }
    subject[field] = read;
  }
  if (Object.keys(subject).every((field) => field === 'actorType')) throw new TypeError('The quota subject of an API key names nobody');
  return subject;
}

/**
 * The known fields of a BillFn answer, each in its range.
 * An answer for another meter, or outside a range, decides nothing.
 * - `limit`: any finite number, as BillFn takes the one in the plan unchecked. Below 0 is unlimited.
 * - `used`: 0 to 2^53 - 1. Usage from BillFn's older calls can have a fraction. They can also take the total
 *   past this range, where a count is no longer exact, so such a total is refused: the check fails and never allows.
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
