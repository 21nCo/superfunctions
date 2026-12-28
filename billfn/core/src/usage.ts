import { createHash, randomUUID } from 'node:crypto';
import type { Adapter, WhereClause } from '@superfunctions/db';
import { createBillFnError } from './errors.js';
import { isSameAccountId } from './helpers.js';
import type {
  BillFnCatalog,
  BillFnLimitRefill,
  BillFnUsageConflictReason,
  BillFnUsageLedgerEntry,
  BillFnUsageMeter,
  BillFnUsageReservationResult,
  BillFnUsageReservationState
} from './types.js';
import { catalogRefills, countInPeriod, samePeriod } from './usage-period.js';

type UsageScope = { billingAccountId: string; resource: string };
/** The limit and its refill rule come from one entitlement read. */
export type ReadUsageLimit = (billingAccountId: string, resource: string, requestedResource: string) =>
  Promise<{ limit: number | null | undefined; refill?: BillFnLimitRefill }>;
/** Makes no query for a resource that no plan refills. */
export type ReadLimitRefill = (billingAccountId: string, resource: string) => Promise<BillFnLimitRefill | undefined>;
type UsageDeps = {
  catalog: BillFnCatalog;
  db: Adapter;
  namespace: string;
  now: () => Date;
  isDuplicateRecordError: (error: unknown) => boolean;
  readUsageLimit: ReadUsageLimit;
  readLimitRefill: ReadLimitRefill;
};

type Reservation = UsageScope & {
  id: string;
  amount: number;
  status: BillFnUsageReservationState;
  expiresAt: string;
};

type UsageWrite =
  | { kind: 'admit'; reservation: Reservation; requestedResource: string }
  // `admitted` is the revision of the `admit` write that this one decided.
  | { kind: 'reserve'; reservation: Reservation; admitted?: string | null }
  | { kind: 'finish'; reservationId: string; status: 'committed' | 'released'; ledger?: BillFnUsageLedgerEntry }
  // Expires every active hold of the meter up to and including this time.
  | { kind: 'expire'; before: string }
  | { kind: 'record'; ledger: BillFnUsageLedgerEntry };

export type StoredUsageMeter = BillFnUsageMeter & {
  usageRevision?: string | null;
  pendingUsage?: UsageWrite | null;
  pendingUsageAt?: string | null;
};

const DEFAULT_RESERVATION_TTL_SECONDS = 15 * 60;
const CLEANUP_BATCH_SIZE = 100;
// Keeps one listing within the 50 queries a free D1 Worker allows per request.
const MAX_LIST_SETTLEMENTS = 4;
const MAX_METER_ATTEMPTS = 50;
const MAX_USAGE_UNITS = 2 ** 31 - 1;

const eq = (field: string, value: string | number | null): WhereClause => ({ field, operator: 'eq', value });
const scopeWhere = (scope: UsageScope) => [eq('billingAccountId', scope.billingAccountId), eq('resource', scope.resource)];
const expiredWhere = (scope: UsageScope | undefined, before: string): WhereClause[] => [
  ...(scope ? scopeWhere(scope) : []), eq('status', 'active'), { field: 'expiresAt', operator: 'lte', value: before }
];

export function assertNonNegativeFiniteAmount(value: number, fieldName: string) {
  if (!Number.isFinite(value) || value < 0) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: `${fieldName} must be a non-negative finite number`
    });
  }
}

export function usageFits(current: number, reserved: number, amount: number, limit: number) {
  return limit < 0 || current + reserved + amount <= limit;
}

export function assertUsageUnits(amount: number) {
  if (!Number.isInteger(amount) || amount < 0 || amount > MAX_USAGE_UNITS) {
    throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: `amount must be a whole number between 0 and ${MAX_USAGE_UNITS}` });
  }
}

function reservationExpiry(timestamp: Date, ttlSeconds: number) {
  const expiry = new Date(timestamp.getTime() + ttlSeconds * 1000);
  // Expiry indexes compare ISO strings, whose years must have the same width.
  if (!Number.isFinite(ttlSeconds) || !(expiry > timestamp) || expiry.getUTCFullYear() > 9999) {
    throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'ttlSeconds must produce a valid future expiry' });
  }
  return expiry.toISOString();
}

function keyDigest(key: string) {
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'idempotencyKey must be a non-empty string' });
  }
  return createHash('sha256').update(JSON.stringify(key)).digest('hex');
}

