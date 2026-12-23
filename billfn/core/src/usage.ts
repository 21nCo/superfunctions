import { createHash, randomUUID } from 'node:crypto';
import type { Adapter, WhereClause } from '@superfunctions/db';
import { createBillFnError } from './errors.js';
import type { BillFnUsageLedgerEntry, BillFnUsageMeter } from './types.js';

type UsageScope = { billingAccountId: string; resource: string };
type UsageDeps = {
  db: Adapter;
  namespace: string;
  now: () => Date;
  isDuplicateRecordError: (error: unknown) => boolean;
  readUsageLimit: (billingAccountId: string, resource: string, requestedResource: string) => Promise<number | null | undefined>;
};

type ReservationStatus = 'active' | 'denied' | 'committed' | 'released' | 'expired';
type Reservation = UsageScope & {
  id: string;
  amount: number;
  status: ReservationStatus;
  expiresAt: string;
};

type UsageWrite =
  | { kind: 'admit'; reservation: Reservation; requestedResource: string }
  | { kind: 'reserve'; reservation: Reservation }
  | { kind: 'finish'; reservationId: string; status: 'committed' | 'released' | 'expired'; ledger?: BillFnUsageLedgerEntry }
  | { kind: 'record'; ledger: BillFnUsageLedgerEntry };

export type StoredUsageMeter = BillFnUsageMeter & {
  usageRevision?: string | null;
  pendingUsage?: UsageWrite | null;
  pendingUsageAt?: string | null;
};

const DEFAULT_RESERVATION_TTL_SECONDS = 15 * 60;
const CLEANUP_BATCH_SIZE = 100;
const MAX_METER_ATTEMPTS = 50;
const MAX_USAGE_UNITS = 2 ** 31 - 1;

const eq = (field: string, value: string | number | null): WhereClause => ({ field, operator: 'eq', value });
const scopeWhere = (scope: UsageScope) => [eq('billingAccountId', scope.billingAccountId), eq('resource', scope.resource)];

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

export const usageMeterId = (scope: UsageScope) => scopedId('usm', scope, '');

