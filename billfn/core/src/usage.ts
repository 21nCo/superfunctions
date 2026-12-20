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
};

type ReservationStatus = 'active' | 'denied' | 'committed' | 'released' | 'expired';
type Reservation = UsageScope & {
  id: string;
  amount: number;
  status: ReservationStatus;
  expiresAt: string;
};

type UsageWrite =
  | { kind: 'reserve'; reservation: Reservation }
  | { kind: 'finish'; reservationId: string; status: 'committed' | 'released' | 'expired'; ledger?: BillFnUsageLedgerEntry }
  | { kind: 'record'; ledger: BillFnUsageLedgerEntry };

export type StoredUsageMeter = BillFnUsageMeter & {
  usageRevision?: string | null;
  pendingUsage?: UsageWrite | null;
};

const DEFAULT_RESERVATION_TTL_SECONDS = 15 * 60;
const CLEANUP_BATCH_SIZE = 100;
const MAX_METER_ATTEMPTS = 50;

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
  return limit < 0 || amount <= limit - current - reserved;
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

function reservationConflict(message: string) {
  return createBillFnError({ code: 'BILLFN_CONFLICT', message });
}

function addUsage(total: number, amount: number) {
  const next = total + amount;
  if (!Number.isFinite(next) || (amount > 0 && next === total)) {
    throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'amount cannot be represented in the usage total' });
  }
  return next;
}

export function createUsageStorage({ db, namespace, now, isDuplicateRecordError }: UsageDeps) {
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

  // D1 has no interactive transaction. The meter CAS publishes the new totals
  // and the exact writes needed to complete them together. Readers and writers
  // finish that marker before using the meter, even after a process restart.
  // Projection inserts use stable IDs, and a reservation can leave active only once.
  async function settle(meter: StoredUsageMeter) {
    const write = meter.pendingUsage;
    if (!write) {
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
      where: [eq('id', meter.id), eq('usageRevision', meter.usageRevision ?? null)],
      data: { pendingUsage: null },
      namespace
    });
  }

  async function readSettled(scope: UsageScope): Promise<StoredUsageMeter | null> {
    for (let attempt = 0; attempt < MAX_METER_ATTEMPTS; attempt += 1) {
      const meter = await db.findOne<StoredUsageMeter>({ model: 'usageMeters', where: scopeWhere(scope), namespace });
      if (!meter?.pendingUsage) {
        return meter;
      }
      await settle(meter);
    }
    throw reservationConflict('Unable to read a settled usage meter after multiple retries');
  }

  type Change = { write: UsageWrite; current?: number; reserved?: number };
  type Decision<T> = { result: T; change?: Change };
  async function changeMeter<T>(
    scope: UsageScope,
    decide: (current: number, reserved: number) => Promise<Decision<T>>
  ): Promise<T> {
    for (let attempt = 0; attempt < MAX_METER_ATTEMPTS; attempt += 1) {
      const existing = await readSettled(scope);
      const current = existing?.current ?? 0;
      const reserved = existing?.reserved ?? 0;
      const { result, change } = await decide(current, reserved);
      if (!change) {
        return result;
      }
      const fields = {
        current: change.current ?? current,
        reserved: change.reserved ?? reserved,
        updatedAt: now().toISOString(),
        usageRevision: randomUUID(),
        pendingUsage: change.write
      };
      const id = existing?.id ?? `${scope.billingAccountId}:${scope.resource}`;
      if (existing) {
        const affected = await db.updateMany({
          model: 'usageMeters',
          where: [eq('id', id), eq('current', current), eq('usageRevision', existing.usageRevision ?? null)],
          data: fields,
          namespace
        });
        if (affected !== 1) {
          continue;
        }
      } else {
        try {
          await db.create({ model: 'usageMeters', data: { ...scope, id, ...fields }, namespace });
        } catch (error) {
          if (isDuplicateRecordError(error)) {
            continue;
          }
          throw error;
        }
      }
      await settle({ ...scope, id, ...fields });
      return result;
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
          write: { kind: 'finish', reservationId: id, status, ledger }
        }
      };
    });
  }

  async function expire(scope?: UsageScope, beforeWrite?: () => Promise<void>) {
    const expired = await db.findMany<Reservation>({
      model: 'usageReservations',
      where: [
        ...(scope ? scopeWhere(scope) : []),
        eq('status', 'active'),
        { field: 'expiresAt', operator: 'lte', value: now().toISOString() }
      ],
      orderBy: [{ field: 'expiresAt', direction: 'asc' }],
      limit: scope ? undefined : CLEANUP_BATCH_SIZE,
      namespace
    });
    for (const { billingAccountId, resource, id } of expired) {
      await beforeWrite?.();
      await finishReservation({ billingAccountId, resource }, id, 'expire');
    }
  }

  async function get(scope: UsageScope) {
    const meter = await readSettled(scope);
    if (!meter) {
      return meter;
    }
    await expire(scope);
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
    readSettled,
    get,
    async reserve(scope: UsageScope, amount: number, key: string, limit: number | null, ttlSeconds = DEFAULT_RESERVATION_TTL_SECONDS) {
      const id = scopedId('usr', scope, keyDigest(key));
      const expiresAt = reservationExpiry(now(), ttlSeconds);
      await get(scope);
      return changeMeter(scope, async (current, reserved) => {
        const existing = await findReservation(id);
        const timestamp = now();
        if (existing) {
          return { result: { reservationId: id, granted: existing.status === 'active' && existing.expiresAt > timestamp.toISOString() } };
        }
        if (expiresAt <= timestamp.toISOString()) {
          throw reservationConflict('Usage reservation expired before it could be admitted');
        }
        const granted = limit !== null && usageFits(current, reserved, amount, limit);
        const nextReserved = granted ? addUsage(reserved, amount) : reserved;
        return {
          result: { reservationId: id, granted },
          change: {
            reserved: nextReserved,
            write: { kind: 'reserve', reservation: { ...scope, id, amount, status: granted ? 'active' : 'denied', expiresAt } }
          }
        };
      });
    },
    async commit(id: string, amount?: number) {
      if (amount !== undefined) {
        assertNonNegativeFiniteAmount(amount, 'amount');
      }
      await finishReservation(await lookupReservation(id), id, 'commit', amount);
    },
    async release(id: string) {
      await finishReservation(await lookupReservation(id), id, 'release');
    },
    async record(scope: UsageScope, amount: number, key?: string) {
      const idempotencyKey = key === undefined ? undefined : keyDigest(key);
      if (amount === 0 && !idempotencyKey) {
        return;
      }
      const id = idempotencyKey ? scopedId('ulg', scope, idempotencyKey) : `ulg_${randomUUID()}`;
      await changeMeter(scope, async (current) => {
        if (idempotencyKey && await db.findOne({ model: 'usageLedger', where: [eq('id', id)], namespace })) {
          return { result: undefined };
        }
        const nextCurrent = addUsage(current, amount);
        return {
          result: undefined,
          change: {
            current: nextCurrent,
            write: { kind: 'record', ledger: { ...scope, id, amount, idempotencyKey, createdAt: now().toISOString() } }
          }
        };
      });
    },
    async cleanup(beforeWrite?: () => Promise<void>) {
      const pending = await db.findMany<StoredUsageMeter>({
        model: 'usageMeters',
        where: [{ field: 'pendingUsage', operator: 'ne', value: null }],
        limit: CLEANUP_BATCH_SIZE,
        namespace
      });
      for (const meter of pending) {
        await beforeWrite?.();
        await settle(meter);
      }
      await expire(undefined, beforeWrite);
    }
  };
}
