import type { Adapter, WhereClause } from '@superfunctions/db';
import type { PlugFnSyncCheckpoint } from '../../types/runtime.js';

class CheckpointInsertFailure extends Error {
  constructor(readonly lookup: { model: string; where: WhereClause[] }, cause: unknown) {
    super('Sync checkpoint insert failed', { cause });
  }
}

export async function writeSyncCheckpoint(database: Pick<Adapter, 'findOne' | 'update' | 'create'>, model: string, row: PlugFnSyncCheckpoint) {
  const { connectionId, resource, provider, checkpoint, updatedAt } = row;
  const where: WhereClause[] = [
    { field: 'connectionId', operator: 'eq', value: connectionId },
    { field: 'resource', operator: 'eq', value: resource },
  ];
  const lookup = { model, where };
  // A write against an absent key can acquire a gap lock on MySQL.
  if (await database.findOne({ ...lookup, select: ['id'] })) {
    return database.update<PlugFnSyncCheckpoint>({ ...lookup, data: { provider, checkpoint, updatedAt } });
  }
  try {
    return await database.create<PlugFnSyncCheckpoint>({ model, data: { ...row } });
  } catch (error) {
    throw new CheckpointInsertFailure(lookup, error);
  }
}

export async function retrySyncCheckpointInsert<T>(database: Adapter, write: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (!(error instanceof CheckpointInsertFailure)) throw error;
      // After rollback, retry only if a concurrent insert supplied the missing row.
      if (attempt > 0 || !await database.findOne(error.lookup)) throw error.cause;
    }
  }
}
