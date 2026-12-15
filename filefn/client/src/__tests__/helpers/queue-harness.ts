import * as entries from '../../offline/queue-entries.js';
import * as lifecycle from '../../offline/queue-lifecycle.js';
import * as storage from '../../offline/queue-storage.js';
import * as migration from '../../offline/queue-migration.js';
import * as replay from '../../offline/queue-replay.js';
import type { QueueContext } from '../../offline/queue-context.js';
import type { OfflineQueuePrincipal, OfflineQueueUploader } from '../../offline/queue-contract.js';
import { normalizeOfflineQueuePartition, partitionIdentity } from '../../offline/queue-support.js';
import { MemFs, lockManager } from './queue-memfs.js';

export const ALICE: OfflineQueuePrincipal = { kind: 'user', principalId: 'test-alice', tenantId: 'test-tenant' };
export const BOB: OfflineQueuePrincipal = { kind: 'user', principalId: 'test-bob', tenantId: 'test-tenant' };
export const QUEUE_ROOT = 'test-queue';
export const LEGACY_ROOT = 'test-legacy';

/** A queue whose staging, lifecycle, storage, migration and replay functions are all the real ones, over an in-memory file system. */
export function makeRealQueue({
  fs = new MemFs(),
  retentionMs = 1e9,
  uploader,
  maxUploadAttempts = 3,
}: { fs?: MemFs; retentionMs?: number; uploader?: OfflineQueueUploader; maxUploadAttempts?: number } = {}) {
  let principal = ALICE;
  const partition = normalizeOfflineQueuePartition({ serviceId: 'test-file-service', principal: ALICE });
  const queue = {
    ...entries,
    ...lifecycle,
    ...storage,
    ...migration,
    ...replay,
    options: { currentPrincipal: async () => principal, ...(uploader ? { uploader } : {}) },
    partition,
    identity: partitionIdentity(partition),
    instanceId: 'test-instance',
    rootDirName: QUEUE_ROOT,
    legacyRootDirName: LEGACY_ROOT,
    coordinator: lockManager(),
    getRoot: async () => fs.root,
    limits: { maxEntries: 1000, maxBytes: 1 << 20 },
    terminalRetentionMs: retentionMs,
    maxUploadAttempts,
    observeIntervalMs: 0,
    observeTimer: undefined,
    lifetime: new AbortController(),
    entryControllers: new Map(),
    stepAdmissions: new WeakMap(),
    waiters: new Map(),
    listeners: new Set(),
    workListeners: new Set(),
    disposeListeners: new Set(),
    txFence: undefined,
    txRevision: undefined,
    seenRevision: undefined,
    objectUrls: new Map(),
    applied: new Map(),
    partitionIdPromise: undefined,
    channelPromise: undefined,
    posting: Promise.resolve(),
    disposed: false,
    capabilities: () => ({ durable: true }),
    workChannel: async () => undefined,
  } as unknown as QueueContext;
  return { fs, queue, switchTo: (next: OfflineQueuePrincipal) => (principal = next) };
}