function scopedId(kind: string, scope: UsageScope, digest: string) {
  const id = createHash('sha256').update(JSON.stringify([scope.billingAccountId, scope.resource, digest])).digest('hex');
  return `${kind}_${id}`;
}

// `pendingUsageAt` alone says whether a write is pending. Clearing it leaves the
// finished write in `pendingUsage`: Prisma rejects a plain null for JSON fields.
export const pendingWrite = (meter: StoredUsageMeter | null) =>
  meter?.pendingUsageAt ? meter.pendingUsage ?? undefined : undefined;

const holdTotal = (holds: Reservation[]) => holds.reduce((sum, { amount }) => sum + amount, 0);

/** The one place that tells a reservation's state: a hold ends when it expires, also before its row says so. */
const stateAt = ({ status, expiresAt }: Reservation, at: string): BillFnUsageReservationState =>
  status === 'active' && expiresAt <= at ? 'expired' : status;

// The first attempt of an idempotency key has the ID made from the key. Later
// ones add their number, in digits of one width, so the newest has the highest ID.
// 15 digits are exact in a number and more than any table has rows.
const ATTEMPT_DIGITS = 15;
const lastAttemptId = (firstId: string) => firstId + '9'.repeat(ATTEMPT_DIGITS);
const nextAttemptId = (firstId: string, latest: Reservation | undefined) => latest
  ? firstId + String(Number(latest.id.slice(firstId.length)) + 1).padStart(ATTEMPT_DIGITS, '0')
  : firstId;

export const usageMeterId = (scope: UsageScope) => scopedId('usm', scope, '');

function usageConflict(reason: BillFnUsageConflictReason, message: string) {
  return createBillFnError({ code: 'BILLFN_CONFLICT', message, details: { reason } });
}

function reservationNotFound() {
  return createBillFnError({ code: 'BILLFN_NOT_FOUND', message: 'Usage reservation not found' });
}

function unknownUsageResult(idempotencyKey: string, cause: unknown) {
  return Object.assign(createBillFnError({
    code: 'BILLFN_USAGE_RESULT_UNKNOWN',
    message: 'The usage may or may not be recorded; retry with details.idempotencyKey to count it once',
    details: { idempotencyKey }
  }), { cause });
}

function addUsage(total: number, amount: number) {
  const next = total + amount;
  if (amount > 0 && next > MAX_USAGE_UNITS) {
    throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: `total usage exceeds ${MAX_USAGE_UNITS}` });
  }
  return next;
}

