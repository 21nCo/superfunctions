import type { Adapter, WhereClause } from '@superfunctions/db';
import { isAdapterNotFoundError } from './errors.js';

export async function updateGuardedRow<T extends { id: string; status: string; claimToken?: string }>(
  database: Pick<Adapter, 'capabilities' | 'findOne' | 'update' | 'updateMany'>,
  write: { model: string; where: WhereClause[]; data: Record<string, unknown> },
  claimId?: string
): Promise<T | null> {
  const operations = database.capabilities?.operations;
  const { model, where, data } = write;
  const clearsClaim = Object.hasOwn(data, 'claimToken') && data.claimToken == null;
  const comparable = (value: unknown) => value instanceof Date ? value.getTime() : value;
  const changesGuard = where.some(({ field, operator, value }) =>
    (field === 'claimToken' && clearsClaim) ||
    (data[field] !== undefined && (operator !== 'eq' || comparable(data[field]) !== comparable(value))));
  if (operations?.returning === false && operations.batch !== false && changesGuard) {
    if (claimId !== undefined) {
      const count = await database.updateMany(write);
      if (!Number.isFinite(count) || count <= 0) return null;
      const row = await database.findOne<T>({ model, where: [{ field: 'id', operator: 'eq', value: claimId }] });
      return row?.id === claimId && row.status === 'running' && row.claimToken === data.claimToken ? row : null;
    }

    const patch = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
    if (clearsClaim) patch.claimToken = null;
    const before = await database.findOne<T>({ model, where });
    if (!before) return null;
    const count = await database.updateMany({ model, where, data: patch });
    // Fields left untouched may reflect the read just before the settlement.
    return Number.isFinite(count) && count > 0 ? { ...before, ...patch } : null;
  }
  try {
    return await database.update<T>(write);
  } catch (error) {
    if (isAdapterNotFoundError(error)) return null;
    throw error;
  }
}
