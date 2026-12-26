import type {
  FencedIndexedDirectoryMutation,
  FencedIndexedDirectoryResult,
  IndexedDirectoryWriteStamp,
} from './types.js';

export interface DirectoryFence extends IndexedDirectoryWriteStamp {
  scope: string;
  /** Index entries from before the fence may remain. The next delete finds and removes them. */
  legacyIndexes?: true;
}

export function directoryFence(input: FencedIndexedDirectoryMutation): DirectoryFence {
  const { key, scope, stamp, record, newKey } = input;
  if (typeof key !== 'string' || !key || typeof scope !== 'string' || !scope) {
    throw new TypeError('Fenced directory mutations require a key and an ownership scope');
  }
  if (!stamp || !Number.isSafeInteger(stamp.generation) || stamp.generation < 0
    || !Number.isSafeInteger(stamp.order) || stamp.order < 0) {
    throw new TypeError('Directory generation and order must be non-negative safe integers');
  }
  if (record !== null && (record?.key !== key || typeof record.value !== 'string')) {
    throw new TypeError('The directory record must use the fenced storage key and a string value');
  }
  if (newKey !== undefined && typeof newKey !== 'boolean') {
    throw new TypeError('The directory newKey option must be a boolean');
  }
  return { scope, generation: stamp.generation, order: stamp.order };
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
