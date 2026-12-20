import type {
  FencedIndexedDirectoryMutation,
  FencedIndexedDirectoryResult,
  IndexedDirectoryWriteStamp,
} from './types.js';

export interface DirectoryFence extends IndexedDirectoryWriteStamp {
  scope: string;
}

export function directoryFence(input: FencedIndexedDirectoryMutation): DirectoryFence {
  const { key, scope, stamp, record } = input;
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
  return { scope, generation: stamp.generation, order: stamp.order };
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
