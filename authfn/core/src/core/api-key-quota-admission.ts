import { randomUUID } from 'node:crypto';
import { AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS, FOR_TENANT, isReservationId, type ApiKeyAdmission, type VerifiedApiKey } from './api-keys.js';
import { isIsoTime } from './api-key-rate-limits.js';
import { AuthFnConfigError } from './errors.js';

/**
 * Whose BillFn account pays: a plain object with at least one ID,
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

/** The part of BillFn that reads a quota: what `createBillFn` of `@billfn/core` returns has it. */
export interface ApiKeyQuotaSource {
  /** Null when the subject has no quota to use: no account, no active entitlement, or a plan without the limit. */
  getUsageQuota(input: { subject: ApiKeyQuotaSubject; resource: string }): Promise<ApiKeyQuota | null>;
}

/** The part of BillFn that reserves usage: what `createBillFn` of `@billfn/core` returns has it. */
export interface ApiKeyUsageReserver {
  /** `granted` is false when there is no room, and when the subject has no quota to use. */
  reserveUsage(input: {
    subject: ApiKeyQuotaSubject;
    resource: string;
    amount: number;
    idempotencyKey: string;
    ttlSeconds: number;
  }): Promise<{ reservationId: string; granted: boolean }>;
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

export interface ApiKeyQuotaAdmissionOptions extends Omit<ApiKeyQuotaOptions, 'billing'> {
  billing: ApiKeyUsageReserver;
  /**
   * How many units a request takes: a whole number from 1 to 2^31 - 1, and 1
   * without this function. Any other answer fails the check.
   */
  units?: (check: Parameters<ApiKeyAdmission>[0]) => number | Promise<number>;
}

/** How long BillFn holds the units of an admitted request. */
export const AUTHFN_API_KEY_QUOTA_HOLD_SECONDS = 60;

export type ApiKeyQuotaResolution =
  | { state: 'quota'; quota: ApiKeyQuota }
  /** The key needs a quota and its subject has none to use, so it must be refused. */
  | { state: 'not_entitled'; subject: ApiKeyQuotaSubject; resource: string }
  /** `resource` returned null: the key has no quota, and BillFn was not asked. */
  | { state: 'not_configured' };

/**
 * Reads the quota that applies to a key, with at most one call to BillFn. Throws when it
 * cannot be read or is malformed: that is never the same as having no quota.
 * It counts and reserves nothing for the key. BillFn can finish earlier writes
 * and release expired holds while it reads.
 */
export async function resolveApiKeyQuota(options: ApiKeyQuotaOptions, key: VerifiedApiKey): Promise<ApiKeyQuotaResolution> {
  // Taken before anything of the host runs, so that nothing can change who pays.
  const stored = copyKey(key);
  const { ask, ...rules } = readOptions(options, 'getUsageQuota');
  const payer = await findPayer(rules, stored);
  if (!payer) return { state: 'not_configured' };
  const { subject, resource } = payer;
  const quota: unknown = await ask({ subject: { ...subject }, resource });
  if (quota === null) return { state: 'not_entitled', subject, resource };
  return { state: 'quota', quota: readQuota(quota, resource) };
}

/**
 * An `apiKeyAdmission` step that reserves units of a key's BillFn quota for each
 * request, with one call to BillFn, and refuses with `usage_exceeded` when BillFn
 * does not grant them. An admitted request carries the `reservation`. AuthFn does
 * not commit or release it: until your server does, it ends after
 * `AUTHFN_API_KEY_QUOTA_HOLD_SECONDS`, the units are free again and nothing is
 * counted as used. When BillFn cannot say, the step throws, so the check fails
 * and is never allowed.
 */
export function createApiKeyQuotaAdmission(options: ApiKeyQuotaAdmissionOptions): ApiKeyAdmission {
  const { ask: reserve, units, ...rules } = readOptions(options, 'reserveUsage');
  return async ({ key, root }) => {
    const start = performance.now();
    const check = { key: copyKey(key), root: { keyId: root.keyId, rootScope: { ...root.rootScope } } };
    const payer = await findPayer(rules, check.key);
    if (!payer) return Object.assign({ code: 'admitted' as const }, { [FOR_TENANT]: true });
    const amount: unknown = units ? await units(check) : 1;
    if (!Number.isInteger(amount) || (amount as number) < 1 || (amount as number) > MAX_UNITS) {
      throw new TypeError('The units of an API key request must be a whole number from 1 to 2^31 - 1');
    }
    // The check has failed by now, so it must not hold units.
    if (performance.now() - start >= AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS) throw new Error('The check took too long');
    // Taken before the call, so that BillFn's own expiry is not earlier on the same clock.
    const expiresAt = new Date(Date.now() + AUTHFN_API_KEY_QUOTA_HOLD_SECONDS * 1_000).toISOString();
    const { granted, reservationId } = readReply(await reserve({
      ...payer,
      amount: amount as number,
      // BillFn answers a key it knows with the first reservation, so no two checks may share one.
      idempotencyKey: `authfn:${randomUUID()}`,
      ttlSeconds: AUTHFN_API_KEY_QUOTA_HOLD_SECONDS
    }));
    return granted ? { code: 'admitted', reservation: { id: reservationId, expiresAt } } : { code: 'usage_exceeded' };
  };
}

/** The one check of BillFn's answer: a plain object with both fields of its own, each read once. Anything else admits and refuses nothing. */
function readReply(value: unknown): { granted: boolean; reservationId: string } {
  if (isPlainObject(value) && Object.hasOwn(value, 'granted') && Object.hasOwn(value, 'reservationId')) {
    const { granted, reservationId } = value;
    if (typeof granted === 'boolean' && isReservationId(reservationId)) return { granted, reservationId };
  }
  throw new TypeError('Unknown reservation result');
}

/** The most units that BillFn takes at once. */
const MAX_UNITS = 2 ** 31 - 1;

type Rules = Pick<ApiKeyQuotaOptions, 'resource' | 'subject'>;

/** Who pays for a key and by which limit; null when the key has no quota. Each function gets its own copy of the key. */
async function findPayer(
  { resource: meter, subject: payer }: Rules,
  key: VerifiedApiKey
): Promise<{ subject: ApiKeyQuotaSubject; resource: string } | null> {
  const resource = typeof meter === 'string' ? meter : await meter(copyKey(key));
  if (resource === null) return null;
  if (!isName(resource)) throw new TypeError('The quota resource of an API key must be a name or null');
  const subject = readSubject(payer
    ? await payer(copyKey(key))
    : key.userId === null ? null : { principalId: key.userId });
  return { subject, resource };
}

const OPTIONS: ReadonlyArray<PropertyKey> = ['billing', 'resource', 'subject', 'units'];

/**
 * The options, each read once and by name, and `ask`, the BillFn function that
 * is needed. A spread would drop what a class instance inherits, and without
 * its `subject` the wrong account would pay. So would a misspelled `subject`
 * that is ignored: a name that is not known is refused.
 */
function readOptions<Name extends 'getUsageQuota' | 'reserveUsage'>(
  options: Rules & { billing: Record<Name, unknown>; units?: ApiKeyQuotaAdmissionOptions['units'] },
  name: Name
): Rules & Pick<ApiKeyQuotaAdmissionOptions, 'units'> & { ask: (ApiKeyQuotaSource & ApiKeyUsageReserver)[Name] } {
  for (let part: object | null = options; part && part !== Object.prototype; part = Object.getPrototypeOf(part) as object | null) {
    // The prototype of a class has its constructor.
    const own = part === options;
    const unknown = Reflect.ownKeys(part).find((key) => !OPTIONS.includes(key) && (own || key !== 'constructor'));
    if (unknown !== undefined) {
      throw new AuthFnConfigError('An API key quota has an unknown option', { option: String(unknown) });
    }
  }
  const { billing, resource, subject, units } = options;
  const ask = billing?.[name];
  if (typeof ask !== 'function') {
    throw new AuthFnConfigError(`An API key quota needs BillFn with ${name}`, { option: 'billing' });
  }
  if (typeof resource !== 'function' && !isName(resource)) {
    throw new AuthFnConfigError('The quota resource must be a name or a function', { option: 'resource' });
  }
  if (subject !== undefined && typeof subject !== 'function') {
    throw new AuthFnConfigError('The quota subject must be a function', { option: 'subject' });
  }
  if (units !== undefined && typeof units !== 'function') {
    throw new AuthFnConfigError('The units of a request must be a function', { option: 'units' });
  }
  return {
    ask: ask.bind(billing),
    resource: typeof resource === 'function' ? resource.bind(options) : resource,
    subject: subject?.bind(options),
    units: units?.bind(options)
  };
}

function copyKey({ keyId, userId, externalIdentity, expiresAt }: VerifiedApiKey): VerifiedApiKey {
  return { keyId, userId, externalIdentity, expiresAt: expiresAt && new Date(expiresAt) };
}

function isPlainObject(value: unknown): value is Record<PropertyKey, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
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
  if (!isPlainObject(value)) {
    throw new TypeError('The API key has a quota but no subject to read it for');
  }
  const subject: Record<string, unknown> = {};
  for (const field of Reflect.ownKeys(value)) {
    const read = value[field];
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