function reservationConflict(message: string) {
  return createBillFnError({ code: 'BILLFN_CONFLICT', message });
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

export function createUsageStorage({ db, namespace, now, isDuplicateRecordError, readUsageLimit }: UsageDeps) {
  const findReservation = (id: string) => db.findOne<Reservation>({
    model: 'usageReservations', where: [eq('id', id)], namespace
  });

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
    return usageFits(current, holds.reduce((sum, hold) => sum + hold.amount, 0), amount, limit);
  }

  // D1 has no interactive transaction. The meter CAS publishes the new totals
  // and the exact writes needed to complete them together. Readers and writers
  // finish that marker before using the meter, even after a process restart.
  // Projection inserts use stable IDs, and a reservation can leave active only once.
  async function settle(meter: StoredUsageMeter) {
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
      const limit = reservation.expiresAt <= now().toISOString() ? null :
        await readUsageLimit(reservation.billingAccountId, reservation.resource, write.requestedResource);
      const reserved = meter.reserved ?? 0;
      const granted = limit != null && reservation.expiresAt > now().toISOString() &&
        await hasRoom(meter, meter.current, reserved, reservation.amount, limit);
      const next: StoredUsageMeter = {
        ...meter,
        reserved: granted ? reserved + reservation.amount : reserved,
        usageRevision: randomUUID(),
        pendingUsage: { kind: 'reserve', reservation: { ...reservation, status: granted ? 'active' : 'denied' } }
      };
      const affected = await db.updateMany({
        model: 'usageMeters',
        where,
        data: { reserved: next.reserved, usageRevision: next.usageRevision, pendingUsage: next.pendingUsage },
        namespace
      });
      if (affected === 1 || (await readMeter(meter))?.usageRevision === next.usageRevision) {
        await settle(next);
      }
      return;
    }
    if (write.kind === 'reserve') {
      await insertOnce('usageReservations', write.reservation);
    } else {
      if (write.ledger) {
        await insertOnce('usageLedger', write.ledger);
      }
      if (write.kind === 'finish') {
        await db.updateMany({
          model: 'usageReservations',
          where: [eq('id', write.reservationId), eq('status', 'active')],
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
    throw reservationConflict('Unable to read a settled usage meter after multiple retries');
  }

  type Outcome<T> = { result: T };
  type Change<T> = {
    write: UsageWrite;
    current?: number;
    reserved?: number;
    recover: () => Promise<Outcome<T> | undefined>;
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
    revision: string
  ): Promise<Outcome<T> | undefined> {
    let published = false;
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
        published ||= meter?.usageRevision === revision;
        const outcome = await recover();
        if (outcome || !meter || !pendingWrite(meter)) {
          return outcome;
        }
        await settle(meter);
        const settled = await recover();
        if (settled) {
          return settled;
        }
      } catch (error) {
        if (createdKey && published) {
          return { result };
        }
        // The caller's write can be durable even though this step failed.
        const completed = await recover();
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
    return recoverChange(storedScope, change, result, meter.usageRevision);
  }

  async function changeMeter<T>(
    scope: UsageScope,
    decide: (current: number, reserved: number, storedScope: UsageScope) => Promise<Decision<T>>,
    expireHolds = false
  ): Promise<T> {
    for (let attempt = 0; attempt < MAX_METER_ATTEMPTS; attempt += 1) {
      const existing = await (expireHolds ? get(scope) : readSettled(scope));
      const current = existing?.current ?? 0;
      const reserved = existing?.reserved ?? 0;
      const storedScope = existing ? { billingAccountId: existing.billingAccountId, resource: existing.resource } : scope;
      const { result, change } = await decide(current, reserved, storedScope);
      if (!change) {
        return result;
      }
      const timestamp = now().toISOString();
      const fields = {
        current: change.current ?? current,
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
    throw reservationConflict('Unable to update usage after multiple retries');
  }

  async function finishReservation(
    scope: UsageScope,
    id: string,
    action: 'commit' | 'release' | 'expire',
    amount?: number
  ) {
    await changeMeter(scope, async (current) => {
      const reservation = await findReservation(id);
      if (!reservation || reservation.status !== 'active') {
        if (action === 'commit' && reservation?.status !== 'committed') {
          throw reservationConflict('Usage reservation is no longer active');
        }
        return { result: undefined };
      }
      const timestamp = now().toISOString();
      if (action === 'commit' && reservation.expiresAt <= timestamp) {
        throw reservationConflict('Usage reservation has expired');
      }
      if (action === 'expire' && reservation.expiresAt > timestamp) {
        return { result: undefined };
      }
      const committed = action === 'commit' ? amount ?? reservation.amount : 0;
      if (committed > reservation.amount) {
        throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'amount exceeds the reserved amount' });
      }
      const nextCurrent = addUsage(current, committed);
      // Summing the remaining holds avoids carrying rounding error forward
      // when removing a large hold from a total that includes smaller ones.
      const remaining = await db.findMany<Reservation>({
        model: 'usageReservations',
        where: [...scopeWhere(scope), eq('status', 'active'), { field: 'id', operator: 'ne', value: id }],
        namespace
      });
      const ledger = committed > 0 ? {
        ...scope, id: `ulg_${id}`, amount: committed, createdAt: timestamp
      } : undefined;
      const status = action === 'commit' ? 'committed' : action === 'release' ? 'released' : 'expired';
      return {
        result: undefined,
        change: {
          current: nextCurrent,
          reserved: remaining.reduce((sum, row) => sum + row.amount, 0),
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
  // batch with failures, the next one starts behind the items that failed.
  async function sweep<T>(
    find: (page: { limit: number; offset: number }) => Promise<T[]>,
    run: (item: T) => Promise<void>,
    beforeWrite?: () => Promise<void>
  ) {
    let failure: { error: unknown } | undefined;
    let failed = 0;
    for (;;) {
      const offset = failed;
      const items = await find({ limit: CLEANUP_BATCH_SIZE, offset });
      for (const item of items) {
        await beforeWrite?.();
        try {
          await run(item);
        } catch (error) {
          failure ??= { error };
          failed += 1;
        }
      }
      if (failed === offset || items.length < CLEANUP_BATCH_SIZE) {
        return failure;
      }
    }
  }

  function findExpired(scope?: UsageScope, page?: { limit: number; offset: number }) {
    return db.findMany<Reservation>({
      model: 'usageReservations',
      where: [
        ...(scope ? scopeWhere(scope) : []),
        eq('status', 'active'),
        { field: 'expiresAt', operator: 'lte', value: now().toISOString() }
      ],
      orderBy: [{ field: 'expiresAt', direction: 'asc' }, { field: 'id', direction: 'asc' }],
      ...page,
      namespace
    });
  }

  const expire = ({ billingAccountId, resource, id }: Reservation) =>
    finishReservation({ billingAccountId, resource }, id, 'expire');

  async function get(scope: UsageScope) {
    const meter = await readSettled(scope);
    if (!meter) {
      return meter;
    }
    for (const hold of await findExpired(scope)) {
      await expire(hold);
    }
    return readSettled(scope);
  }

  async function lookupReservation(id: string) {
    if (typeof id !== 'string' || id.length === 0) {
      throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'reservationId must be a non-empty string' });
    }
    const row = await findReservation(id);
    if (!row) {
      throw createBillFnError({ code: 'BILLFN_NOT_FOUND', message: 'Usage reservation not found' });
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
      return Promise.all(meters.map((meter) => pendingWrite(meter) || stale.has(meter.resource) ? get(meter) : meter));
    },
    async reserve(
      scope: UsageScope,
      amount: number,
      key: string,
      ttlSeconds = DEFAULT_RESERVATION_TTL_SECONDS
    ) {
      const digest = keyDigest(key);
      const expiresAt = reservationExpiry(now(), ttlSeconds);
      return changeMeter(scope, async (current, reserved, storedScope) => {
        const id = scopedId('usr', storedScope, digest);
        const reservationResult = (row: Reservation) => ({
          reservationId: id, granted: row.status === 'active' && row.expiresAt > now().toISOString()
        });
        const existing = await findReservation(id);
        if (existing) {
          return { result: reservationResult(existing) };
        }
        const limit = await readUsageLimit(storedScope.billingAccountId, storedScope.resource, scope.resource);
        if (limit === undefined) {
          throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'resource must resolve to a configured usage scope' });
        }
        if (expiresAt <= now().toISOString()) {
          throw reservationConflict('Usage reservation expired before it could be admitted');
        }
        const granted = limit !== null && await hasRoom(storedScope, current, reserved, amount, limit);
        if (granted) {
          addUsage(current + reserved, amount);
        }
        const reservation: Reservation = { ...storedScope, id, amount, status: granted ? 'active' : 'denied', expiresAt };
        return {
          result: { reservationId: id, granted },
          change: {
            write: granted ? { kind: 'admit', reservation, requestedResource: scope.resource } : { kind: 'reserve', reservation },
            async recover() {
              const settled = await findReservation(id);
              return settled ? { result: reservationResult(settled) } : undefined;
            }
          }
        };
      }, true);
    },
    async commit(id: string, amount?: number) {
      if (amount !== undefined) {
        assertUsageUnits(amount);
      }
      await finishReservation(await lookupReservation(id), id, 'commit', amount);
    },
    async release(id: string) {
      await finishReservation(await lookupReservation(id), id, 'release');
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
      await changeMeter(scope, async (current, reserved, storedScope) => {
        const id = scopedId('ulg', storedScope, digest);
        const recover = async () => await db.findOne({ model: 'usageLedger', where: [eq('id', id)], namespace })
          ? { result: undefined } : undefined;
        if (await recover()) {
          return { result: undefined };
        }
        addUsage(current + reserved, amount);
        const nextCurrent = addUsage(current, amount);
        return {
          result: undefined,
          change: {
            current: nextCurrent,
            write: { kind: 'record', ledger: { ...storedScope, id, amount, idempotencyKey, createdAt: now().toISOString() } },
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
      }), settle, beforeWrite);
      const unexpired = await sweep((page) => findExpired(undefined, page), expire, beforeWrite);
      const failure = unsettled ?? unexpired;
      if (failure) {
        throw failure.error;
      }
    }
  };
}
