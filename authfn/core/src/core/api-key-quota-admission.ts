import { createHash, randomUUID } from 'node:crypto';
import {
  AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS, FOR_TENANT, isPlainObjectWith, isReservationId, type ApiKeyAdmission, type VerifiedApiKey
} from './api-keys.js';
import { QUOTA_HOLD } from './api-key-usage-handle.js';
import { isName, MAX_UNITS, readApiKeyQuota, type ApiKeyQuota } from './api-key-quotas.js';
import { AuthFnConfigError } from './errors.js';

export type { ApiKeyQuota } from './api-key-quotas.js';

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

/** The part of BillFn that reads a quota: what `createBillFn` of `@billfn/core` returns has it. */
export interface ApiKeyQuotaSource {
  /** Null when the subject has no quota to use: no account, no active entitlement, or a plan without the limit. */
  getUsageQuota(input: { subject: ApiKeyQuotaSubject; resource: string }): Promise<ApiKeyQuota | null>;
}

/** The part of BillFn that reserves usage and settles it: what `createBillFn` of `@billfn/core` returns has it. */
export interface ApiKeyUsageReserver {
  /**
   * `state` is `denied` when there is no room, and when the subject has no quota to use. `repeated` is true when the
   * idempotency key found an earlier reservation that is still held or was counted.
   */
  reserveUsage(input: {
    subject: ApiKeyQuotaSubject;
    resource: string;
    amount: number;
    idempotencyKey: string;
    ttlSeconds: number;
  }): Promise<{ reservationId: string; state: 'active' | 'committed' | 'released' | 'expired' | 'denied'; repeated: boolean }>;
  /** Both refuse, as unknown, a reservation of another account or resource. */
  commitUsage(reservationId: string, payer: { subject: ApiKeyQuotaSubject; resource: string }): Promise<void>;
  releaseUsage(reservationId: string, payer: { subject: ApiKeyQuotaSubject; resource: string }): Promise<void>;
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
  billing: ApiKeyQuotaSource & ApiKeyUsageReserver;
  /**
   * How many units a request takes: a whole number from 1 to 2^31 - 1, and 1
   * without this function. Any other answer fails the check.
   */
  units?: (check: Pick<Parameters<ApiKeyAdmission>[0], 'key' | 'root'>) => number | Promise<number>;
  /**
   * How long the units of an admitted request are held: a whole number from 10 to 900, and
   * `AUTHFN_API_KEY_QUOTA_HOLD_SECONDS` without it. Work that takes longer cannot be counted.
   */
  holdSeconds?: number;
}

/** How long BillFn holds the units of an admitted request without `holdSeconds`. */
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
  const quota = readApiKeyQuota(await ask.getUsageQuota({ subject: { ...subject }, resource }), resource);
  return quota ? { state: 'quota', quota } : { state: 'not_entitled', subject, resource };
}

/**
 * An `apiKeyAdmission` step that reserves units of a key's BillFn quota for each
 * request, with one call to BillFn, and refuses with `usage_exceeded` when BillFn
 * does not grant them. An admitted request of a key with a quota carries the
 * `reservation`, whose ID `verifyApiKey` turns into a handle of that key. Your
 * server settles it with `commitApiKeyUsage` or `cancelApiKeyUsage`; otherwise it ends after `holdSeconds`, the units are free
 * again and nothing is counted. A request with an `operationKey` whose earlier
 * request still holds its units or was counted is refused with
 * `operation_repeated`. When BillFn cannot say, the step throws, so the check
 * fails and is never allowed. Its `readQuota` reserves nothing, for `getApiKeyQuota`.
 */
