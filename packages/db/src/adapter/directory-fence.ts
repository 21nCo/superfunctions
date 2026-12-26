import type {
  FencedIndexedDirectoryMutation,
  FencedIndexedDirectoryResult,
  IndexedDirectoryRecord,
  IndexedDirectoryWriteStamp,
} from './types.js';

export interface DirectoryFence extends IndexedDirectoryWriteStamp {
  scope: string;
  /** Index entries from before the fence may remain. The next delete finds and removes them. */
  legacyIndexes?: true;
}

/**
 * Copy and check a mutation, reading each caller-owned property once. Adapters
 * call this before their first await and use only the copy, so a later change to
 * the caller's object cannot reach storage unchecked.
 */
export function snapshotMutation(
  input: FencedIndexedDirectoryMutation,
): { mutation: FencedIndexedDirectoryMutation; fence: DirectoryFence } {
  const { key, scope, stamp: suppliedStamp, record: suppliedRecord, newKey } = input;
  const stamp = { generation: suppliedStamp?.generation, order: suppliedStamp?.order };
  const record = suppliedRecord === null ? null : snapshotRecord(suppliedRecord);
  if (typeof key !== 'string' || !key || typeof scope !== 'string' || !scope) {
    throw new TypeError('Fenced directory mutations require a key and an ownership scope');
  }
  if (!Number.isSafeInteger(stamp.generation) || stamp.generation < 0
    || !Number.isSafeInteger(stamp.order) || stamp.order < 0) {
    throw new TypeError('Directory generation and order must be non-negative safe integers');
  }
  if (record !== null && (record.key !== key || typeof record.value !== 'string')) {
    throw new TypeError('The directory record must use the fenced storage key and a string value');
  }
  if (record?.ttlSeconds !== undefined && typeof record.ttlSeconds !== 'number') {
    throw new TypeError('The directory record TTL must be a number');
  }
  if (Object.values(record?.indexes ?? {}).some((value) =>
    value != null && [value].flat().some((entry) => typeof entry !== 'string'))) {
    throw new TypeError('Directory index values must be strings or lists of strings');
  }
  if (newKey !== undefined && typeof newKey !== 'boolean') {
    throw new TypeError('The directory newKey option must be a boolean');
  }
  return { mutation: { key, scope, stamp, record, newKey }, fence: { scope, ...stamp } };
}

function snapshotRecord(record: IndexedDirectoryRecord | undefined): IndexedDirectoryRecord {
  const { key, value, indexes, ttlSeconds } = record ?? {} as IndexedDirectoryRecord;
  return {
    key,
    value,
    ...(indexes ? {
      indexes: Object.fromEntries(Object.entries(indexes).map(([name, entry]) => [name, Array.isArray(entry) ? [...entry] : entry])),
    } : {}),
    ...(ttlSeconds == null ? {} : { ttlSeconds }),
  };
}

/**
 * Finding index entries from before the fence costs a search of the store, so
 * upserts defer it and a delete, which must leave no entries, performs it once.
 */
export function legacyIndexPlan(
  current: DirectoryFence | undefined,
  input: FencedIndexedDirectoryMutation,
  hasRecord: boolean,
): { discover: boolean; deferred: Pick<DirectoryFence, 'legacyIndexes'> } {
  const possible = current ? current.legacyIndexes === true : hasRecord || !input.newKey;
  const discover = possible && input.record === null;
  return { discover, deferred: possible && !discover ? { legacyIndexes: true } : {} };
}

export function directoryFenceDecision(
  current: DirectoryFence | undefined,
  next: DirectoryFence,
): Exclude<FencedIndexedDirectoryResult, 'applied'> | undefined {
  if (!current) return undefined;
  if (
    current.scope !== next.scope
    || current.generation > next.generation
    || (current.generation === next.generation && current.order > next.order)
  ) return 'stale';
  if (current.generation === next.generation && current.order === next.order) return 'replayed';
  return undefined;
}
