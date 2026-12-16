import { OfflineQueue, type OfflineQueueHoldResult, type OfflineQueueOptions, type OfflineQueuePartition, type OfflineQueueUploader } from '../../offline/queue.js';
import { ChannelBus, MemoryDirectory, type MemoryFile, SharedLockManager, createStorage } from './queue-tabs.js';

export { ChannelBus, MemoryDirectory, MemoryFile, SharedLockManager, createStorage, deferred, quotaExceeded } from './queue-tabs.js';

export const ALICE: OfflineQueuePartition = { serviceId: 'svc-notes', principal: { kind: 'user', principalId: 'user-alice' } };
export const BOB: OfflineQueuePartition = { serviceId: 'svc-notes', principal: { kind: 'user', principalId: 'user-bob' } };
export const FILE_ID = 'file_00000000entry01';

/** A deterministic uploader: records every call and returns ver_<n>. */
export function recordingUploader() {
  const calls: Array<{ fileId: string; idempotencyKey: string; body: string }> = [];
  const uploader: OfflineQueueUploader & { calls: typeof calls } = {
    calls,
    async upload(input) {
      calls.push({ fileId: input.fileId, idempotencyKey: input.idempotencyKey, body: await input.file.text() });
      return { fileId: input.fileId, versionId: `ver_${calls.length}` };
    },
  };
  return uploader;
}

export async function stage(queue: OfflineQueue, body = 'v1', extra: Record<string, unknown> = {}) {
  const result = await queue.stage({ policy: 'p', file: new Blob([body], { type: 'text/plain' }), fileName: 'a.txt', fileId: FILE_ID, ...extra });
  if (result.status !== 'staged') throw new Error(`stage refused: ${JSON.stringify(result)}`);
  return result;
}

export function heldId(result: OfflineQueueHoldResult): string {
  if (result.status !== 'held') throw new Error(`hold refused: ${JSON.stringify(result)}`);
  return result.holdId;
}

export function readFramedFixture<T>(file: MemoryFile): T {
  const text = new TextDecoder().decode(file.content);
  const separator = text.indexOf('\n');
  if (separator < 0) throw new Error(`missing record frame in ${file.path}`);
  return JSON.parse(text.slice(separator + 1)) as T;
}

/** The journal file of an entry, found by the entryId it records. */
function journalOf(root: MemoryDirectory, entryId: string): MemoryFile {
  const walk = (dir: MemoryDirectory): MemoryFile | undefined => {
    for (const [name, entry] of dir.entries) {
      if (entry instanceof MemoryDirectory) {
        const found = walk(entry);
        if (found) return found;
      } else if (name === 'journal.json') {
        try {
          if (readFramedFixture<{ entryId: string }>(entry).entryId === entryId) return entry;
        } catch {
          // An unreadable journal names no entry.
        }
      }
    }
    return undefined;
  };
  const found = walk(root);
  if (!found) throw new Error(`no journal for ${entryId}`);
  return found;
}

export async function writeCommitted(dir: MemoryDirectory, name: string, text: string): Promise<void> {
  const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await writable.write(text);
  await writable.close();
}

async function partitionDir(root: MemoryDirectory): Promise<MemoryDirectory> {
  const layout = await (await root.getDirectoryHandle('filefn-offline-queue')).getDirectoryHandle('v1');
  return layout.entries.values().next().value as MemoryDirectory;
}

interface QueueTabs {
  storage: ReturnType<typeof createStorage>;
  locks: SharedLockManager;
  open(options: OfflineQueueOptions): OfflineQueue;
  tab(name: string, overrides?: Partial<OfflineQueueOptions>): OfflineQueue;
  journalOf(entryId: string): MemoryFile;
  partitionDir(): Promise<MemoryDirectory>;
  dataFiles(): string[];
  dispose(): void;
}

export function createQueueTabs(): QueueTabs {
  const storage = createStorage();
  const locks = new SharedLockManager();
  const bus = new ChannelBus();
  const opened: OfflineQueue[] = [];

  function open(options: OfflineQueueOptions): OfflineQueue {
    const queue = new OfflineQueue(options);
    opened.push(queue);
    return queue;
  }

  function tab(name: string, overrides: Partial<OfflineQueueOptions> = {}): OfflineQueue {
    return open({
      partition: ALICE,
      uploader: recordingUploader(),
      coordinator: locks.forTab(name),
      getRoot: async () => storage.root,
      currentPrincipal: () => (overrides.partition ?? ALICE).principal,
      channel: bus.channel,
      ...overrides,
    });
  }

  return {
    storage,
    locks,
    open,
    tab,
    journalOf: (entryId: string) => journalOf(storage.root, entryId),
    partitionDir: () => partitionDir(storage.root),
    dataFiles: () => storage.root.files().filter((path) => path.endsWith('.bin')),
    dispose: () => {
      for (const queue of opened.splice(0)) queue.dispose();
    },
  };
}

/**
 * What a FileFn 0.8+ server adds to an offline replay's `upload/init` (one
 * carrying `x-filefn-replay-scope`) whose caller is the pinned account: the
 * caller's scope, which is the pinned one. Pass `scope` for a caller acting
 * for another account.
 */
export function replayScopeOf(init: RequestInit | undefined, scope?: string): { replayScope?: string } {
  const pinned = new Headers(init?.headers).get('x-filefn-replay-scope');
  return pinned === null ? {} : { replayScope: scope ?? pinned };
}