export function createApiKeyQuotaAdmission(options: ApiKeyQuotaAdmissionOptions): ApiKeyAdmission {
  const { ask, units, holdSeconds, ...rules } = readOptions(options, 'reserveUsage', 'commitUsage', 'releaseUsage', 'getUsageQuota');
  const admit: ApiKeyAdmission = async ({ key, root, operation }) => {
    const deadline = performance.now() + AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS;
    const check = { key: copyKey(key), root: { keyId: root.keyId, rootScope: { ...root.rootScope } } };
    const payer = await findPayer(rules, check.key);
    if (!payer) return Object.assign({ code: 'admitted' as const }, { [FOR_TENANT]: true });
    // Read before `units`, which can change what it gets: these name the operation.
    const { keyId, userId, externalIdentity } = check.key;
    const amount: unknown = units ? await units(check) : 1;
    if (!Number.isInteger(amount) || (amount as number) < 1 || (amount as number) > MAX_UNITS) {
      throw new TypeError('The units of an API key request must be a whole number from 1 to 2^31 - 1');
    }
    assertInTime(deadline);
    // Taken before the call, so that BillFn's own expiry is not earlier on the same clock.
    const expiresAt = new Date(Date.now() + holdSeconds * 1_000).toISOString();
    const { state, repeated, reservationId } = readReply(await ask.reserveUsage({
      ...payer,
      amount: amount as number,
      // BillFn finds the reservation of a key it knows, so only requests of one operation may share one.
      idempotencyKey: operation === undefined ? `authfn:${randomUUID()}`
        : `authfn:operation:${createHash('sha256').update(JSON.stringify([keyId, userId, externalIdentity, operation])).digest('hex')}`,
      ttlSeconds: holdSeconds
    }));
    // Nobody else has a random key, so what BillFn found under it is this request's own.
    if (state === 'active' && (!repeated || operation === undefined)) {
      return { code: 'admitted', reservation: Object.assign({ id: reservationId, expiresAt }, { [QUOTA_HOLD]: true }) };
    }
    if (state === 'denied') return { code: 'usage_exceeded' };
    if (operation !== undefined && (state === 'active' || state === 'committed')) return { code: 'operation_repeated', state };
    throw new Error('The reservation ended during the check');
  };
  const settle: ApiKeyAdmission['settle'] = async (action, key, reservationId, deadline) => {
    const payer = await findPayer(rules, copyKey(key));
    if (!payer) return 'not_found';
    assertInTime(deadline);
    try {
      const answer: unknown = await ask[action === 'commit' ? 'commitUsage' : 'releaseUsage'](reservationId, payer);
      if (answer !== undefined) throw new TypeError('Unknown settlement');
      return action === 'commit' ? 'committed' : 'ended';
    } catch (error) {
      const { code, details } = (error ?? {}) as { code?: unknown; details?: { reason?: unknown } };
      if (code === 'BILLFN_NOT_FOUND') return 'not_found';
      const reason = action === 'commit' && code === 'BILLFN_CONFLICT' ? details?.reason : undefined;
      if (reason === 'reservation_expired') return 'expired';
      if (reason === 'reservation_inactive') return 'cancelled';
      throw error;
    }
  };
  const readQuota: ApiKeyAdmission['readQuota'] = async (key) => {
    const deadline = performance.now() + AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS;
    const payer = await findPayer(rules, copyKey(key));
    assertInTime(deadline);
    return payer && { resource: payer.resource, quota: await ask.getUsageQuota(payer) };
  };
  return Object.assign(admit, { settle, readQuota });
}

/**
 * Before BillFn is asked: a call that has failed for its time by now must not hold, count or free units, or read them.
 * A step of the host that did not pass the deadline on fails too.
 */
function assertInTime(deadline: number): void {
  if (typeof deadline !== 'number') throw new TypeError('Settling needs its deadline');
  if (!(performance.now() < deadline)) throw new Error('The check took too long');
}

const STATES = ['active', 'committed', 'released', 'expired', 'denied'] as const;

/** The one check of BillFn's answer: a plain object with these fields of its own, each read once. Anything else admits and refuses nothing. */
function readReply(value: unknown): { state: typeof STATES[number]; repeated: boolean; reservationId: string } {
  if (isPlainObjectWith(value, 'state', 'repeated', 'reservationId')) {
    const { state: given, repeated, reservationId } = value;
    const state = STATES.find((known) => known === given);
    if (state && typeof repeated === 'boolean' && isReservationId(reservationId)) return { state, repeated, reservationId };
  }
  throw new TypeError('Unknown reservation result');
}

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