export function createUsageStorage({ catalog, db, namespace, now, isDuplicateRecordError, readUsageLimit, readLimitRefill }: UsageDeps) {
  // Every attempt to write a meter reads the row, then the clock, then the limit
  // and its rule, and writes only against that row. Nothing is carried into the
  // next attempt. This is the last clock reading, after the last query. It returns
  // nothing when the period ended meanwhile and the attempt has to start over,
  // also when the limit did not refill: the account's plan can have changed.
  function endAttempt(resource: string, since: Date) {
    const at = now();
    return catalogRefills(catalog, resource) && !samePeriod(since, at) ? undefined : at.toISOString();
  }

  const findReservation = (id: string) => db.findOne<Reservation>({
    model: 'usageReservations', where: [eq('id', id)], namespace
  });

  // One read, however many attempts there are.
  async function findLatestAttempt(firstId: string) {
    const [latest] = await db.findMany<Reservation>({
      model: 'usageReservations',
      where: [{ field: 'id', operator: 'gte', value: firstId }, { field: 'id', operator: 'lte', value: lastAttemptId(firstId) }],
      orderBy: [{ field: 'id', direction: 'desc' }],
      limit: 1,
      namespace
    });
    return latest;
  }

  async function insertOnce(model: string, data: Reservation | BillFnUsageLedgerEntry) {
    try {
      await db.create({ model, data, namespace });
    } catch (error) {
      // Another reader may be completing the same durable write.
      if (!isDuplicateRecordError(error) || !(await db.findOne({ model, where: [eq('id', data.id)], namespace }))) {
        throw error;
      }
    }
  }

  async function hasRoom(scope: UsageScope, current: number, reserved: number, amount: number, limit: number) {
    if (usageFits(current, reserved, amount, limit)) {
      return true;
    }
    // A hold can expire while entitlements are read. It no longer takes up room.
    const holds = await db.findMany<Reservation>({
      model: 'usageReservations',
      where: [...scopeWhere(scope), eq('status', 'active'), { field: 'expiresAt', operator: 'gt', value: now().toISOString() }],
      namespace
    });
    return usageFits(current, holdTotal(holds), amount, limit);
  }

  // D1 has no interactive transaction. The meter CAS publishes the new totals
  // and the exact writes needed to complete them together. Readers and writers
  // finish that marker before using the meter, even after a process restart.
  // Projection inserts use stable IDs, and a reservation can leave active only once.
  // Returns true when the period ended meanwhile: the marker is then still pending.
  async function settle(meter: StoredUsageMeter): Promise<true | void> {
    const write = pendingWrite(meter);
    if (!write) {
      return;
    }
    const where = [eq('id', meter.id), eq('usageRevision', meter.usageRevision ?? null)];
    if (write.kind === 'admit') {
      // The pending marker fences the meter while we read effective entitlements.
      // Every writer and reader must settle it before using the meter. Only the
      // helper that advances this revision can publish the admission decision.
      const reservation = write.reservation;
      const since = now();
      const { limit, refill } = reservation.expiresAt <= now().toISOString() ? { limit: null } :
        await readUsageLimit(reservation.billingAccountId, reservation.resource, write.requestedResource);
      const reserved = meter.reserved ?? 0;
      // The write that decides the admission also refills.
      const counted = countInPeriod(meter, refill, since);
      const granted = limit != null && reservation.expiresAt > now().toISOString() &&
        await hasRoom(meter, counted.current, reserved, reservation.amount, limit);
      if (!endAttempt(meter.resource, since)) {
        return true;
      }
      const next: StoredUsageMeter = {
        ...meter,
        ...counted,
        reserved: granted ? reserved + reservation.amount : reserved,
        usageRevision: randomUUID(),
        pendingUsage: { kind: 'reserve', reservation: { ...reservation, status: granted ? 'active' : 'denied' }, admitted: meter.usageRevision }
      };
      const affected = await db.updateMany({
        model: 'usageMeters',
        where,
        data: { ...counted, reserved: next.reserved, usageRevision: next.usageRevision, pendingUsage: next.pendingUsage },
        namespace
      });
      if (affected === 1 || (await readMeter(meter))?.usageRevision === next.usageRevision) {
        await settle(next);
      }
      return;
    }
    if (write.kind === 'reserve') {
      await insertOnce('usageReservations', write.reservation);
    } else if (write.kind === 'expire') {
      await db.updateMany({
        model: 'usageReservations',
        where: expiredWhere(meter, write.before),
        data: { status: 'expired' },
        namespace
      });
    } else {
      if (write.ledger) {
        await insertOnce('usageLedger', write.ledger);
      }
      if (write.kind === 'finish') {
        // The row was active under the meter's fence, so it has no other finish. A
        // delayed helper can have marked it expired since: a counted commit wins, or
        // its idempotency key could be reserved and counted again.
        await db.updateMany({
          model: 'usageReservations',
          where: [eq('id', write.reservationId)],
          data: { status: write.status },
          namespace
        });
      }
    }
    await db.updateMany({
      model: 'usageMeters',
      where,
      data: { pendingUsageAt: null },
      namespace
    });
  }

  function readMeter(scope: UsageScope) {
    return db.findOne<StoredUsageMeter>({ model: 'usageMeters', where: scopeWhere(scope), namespace });
  }

  async function readSettled(scope: UsageScope): Promise<StoredUsageMeter | null> {
    for (let attempt = 0; attempt < MAX_METER_ATTEMPTS; attempt += 1) {
      const meter = await readMeter(scope);
      if (!pendingWrite(meter)) {
        return meter;
      }
      await settle(meter!);
    }
    throw usageConflict('concurrent_writes', 'Unable to read a settled usage meter after multiple retries');
  }

  type Outcome<T> = { result: T };
  type Change<T> = {
    write: UsageWrite;
    // The new count, with the start of its period when this write refills.
    counted?: { current: number; periodStart?: string };
    reserved?: number;
    // `published` is true when this call's own write is known to have been published.
    recover: (published: boolean) => Promise<Outcome<T> | undefined>;
    // Set when the caller passed no key, so its own retry would be a new write.
    // Once the write is published, report success even if settling fails: the
    // next reader or writer completes it. If that stays unknown, throw this key.
    createdKey?: string;
  };
  type Decision<T> = Outcome<T> & { change?: Change<T> };

  async function recoverChange<T>(
    scope: UsageScope,
    { recover, createdKey }: Change<T>,
    result: T,
    revision: string,
    applied: boolean
  ): Promise<Outcome<T> | undefined> {
    let published = applied;
    for (let attempt = 0; attempt < MAX_METER_ATTEMPTS; attempt += 1) {
      try {
        // Read the meter before the outcome: no marker and no outcome then
        // means the caller's write was never published.
        const meter = await readMeter(scope).catch((error) => {
          if (!createdKey) {
            throw error;
          }
          // Only this read can show that the write was published.
          return readMeter(scope);
        });
        const last = meter?.pendingUsage;
        published ||= meter?.usageRevision === revision || (last?.kind === 'reserve' && last.admitted === revision);
        const outcome = await recover(published);
        if (outcome || !meter || !pendingWrite(meter)) {
          return outcome;
        }
        await settle(meter);
        const settled = await recover(published);
        if (settled) {
          return settled;
        }
      } catch (error) {
        if (createdKey && published) {
          return { result };
        }
        // The caller's write can be durable even though this step failed.
        const completed = await recover(published);
        if (completed) {
          return completed;
        }
        throw error;
      }
    }
    return undefined;
  }

  // Returns nothing when another writer won and the caller has to decide again.
  async function publishChange<T>(
    meter: StoredUsageMeter & { usageRevision: string },
    existing: StoredUsageMeter | null,
    change: Change<T>,
    result: T
  ): Promise<Outcome<T> | undefined> {
    const { id, billingAccountId, resource, ...fields } = meter;
    const storedScope = { billingAccountId, resource };
    let applied = true;
    if (existing) {
      const affected = await db.updateMany({
        model: 'usageMeters',
        where: [eq('id', id), eq('current', existing.current), eq('usageRevision', existing.usageRevision ?? null)],
        data: fields,
        namespace
      });
      applied = affected === 1;
    } else {
      try {
        await db.create({ model: 'usageMeters', data: meter, namespace });
      } catch (error) {
        if (!isDuplicateRecordError(error)) {
          throw error;
        }
        applied = false;
      }
    }
    if (applied && change.write.kind !== 'admit') {
      try {
        await settle(meter);
      } catch (error) {
        if (!change.createdKey) {
          throw error;
        }
      }
      return { result };
    }
    // D1 0.2 can report zero for a successful CAS. Check the caller's
    // durable outcome before helping another pending write, including on
    // the last attempt.
    return recoverChange(storedScope, change, result, meter.usageRevision, applied);
  }

  async function changeMeter<T>(
    scope: UsageScope,
    decide: (meter: StoredUsageMeter | null, reserved: number, storedScope: UsageScope) => Promise<Decision<T> | undefined>,
    expireHolds = false
  ): Promise<T> {
    for (let attempt = 0; attempt < MAX_METER_ATTEMPTS; attempt += 1) {
      const existing = await (expireHolds ? get(scope) : readSettled(scope));
      const reserved = existing?.reserved ?? 0;
      const storedScope = existing ? { billingAccountId: existing.billingAccountId, resource: existing.resource } : scope;
      const decision = await decide(existing, reserved, storedScope);
      if (!decision) {
        continue;
      }
      const { result, change } = decision;
      if (!change) {
        return result;
      }
      const timestamp = now().toISOString();
      const fields = {
        current: existing?.current ?? 0,
        ...change.counted,
        reserved: change.reserved ?? reserved,
        updatedAt: timestamp,
        usageRevision: randomUUID(),
        pendingUsage: change.write,
        pendingUsageAt: timestamp
      };
      const id = existing?.id ?? usageMeterId(storedScope);
      try {
        const outcome = await publishChange({ ...storedScope, id, ...fields }, existing, change, result);
        if (outcome) {
          return outcome.result;
        }
      } catch (error) {
        throw change.createdKey ? unknownUsageResult(change.createdKey, error) : error;
      }
    }
    throw usageConflict('concurrent_writes', 'Unable to update usage after multiple retries');
  }

  async function finishReservation(
    scope: UsageScope,
    id: string,
    action: 'commit' | 'release',
    amount?: number
  ) {
    await changeMeter(scope, async (meter) => {
      const reservation = await findReservation(id);
      const since = now();
      const timestamp = since.toISOString();
      const state = reservation ? stateAt(reservation, timestamp) : 'released';
      if (action === 'commit' && state !== 'active' && state !== 'committed') {
        throw state === 'expired' ? usageConflict('reservation_expired', 'Usage reservation has expired')
          : usageConflict('reservation_inactive', 'Usage reservation is no longer active');
      }
      // A release still frees a hold that has expired but is not marked yet.
      if (reservation?.status !== 'active') {
        return { result: undefined };
      }
      // Usage counts in the period in which it is committed. A release counts nothing.
      const refill = action === 'commit' ? await readLimitRefill(scope.billingAccountId, scope.resource) : undefined;
      const committed = action === 'commit' ? amount ?? reservation.amount : 0;
      if (committed > reservation.amount) {
        throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'amount exceeds the reserved amount' });
      }
      const counted = countInPeriod(meter, refill, since);
      const nextCurrent = addUsage(counted.current, committed);
      // Summing the remaining holds avoids carrying rounding error forward
      // when removing a large hold from a total that includes smaller ones.
      const remaining = await db.findMany<Reservation>({
        model: 'usageReservations',
        where: [...scopeWhere(scope), eq('status', 'active'), { field: 'id', operator: 'ne', value: id }],
        namespace
      });
      if (!endAttempt(scope.resource, since)) {
        return undefined;
      }
      const ledger = committed > 0 ? {
        ...scope, id: `ulg_${id}`, amount: committed, createdAt: timestamp
      } : undefined;
      const status = action === 'commit' ? 'committed' : 'released';
      return {
        result: undefined,
        change: {
          counted: { ...counted, current: nextCurrent },
          reserved: holdTotal(remaining),
          write: { kind: 'finish', reservationId: id, status, ledger },
          async recover() {
            const settled = await findReservation(id);
            const complete = action === 'commit' ? settled?.status === 'committed' : settled && settled.status !== 'active';
            return complete ? { result: undefined } : undefined;
          }
        }
      };
    });
  }

  // One failing item must not keep the others from being cleaned up. A
  // `beforeWrite` error, such as a lost lease, still stops the sweep. After a
  // batch with failures, the next one starts behind the items that failed. One
  // run covers all items of a meter, and so does its failure.
  async function sweep<T extends UsageScope>(
    find: (page: { limit: number; offset: number }) => Promise<T[]>,
    run: (item: T) => Promise<void>,
    beforeWrite?: () => Promise<void>
  ) {
    let failure: { error: unknown } | undefined;
    let failed = 0;
    const failedByMeter = new Map<string, boolean>();
    for (;;) {
      const offset = failed;
      const items = await find({ limit: CLEANUP_BATCH_SIZE, offset });
      for (const item of items) {
        const meter = usageMeterId(item);
        if (!failedByMeter.has(meter)) {
          await beforeWrite?.();
          failedByMeter.set(meter, false);
          try {
            await run(item);
          } catch (error) {
            failure ??= { error };
            failedByMeter.set(meter, true);
          }
        }
        if (failedByMeter.get(meter)) {
          failed += 1;
        }
      }
      if (failed === offset || items.length < CLEANUP_BATCH_SIZE) {
        return failure;
      }
    }
  }

  function findExpired(scope?: UsageScope, page = { limit: 1, offset: 0 }, before = now().toISOString()) {
    return db.findMany<Reservation>({
      model: 'usageReservations',
      where: expiredWhere(scope, before),
      orderBy: [{ field: 'expiresAt', direction: 'asc' }, { field: 'id', direction: 'asc' }],
      ...page,
      namespace
    });
  }

  // One meter write covers every expired hold, so the number of queries does
  // not grow with the number of holds. It also corrects a reserved total that
  // no longer matches the holds: a delayed helper can repeat a finished expiry
  // and end a hold that a worker with a slower clock added since.
  const expire = (scope: UsageScope) => changeMeter<void>(scope, async (_meter, reserved, storedScope) => {
    const before = now().toISOString();
    const active = await db.findMany<Reservation>({
      model: 'usageReservations', where: [...scopeWhere(storedScope), eq('status', 'active')], namespace
    });
    const live = active.filter(({ expiresAt }) => expiresAt > before);
    const total = holdTotal(live);
    if (live.length === active.length && total === reserved) {
      return { result: undefined };
    }
    return {
      result: undefined,
      change: {
        reserved: total,
        write: { kind: 'expire', before },
        async recover() {
          const [remaining] = await findExpired(storedScope, undefined, before);
          return remaining ? undefined : { result: undefined };
        }
      }
    };
  });

  // An expired hold that still counts could cause a denial or a range error.
  // The caller then starts over, which settles that hold first.
  async function blockedByExpired(scope: UsageScope, current: number, reserved: number, amount: number, limit = -1) {
    const blocked = !usageFits(current, reserved, amount, limit) || current + reserved + amount > MAX_USAGE_UNITS;
    return blocked && (await findExpired(scope)).length > 0;
  }

  async function get(scope: UsageScope) {
    const meter = await readSettled(scope);
    if (!meter) {
      return meter;
    }
    const active = await db.findMany<Reservation>({
      model: 'usageReservations', where: [...scopeWhere(scope), eq('status', 'active')], namespace
    });
    const timestamp = now().toISOString();
    if (holdTotal(active) !== (meter.reserved ?? 0) || active.some(({ expiresAt }) => expiresAt <= timestamp)) {
      await expire(scope);
    }
    return readSettled(scope);
  }

  // With an owner, the hold of another account or resource is answered like an
  // unknown ID. Another account's costs no more queries than an unknown one.
  async function lookupReservation(id: string, owner?: UsageScope) {
    if (typeof id !== 'string' || id.length === 0) {
      throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'reservationId must be a non-empty string' });
    }
    const row = await findReservation(id);
    if (!row || (owner && !isSameAccountId(owner.billingAccountId, row.billingAccountId))) {
      throw reservationNotFound();
    }
    // A reservation has the meter's spelling of the resource, which can differ
    // from the one asked for when the database compares names without case.
    if (owner && owner.resource !== row.resource && (await readMeter(owner))?.resource !== row.resource) {
      throw reservationNotFound();
    }
    return { billingAccountId: row.billingAccountId, resource: row.resource };
  }

  return {
    readMeter,
    readSettled,
    get,
    async list(billingAccountId: string) {
      const account = eq('billingAccountId', billingAccountId);
      const meters = await db.findMany<StoredUsageMeter>({ model: 'usageMeters', where: [account], namespace });
      const expired = await db.findMany<Reservation>({
        model: 'usageReservations',
        where: [account, eq('status', 'active'), { field: 'expiresAt', operator: 'lte', value: now().toISOString() }],
        namespace
      });
      const stale = new Set(expired.map(({ resource }) => resource));
      // `current` is right without this. The next read of the meter, or the
      // cleanup, settles the ones left over.
      const due = meters.filter((meter) => pendingWrite(meter) || stale.has(meter.resource)).slice(0, MAX_LIST_SETTLEMENTS);
      const settled = new Map(await Promise.all(due.map(async (meter) => [meter.id, await get(meter)] as const)));
      return meters.map((meter) => settled.get(meter.id) ?? meter);
    },
    async reserve(
      scope: UsageScope,
      amount: number,
      key: string,
      ttlSeconds = DEFAULT_RESERVATION_TTL_SECONDS
    ): Promise<BillFnUsageReservationResult> {
      const digest = keyDigest(key);
      const expiresAt = reservationExpiry(now(), ttlSeconds);
      return changeMeter(scope, async (meter, reserved, storedScope) => {
        const firstId = scopedId('usr', storedScope, digest);
        const answer = (row: Reservation, repeated: boolean): Outcome<BillFnUsageReservationResult> => {
          const state = stateAt(row, now().toISOString());
          return { result: { reservationId: row.id, granted: state === 'active', state, amount: row.amount, expiresAt: row.expiresAt, repeated } };
        };
        // Finds an attempt that is held or counted. One that ended uncounted makes room for a new attempt.
        const repeat = (row: Reservation) => {
          const found = answer(row, true);
          if (found.result.state !== 'active' && found.result.state !== 'committed') {
            return undefined;
          }
          if (row.amount !== amount) {
            throw createBillFnError({
              code: 'BILLFN_VALIDATION_ERROR',
              message: 'amount differs from the reservation that has this idempotencyKey',
              details: { reason: 'reservation_amount_mismatch' }
            });
          }
          return found;
        };
        const latest = await findLatestAttempt(firstId);
        const found = latest && repeat(latest);
        // A hold that expired just now is first marked, by starting over: no
        // server with a slower clock can then commit it beside a new attempt.
        if (found || latest?.status === 'active') {
          return found;
        }
        const id = nextAttemptId(firstId, latest);
        const since = now();
        const { limit, refill } = await readUsageLimit(storedScope.billingAccountId, storedScope.resource, scope.resource);
        if (limit === undefined) {
          throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'resource must resolve to a configured usage scope' });
        }
        if (expiresAt <= now().toISOString()) {
          throw usageConflict('reservation_expired', 'Usage reservation expired before it could be admitted');
        }
        const counted = countInPeriod(meter, refill, since);
        if (limit !== null && await blockedByExpired(storedScope, counted.current, reserved, amount, limit)) {
          return undefined;
        }
        if (!endAttempt(storedScope.resource, since)) {
          return undefined;
        }
        const granted = limit !== null && usageFits(counted.current, reserved, amount, limit);
        if (granted) {
          addUsage(counted.current + reserved, amount);
        }
        const reservation: Reservation = { ...storedScope, id, amount, status: granted ? 'active' : 'denied', expiresAt };
        return {
          result: answer(reservation, false).result,
          change: {
            // The count stays: only the check behind the marker may refill, by the
            // plan that also gives the limit it decides with.
            write: granted ? { kind: 'admit', reservation, requestedResource: scope.resource } : { kind: 'reserve', reservation },
            async recover(published) {
              // Another call can already have settled this one and made a later attempt.
              if (published) {
                const own = await findReservation(id);
                return own ? answer(own, false) : undefined;
              }
              const settled = await findLatestAttempt(firstId);
              if (!settled || settled.id === latest?.id) {
                return undefined;
              }
              // A refusal made since this call looked is shared, not repeated.
              return settled.status === 'denied' && settled.amount === amount ? answer(settled, true) : repeat(settled);
            }
          }
        };
      }, true);
    },
    async commit(id: string, amount?: number, owner?: UsageScope) {
      if (amount !== undefined) {
        assertUsageUnits(amount);
      }
      await finishReservation(await lookupReservation(id, owner), id, 'commit', amount);
    },
    async release(id: string, owner?: UsageScope) {
      await finishReservation(await lookupReservation(id, owner), id, 'release');
    },
    async record(scope: UsageScope, amount: number, key?: string) {
      if (amount === 0 && key === undefined) {
        return;
      }
      const createdKey = key === undefined ? randomUUID() : undefined;
      const digest = keyDigest(key ?? createdKey!);
      // The row ID already identifies a created key. The column keeps meaning
      // that the caller passed one.
      const idempotencyKey = createdKey ? undefined : digest;
      await changeMeter(scope, async (meter, reserved, storedScope) => {
        const id = scopedId('ulg', storedScope, digest);
        const recover = async () => await db.findOne({ model: 'usageLedger', where: [eq('id', id)], namespace })
          ? { result: undefined } : undefined;
        if (await recover()) {
          return { result: undefined };
        }
        const since = now();
        const refill = await readLimitRefill(storedScope.billingAccountId, storedScope.resource);
        const counted = countInPeriod(meter, refill, since);
        if (await blockedByExpired(storedScope, counted.current, reserved, amount)) {
          return undefined;
        }
        const timestamp = endAttempt(storedScope.resource, since);
        if (!timestamp) {
          return undefined;
        }
        addUsage(counted.current + reserved, amount);
        const nextCurrent = addUsage(counted.current, amount);
        return {
          result: undefined,
          change: {
            counted: { ...counted, current: nextCurrent },
            write: { kind: 'record', ledger: { ...storedScope, id, amount, idempotencyKey, createdAt: timestamp } },
            recover,
            createdKey
          }
        };
      }, true);
    },
    async cleanup(beforeWrite?: () => Promise<void>) {
      const unsettled = await sweep((page) => db.findMany<StoredUsageMeter>({
        model: 'usageMeters',
        where: [{ field: 'pendingUsageAt', operator: 'ne', value: null }],
        orderBy: [{ field: 'pendingUsageAt', direction: 'asc' }, { field: 'id', direction: 'asc' }],
        ...page,
        namespace
      }), async (meter) => {
        if (await settle(meter)) {
          await readSettled(meter);
        }
      }, beforeWrite);
      const unexpired = await sweep((page) => findExpired(undefined, page), expire, beforeWrite);
      const failure = unsettled ?? unexpired;
      if (failure) {
        throw failure.error;
      }
    }
  };
}