const OPTIONS: ReadonlyArray<PropertyKey> = ['billing', 'resource', 'subject', 'units', 'holdSeconds'];

/**
 * The options, each read once and by name, and `ask`, the BillFn functions that
 * are needed. A spread would drop what a class instance inherits, and without
 * its `subject` the wrong account would pay. So would a misspelled `subject`
 * that is ignored: a name that is not known is refused.
 */
function readOptions<Name extends keyof (ApiKeyQuotaSource & ApiKeyUsageReserver)>(
  options: Rules & { billing: Record<Name, unknown> } & Pick<ApiKeyQuotaAdmissionOptions, 'units' | 'holdSeconds'>,
  ...names: Name[]
): Rules & Pick<ApiKeyQuotaAdmissionOptions, 'units'> & { holdSeconds: number; ask: Pick<ApiKeyQuotaSource & ApiKeyUsageReserver, Name> } {
  for (let part: object | null = options; part && part !== Object.prototype; part = Object.getPrototypeOf(part) as object | null) {
    // The prototype of a class has its constructor.
    const own = part === options;
    const unknown = Reflect.ownKeys(part).find((key) => !OPTIONS.includes(key) && (own || key !== 'constructor'));
    if (unknown !== undefined) {
      throw new AuthFnConfigError('An API key quota has an unknown option', { option: String(unknown) });
    }
  }
  const { billing, resource, subject, units, holdSeconds = AUTHFN_API_KEY_QUOTA_HOLD_SECONDS } = options;
  const ask = Object.fromEntries(names.map((name) => {
    const call: unknown = billing?.[name];
    if (typeof call !== 'function') {
      throw new AuthFnConfigError(`An API key quota needs BillFn with ${name}`, { option: 'billing' });
    }
    return [name, call.bind(billing)];
  })) as Pick<ApiKeyQuotaSource & ApiKeyUsageReserver, Name>;
  if (typeof resource !== 'function' && !isName(resource)) {
    throw new AuthFnConfigError('The quota resource must be a name or a function', { option: 'resource' });
  }
  if (subject !== undefined && typeof subject !== 'function') {
    throw new AuthFnConfigError('The quota subject must be a function', { option: 'subject' });
  }
  if (units !== undefined && typeof units !== 'function') {
    throw new AuthFnConfigError('The units of a request must be a function', { option: 'units' });
  }
  if (!Number.isInteger(holdSeconds) || holdSeconds < 10 || holdSeconds > 900) {
    throw new AuthFnConfigError('The hold time must be a whole number of seconds from 10 to 900', { option: 'holdSeconds' });
  }
  return {
    ask,
    holdSeconds,
    resource: typeof resource === 'function' ? resource.bind(options) : resource,
    subject: subject?.bind(options),
    units: units?.bind(options)
  };
}

function copyKey({ keyId, userId, externalIdentity, expiresAt }: VerifiedApiKey): VerifiedApiKey {
  return { keyId, userId, externalIdentity, expiresAt: expiresAt && new Date(expiresAt) };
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
  if (!isPlainObjectWith<string>(value)) {
    throw new TypeError('The API key has a quota but no subject to read it for');
  }
  const subject: Record<string, unknown> = {};
  for (const field of Reflect.ownKeys(value)) {
    const read = value[field as string];
    if (typeof field !== 'string' || !Object.hasOwn(SUBJECT_FIELDS, field) || !SUBJECT_FIELDS[field as keyof ApiKeyQuotaSubject](read)) {
      throw new TypeError('The quota subject of an API key has an unknown field or a wrong value');
    }
    subject[field] = read;
  }
  if (Object.keys(subject).every((field) => field === 'actorType')) throw new TypeError('The quota subject of an API key names nobody');
  return subject;
}
