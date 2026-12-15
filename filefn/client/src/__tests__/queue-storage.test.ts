import { describe, expect, it } from 'vitest';
import * as entries from '../offline/queue-entries.js';
import * as lifecycle from '../offline/queue-lifecycle.js';
import * as storage from '../offline/queue-storage.js';
import * as migration from '../offline/queue-migration.js';
import type { QueueContext } from '../offline/queue-context.js';
import {
  OfflineQueueError,
  type OfflineQueuePrincipal,
} from '../offline/queue-contract.js';
import {
  frameRecord,
  JOURNAL_FILE,
  MAX_TOMBSTONES,
  normalizeOfflineQueuePartition,
  PARTITION_META_FILE,
  partitionIdentity,
  REVISION_MARK_PREFIX,
  STALE,
  type PartitionMeta,
} from '../offline/queue-support.js';
import { OPFSStore } from '../offline/opfs-store.js';
import { MemFs, lockManager } from './helpers/queue-memfs.js';

const quota = () => Object.assign(new Error('test-quota'), { name: 'QuotaExceededError' });

const ALICE: OfflineQueuePrincipal = { kind: 'user', principalId: 'test-alice', tenantId: 'test-tenant' };
const QUEUE_ROOT = 'test-queue';
const LEGACY_ROOT = 'test-legacy';
const FILE_ID = 'file_testlegacy0001';

/** A queue whose staging, lifecycle, storage and migration functions are all the real ones. */
function makeQueue(fs = new MemFs(), retentionMs = 1e9) {
  let principal = ALICE;
  const partition = normalizeOfflineQueuePartition({ serviceId: 'test-file-service', principal: ALICE });
  const coordinator = lockManager();
  const queue = {
    ...entries,
    ...lifecycle,
    ...storage,
    ...migration,
    options: { currentPrincipal: async () => principal },
    partition,
    identity: partitionIdentity(partition),
    instanceId: 'test-instance',
    rootDirName: QUEUE_ROOT,
    legacyRootDirName: LEGACY_ROOT,
    coordinator,
    getRoot: async () => fs.root,
    limits: { maxEntries: 1000, maxBytes: 1 << 20 },
    terminalRetentionMs: retentionMs,
    maxUploadAttempts: 3,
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

const part = (fs: MemFs) => [...fs.root.dirs.get(QUEUE_ROOT)!.dirs.get('v1')!.dirs.values()][0]!;
const entryDirOf = async (fs: MemFs, queue: QueueContext, entryId: string) => part(fs).dirs.get(await queue.entryKey(entryId));
const queuedFiles = (fs: MemFs) =>
  [...part(fs).dirs.values()].flatMap((dir) => [...dir.files.keys()].filter((name) => name.endsWith('.bin')));
const rawMeta = (fs: MemFs) => {
  const raw = part(fs).files.get(PARTITION_META_FILE);
  return raw ? (JSON.parse(new TextDecoder().decode(raw).slice(65)) as PartitionMeta) : undefined;
};
const isMetaWrite = (op: string) => op.startsWith('write ') && op.endsWith(`/${PARTITION_META_FILE}`);
const isMark = (op: string) => op.startsWith('create ') && op.includes(`/${REVISION_MARK_PREFIX}`);

async function stageOne(queue: QueueContext, entryId: string, content = 'abc') {
  const result = await queue.stage({ policy: 'default', file: new Blob([content]), entryId, fileName: 'test.txt', mimeType: 'text/plain' });
  if (result.status !== 'staged') throw new Error(`not staged: ${JSON.stringify(result)}`);
  return result.entry;
}

/** Marks the current generation published, as replay would. */
async function publish(queue: QueueContext, entryId: string) {
  await queue.transact(async (root) => {
    const { dir, record } = await queue.requireRecord(root, entryId);
    const cur = record.current;
    Object.assign(cur, { phase: 'published', upload: { fileId: cur.fileId, versionId: 'test-version' }, verification: { verified: true, byHook: false }, publication: {} });
    await queue.writeRecord(dir, record);
  });
}

async function writeLegacy(fs: MemFs, uploadSessionId: string) {
  const store = new OPFSStore({ rootDir: LEGACY_ROOT, getRoot: async () => fs.root as never });
  await store.stagePendingUpload({
    uploadSessionId,
    fileId: FILE_ID,
    policy: 'default',
    idempotencyKey: 'test-legacy-key-0001',
    fileName: 'legacy.txt',
    size: 6,
    mimeType: 'text/plain',
    fileData: new TextEncoder().encode('legacy').buffer as ArrayBuffer,
    createdAt: '2026-01-01T00:00:00.000Z',
    retryCount: 0,
  });
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('offline queue storage regressions', () => {
  it('offline-migrated-entry-cancel-stranded-under-quota: frees a migrated entry cancelled out of storage and never admits its upload again', async () => {
    const { fs, queue } = makeQueue();
    const id = 'offline_1731000000000_legacy001';
    await writeLegacy(fs, id);
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toMatchObject({ status: 'staged', entry: { entryId: FILE_ID } });
    expect(queuedFiles(fs)).toHaveLength(1);
    // The disk refuses every metadata write while the staged bytes are there.
    fs.fault = (op) => {
      if (isMetaWrite(op) && queuedFiles(fs).length > 0) throw quota();
    };
    expect(await queue.cancel(FILE_ID)).toBe(true);
    fs.fault = undefined;
    expect(queuedFiles(fs)).toEqual([]);
    expect(await queue.list()).toEqual([]);
    expect(rawMeta(fs)?.action).toBeUndefined();
    expect(rawMeta(fs)?.migrated).toHaveLength(1);
    // The same legacy upload written again is not admitted a second time.
    await writeLegacy(fs, id);
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toEqual({ status: 'refused', reason: 'already-migrated' });
    expect(await queue.list()).toEqual([]);
  });

  it('offline-migrated-entry-cancel-stranded-under-quota: a cancellation recorded while every metadata write fails is finished later, with nothing pending', async () => {
    const { fs, queue } = makeQueue();
    const id = 'offline_1731000000000_legacy002';
    await writeLegacy(fs, id);
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toMatchObject({ status: 'staged' });
    fs.fault = (op) => {
      if (isMetaWrite(op)) throw quota();
    };
    expect(await queue.cancel(FILE_ID)).toBe(true);
    // Its bytes are freed and it reads as absent, while its journal keeps the migration source.
    expect(queuedFiles(fs)).toEqual([]);
    expect(await queue.list()).toEqual([]);
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toEqual({ status: 'refused', reason: 'already-migrated' });
    fs.fault = undefined;
    // Once there is room, reclamation finishes it under a remove action and keeps the source recorded.
    await queue.reclaim();
    expect(part(fs).dirs.size).toBe(0);
    expect(rawMeta(fs)).toMatchObject({ migrated: [expect.any(String)] });
    expect(rawMeta(fs)?.action).toBeUndefined();
    await writeLegacy(fs, id);
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toEqual({ status: 'refused', reason: 'already-migrated' });
    expect(await queue.list()).toEqual([]);
  });

  it('offline-published-tombstone-evicted-reports-cancelled: a waiter of a removed publication reads it published after terminal history overflows', async () => {
    const { queue } = makeQueue();
    const first = await stageOne(queue, 'test-entry-first');
    await publish(queue, 'test-entry-first');
    expect(await queue.cancel('test-entry-first')).toBe(true);
    // More publications are removed within the retention than the history used to keep.
    for (let i = 0; i <= MAX_TOMBSTONES; i++) {
      const entryId = `test-entry-${i}`;
      await stageOne(queue, entryId);
      await publish(queue, entryId);
      expect(await queue.cancel(entryId)).toBe(true);
    }
    const settled = queue.whenSettled('test-entry-first', first.generation);
    await expect(settled).resolves.toMatchObject({ entryId: 'test-entry-first', generation: first.generation, phase: 'published' });
  });

  it('drops tombstones past the terminal retention', async () => {
    const { fs, queue } = makeQueue(new MemFs(), 0);
    await stageOne(queue, 'test-entry-a');
    await publish(queue, 'test-entry-a');
    expect(await queue.cancel('test-entry-a')).toBe(true);
    await stageOne(queue, 'test-entry-b');
    await publish(queue, 'test-entry-b');
    expect(await queue.cancel('test-entry-b')).toBe(true);
    expect(rawMeta(fs)?.tombstones.map((t) => t.entryId)).toEqual(['test-entry-b']);
  });
});

describe('preview ordering under quota', () => {
  it('commits the ordering token before visible bytes disappear when the meta write and the revision bump both fail', async () => {
    const { fs, queue } = makeQueue();
    const entry = await stageOne(queue, 'test-entry');
    const held = await queue.readPendingDescriptor(entry.fileId);
    expect(held.found).not.toBeNull();
    const marksAtRemoval: number[] = [];
    fs.fault = (op) => {
      if (isMetaWrite(op)) throw quota();
      if (op.startsWith('rm ') && op.endsWith('.bin'))
        marksAtRemoval.push([...part(fs).files.keys()].filter((name) => name.startsWith(REVISION_MARK_PREFIX)).length);
    };
    expect(await queue.cancel('test-entry')).toBe(true);
    fs.fault = undefined;
    expect(marksAtRemoval).toEqual([1]);
    expect(queue.deliverPendingDescriptor(held)).toBe(STALE);
  });

  it('removes nothing when not even a revision mark can be created', async () => {
    const { fs, queue } = makeQueue();
    await stageOne(queue, 'test-entry');
    await publish(queue, 'test-entry');
    fs.fault = (op) => {
      if (isMetaWrite(op) || isMark(op)) throw quota();
    };
    // A published generation's bytes go first on a full disk: not before its ordering token.
    await expect(queue.cancel('test-entry')).rejects.toMatchObject({ name: 'QuotaExceededError' });
    fs.fault = undefined;
    expect(queuedFiles(fs)).toEqual(['g1.bin']);
    expect(await queue.get('test-entry')).toMatchObject({ phase: 'published' });
  });
});

describe('pending actions are resolved when a transaction starts', () => {
  it('publishes a staging whose journal committed before its create action cleared', async () => {
    const { fs, queue } = makeQueue();
    let metaWrites = 0;
    fs.fault = (op) => {
      // The reservation commits; the write clearing the create action crashes.
      if (isMetaWrite(op) && ++metaWrites === 2) throw new Error('test-crash');
    };
    await expect(stageOne(queue, 'test-entry')).rejects.toMatchObject({ details: { reason: 'unfinished', generation: 1 } });
    fs.fault = undefined;
    expect(rawMeta(fs)?.action).toMatchObject({ kind: 'create', generation: 1 });
    expect(await queue.list()).toMatchObject([{ entryId: 'test-entry', generation: 1, phase: 'staged' }]);
    expect(rawMeta(fs)?.action).toBeUndefined();
  });

  it('retires the published generation a recovered replacement replaced', async () => {
    const { fs, queue } = makeQueue();
    const old = await stageOne(queue, 'test-entry', 'old');
    await publish(queue, 'test-entry');
    let metaWrites = 0;
    fs.fault = (op) => {
      if (isMetaWrite(op) && ++metaWrites === 2) throw new Error('test-crash');
    };
    await expect(stageOne(queue, 'test-entry', 'new')).rejects.toMatchObject({ details: { reason: 'unfinished', generation: 2 } });
    fs.fault = undefined;
    expect(await queue.get('test-entry')).toMatchObject({ generation: 2, phase: 'staged' });
    expect(rawMeta(fs)?.tombstones).toMatchObject([{ entryId: 'test-entry', generation: old.generation }]);
    await expect(queue.whenSettled('test-entry', old.generation)).resolves.toMatchObject({ phase: 'published' });
  });

  it('rolls back a first staging whose journal never committed and keeps the reservation', async () => {
    const { fs, queue } = makeQueue();
    fs.fault = (op) => {
      if (op.startsWith('write ') && op.endsWith(`/${JOURNAL_FILE}`)) throw new Error('test-crash');
      // The rollback crashes too: the create action stays for recovery.
      if (op.startsWith('rm ')) throw new Error('test-crash');
    };
    await expect(stageOne(queue, 'test-entry')).rejects.toMatchObject({ details: { reason: 'unfinished', generation: 1 } });
    fs.fault = undefined;
    expect(rawMeta(fs)?.action).toMatchObject({ generation: 1 });
    expect(await queue.list()).toEqual([]);
    expect(part(fs).dirs.size).toBe(0);
    expect(rawMeta(fs)).toMatchObject({ lastGeneration: 1 });
    expect(rawMeta(fs)?.action).toBeUndefined();
    expect((await stageOne(queue, 'test-entry')).generation).toBe(2);
  });

  it('rolls back an uncommitted replacement and keeps the previous generation and its bytes', async () => {
    const { fs, queue } = makeQueue();
    await stageOne(queue, 'test-entry', 'old');
    fs.fault = (op) => {
      if (op.startsWith('write ') && op.endsWith(`/${JOURNAL_FILE}`)) throw new Error('test-crash');
      if (op.startsWith('rm ')) throw new Error('test-crash');
    };
    await expect(stageOne(queue, 'test-entry', 'new')).rejects.toMatchObject({ details: { reason: 'unfinished', generation: 2 } });
    fs.fault = undefined;
    expect(await queue.get('test-entry')).toMatchObject({ generation: 1, phase: 'staged' });
    const dir = (await entryDirOf(fs, queue, 'test-entry'))!;
    expect([...dir.files.keys()].sort()).toEqual(['g1.bin', JOURNAL_FILE]);
    expect(new TextDecoder().decode(dir.files.get('g1.bin'))).toBe('old');
    expect((await stageOne(queue, 'test-entry', 'next')).generation).toBe(3);
  });

  it('finishes a removal interrupted after its remove action committed', async () => {
    const { fs, queue } = makeQueue();
    const entry = await stageOne(queue, 'test-entry');
    await publish(queue, 'test-entry');
    fs.fault = (op) => {
      if (op.startsWith('rmdir ')) throw new Error('test-crash');
    };
    await expect(queue.cancel('test-entry')).rejects.toThrow('test-crash');
    fs.fault = undefined;
    expect(rawMeta(fs)?.action).toMatchObject({ kind: 'remove', generation: entry.generation });
    expect(await queue.list()).toEqual([]);
    expect(part(fs).dirs.size).toBe(0);
    expect(rawMeta(fs)?.action).toBeUndefined();
    await expect(queue.whenSettled('test-entry', entry.generation)).resolves.toMatchObject({ phase: 'published' });
  });

  it('an admission abort of an unfinished staging removes the generation recovery published', async () => {
    const { fs, queue } = makeQueue();
    const controller = new AbortController();
    let metaWrites = 0;
    fs.fault = (op) => {
      if (isMetaWrite(op) && ++metaWrites === 2) {
        controller.abort();
        throw new Error('test-crash');
      }
    };
    const result = await queue.stageAdmitted(
      { policy: 'default', file: new Blob(['abc']), entryId: 'test-entry', fileName: 'test.txt', mimeType: 'text/plain' },
      controller.signal,
    );
    fs.fault = undefined;
    expect(result).toEqual({ status: 'cancelled', entryId: 'test-entry', generation: 1 });
    await flush();
    expect(await queue.list()).toEqual([]);
    expect(rawMeta(fs)?.action).toBeUndefined();
  });

  it('rolls back a staging whose candidate bytes filled the disk before any metadata write', async () => {
    const { fs, queue } = makeQueue();
    await stageOne(queue, 'test-entry-a');
    // The candidate takes the last of the quota: the journal, the abort and every metadata write fail while it is there.
    const candidate = () => [...part(fs).dirs.values()].some((dir) => dir.files.has('g2.bin'));
    fs.fault = (op) => {
      if (candidate() && (isMetaWrite(op) || op.endsWith(`/${JOURNAL_FILE}`))) throw quota();
    };
    await expect(stageOne(queue, 'test-entry-b')).rejects.toMatchObject({ details: { reason: 'unfinished', generation: 2 } });
    expect(rawMeta(fs)?.action).toMatchObject({ kind: 'create', generation: 2 });
    // The next transaction frees the candidate first, then commits the rollback.
    expect(await queue.list()).toMatchObject([{ entryId: 'test-entry-a' }]);
    fs.fault = undefined;
    expect(rawMeta(fs)?.action).toBeUndefined();
    expect(queuedFiles(fs)).toEqual(['g1.bin']);
  });

  it('finishes a pending removal on a full disk by freeing its bytes before writing its tombstone', async () => {
    const { fs, queue } = makeQueue();
    const entry = await stageOne(queue, 'test-entry');
    await publish(queue, 'test-entry');
    // The remove action commits, then the process stops before the tombstone.
    const meta = rawMeta(fs)!;
    meta.action = { kind: 'remove', key: await queue.entryKey('test-entry'), entryId: 'test-entry', operationId: entry.operationId, generation: entry.generation };
    part(fs).files.set(PARTITION_META_FILE, new TextEncoder().encode(await frameRecord(meta)));
    fs.fault = (op) => {
      if (isMetaWrite(op) && queuedFiles(fs).length > 0) throw quota();
    };
    expect(await queue.list()).toEqual([]);
    fs.fault = undefined;
    expect(part(fs).dirs.size).toBe(0);
    expect(rawMeta(fs)?.action).toBeUndefined();
    await expect(queue.whenSettled('test-entry', entry.generation)).resolves.toMatchObject({ phase: 'published' });
  });

  it('finishes a pending removal with no bytes of its own on a full disk by freeing bytes no record needs', async () => {
    const { fs, queue } = makeQueue();
    const gone = await stageOne(queue, 'test-entry-gone');
    await publish(queue, 'test-entry-gone');
    (await entryDirOf(fs, queue, 'test-entry-gone'))!.files.delete('g1.bin'); // reclaimed earlier
    await stageOne(queue, 'test-entry-kept');
    await publish(queue, 'test-entry-kept');
    const meta = rawMeta(fs)!;
    meta.action = { kind: 'remove', key: await queue.entryKey('test-entry-gone'), entryId: 'test-entry-gone', operationId: gone.operationId, generation: gone.generation };
    part(fs).files.set(PARTITION_META_FILE, new TextEncoder().encode(await frameRecord(meta)));
    fs.fault = (op) => {
      if (isMetaWrite(op) && queuedFiles(fs).length > 0) throw quota();
    };
    expect(await queue.list()).toMatchObject([{ entryId: 'test-entry-kept', phase: 'published' }]);
    fs.fault = undefined;
    expect(rawMeta(fs)?.action).toBeUndefined();
    expect(rawMeta(fs)?.tombstones.map((t) => t.entryId)).toEqual(['test-entry-gone']);
    expect(queuedFiles(fs)).toEqual([]);
  });

  it('fails closed on unexpected files in a recovered entry and removes nothing', async () => {
    const { fs, queue } = makeQueue();
    await stageOne(queue, 'test-entry');
    const meta = rawMeta(fs)!;
    meta.action = { kind: 'create', key: await queue.entryKey('test-entry-new'), entryId: 'test-entry-new', operationId: 'op_test-new', generation: 2 };
    meta.lastGeneration = 2;
    part(fs).files.set(PARTITION_META_FILE, new TextEncoder().encode(await frameRecord(meta)));
    const dir = await part(fs).getDirectoryHandle(await queue.entryKey('test-entry-new'), { create: true });
    dir.files.set('test-unrelated.txt', new TextEncoder().encode('keep'));
    await expect(queue.list()).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect(dir.files.has('test-unrelated.txt')).toBe(true);
    expect(part(fs).dirs.has(await queue.entryKey('test-entry-new'))).toBe(true);
  });

  it('keeps the principal exemption with nothing to recover and never recovers without the principal', async () => {
    const { fs, queue, switchTo } = makeQueue();
    const entry = await stageOne(queue, 'test-entry');
    switchTo({ kind: 'user', principalId: 'test-bob', tenantId: 'test-tenant' });
    await expect(queue.transact(async () => 'withdrawn', { anyPrincipal: true })).resolves.toBe('withdrawn');
    const meta = rawMeta(fs)!;
    meta.action = { kind: 'remove', key: await queue.entryKey('test-entry'), entryId: 'test-entry', operationId: entry.operationId, generation: entry.generation };
    part(fs).files.set(PARTITION_META_FILE, new TextEncoder().encode(await frameRecord(meta)));
    await expect(queue.transact(async () => 'withdrawn', { anyPrincipal: true })).rejects.toMatchObject({ code: 'FILEFN_QUEUE_PRINCIPAL_MISMATCH' });
    expect(rawMeta(fs)?.action).toMatchObject({ kind: 'remove' });
    expect(queuedFiles(fs)).toEqual(['g1.bin']);
  });

  it('publishes a committed first staging on a full disk by freeing bytes no record needs', async () => {
    const { fs, queue } = makeQueue();
    await stageOne(queue, 'test-entry-old');
    await publish(queue, 'test-entry-old');
    let metaWrites = 0;
    fs.fault = (op) => {
      if (isMetaWrite(op) && ++metaWrites === 2) throw new Error('test-crash');
    };
    await expect(stageOne(queue, 'test-entry-new')).rejects.toMatchObject({ details: { reason: 'unfinished', generation: 2 } });
    const oldDir = (await entryDirOf(fs, queue, 'test-entry-old'))!;
    fs.fault = (op) => {
      if (isMetaWrite(op) && oldDir.files.has('g1.bin')) throw quota();
    };
    const listed = await queue.list();
    expect(listed.map(({ entryId, phase }) => [entryId, phase]).sort()).toEqual([['test-entry-new', 'staged'], ['test-entry-old', 'published']]);
    fs.fault = undefined;
    expect(rawMeta(fs)?.action).toBeUndefined();
    expect(oldDir.files.has('g1.bin')).toBe(false);
  });

  it('fails closed on bytes of a generation no record established, before publishing a committed staging', async () => {
    const { fs, queue } = makeQueue();
    let metaWrites = 0;
    fs.fault = (op) => {
      if (isMetaWrite(op) && ++metaWrites === 2) throw new Error('test-crash');
    };
    await expect(stageOne(queue, 'test-entry')).rejects.toMatchObject({ details: { reason: 'unfinished', generation: 1 } });
    fs.fault = undefined;
    const dir = (await entryDirOf(fs, queue, 'test-entry'))!;
    dir.files.set('g3.bin', new TextEncoder().encode('unrelated'));
    await expect(queue.list()).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect([...dir.files.keys()].sort()).toEqual(['g1.bin', 'g3.bin', JOURNAL_FILE]);
    expect(rawMeta(fs)?.action).toMatchObject({ kind: 'create' });
  });

  it('fails closed on a pending action whose key is not its entry key', async () => {
    const { fs, queue } = makeQueue();
    await stageOne(queue, 'test-entry');
    const meta = rawMeta(fs)!;
    meta.action = { kind: 'abort', key: await queue.entryKey('test-entry'), entryId: 'test-entry-other', operationId: 'op_test-other', generation: 2 };
    meta.lastGeneration = 2;
    part(fs).files.set(PARTITION_META_FILE, new TextEncoder().encode(await frameRecord(meta)));
    await expect(queue.list()).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect(queuedFiles(fs)).toEqual(['g1.bin']);
  });

  it('fails closed on a pending action that does not match its journal, keeping the data', async () => {
    const { fs, queue } = makeQueue();
    await stageOne(queue, 'test-entry');
    const meta = rawMeta(fs)!;
    const key = await queue.entryKey('test-entry');
    meta.action = { kind: 'remove', key, entryId: 'test-entry', operationId: 'op_test-other', generation: 1 };
    part(fs).files.set(PARTITION_META_FILE, new TextEncoder().encode(await frameRecord(meta)));
    const error = await queue.list().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OfflineQueueError);
    expect(error).toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect(queuedFiles(fs)).toEqual(['g1.bin']);
  });

  it('fails closed on damaged partition metadata and never rebuilds it', async () => {
    const { fs, queue } = makeQueue();
    await stageOne(queue, 'test-entry');
    const damaged = new TextEncoder().encode('0'.repeat(64) + '\n{"partitionId":"x"}');
    part(fs).files.set(PARTITION_META_FILE, damaged);
    await expect(queue.list()).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    await expect(stageOne(queue, 'test-entry-2')).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect(part(fs).files.get(PARTITION_META_FILE)).toBe(damaged);
    expect(queuedFiles(fs)).toEqual(['g1.bin']);
  });
});

describe('legacy migration', () => {
  it('keeps a legacy upload isolated until the caller proves ownership', async () => {
    const { fs, queue } = makeQueue();
    const id = 'offline_1731000000000_legacy003';
    await writeLegacy(fs, id);
    await expect(queue.migrateLegacyUpload(id, {} as never)).rejects.toMatchObject({ code: 'FILEFN_QUEUE_MIGRATION_UNVERIFIED' });
    expect(await queue.list()).toEqual([]);
    expect(await queue.listLegacyUploads()).toMatchObject([{ uploadSessionId: id, fileId: FILE_ID, size: 6 }]);
  });

  it('migrates once, takes over the legacy key and removes the legacy record', async () => {
    const { fs, queue } = makeQueue();
    const id = 'offline_1731000000000_legacy004';
    await writeLegacy(fs, id);
    const migrated = await queue.migrateLegacyUpload(id, { ownershipVerified: true });
    expect(migrated).toMatchObject({ status: 'staged', entry: { entryId: FILE_ID, fileId: FILE_ID, generation: 1 } });
    expect(await queue.listLegacyUploads()).toEqual([]);
    const [record] = await queue.transact(async (root) => queue.readAll(root));
    expect(record).toMatchObject({ migratedKey: 'test-legacy-key-0001', current: { replay: { idempotencyKey: 'test-legacy-key-0001' } } });
    // A retry finds the admission it already made.
    await writeLegacy(fs, id);
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toMatchObject({ status: 'staged', entry: { generation: 1 } });
    expect(await queue.listLegacyUploads()).toEqual([]);
  });

  it('refuses an upload another queue root claimed and keeps it', async () => {
    const fs = new MemFs();
    const id = 'offline_1731000000000_legacy005';
    await writeLegacy(fs, id);
    const { queue: other } = makeQueue(fs);
    Object.assign(other, { rootDirName: 'test-queue-other' });
    expect(await other.migrateLegacyUpload(id, { ownershipVerified: true })).toMatchObject({ status: 'staged' });
    await writeLegacy(fs, id);
    const { queue } = makeQueue(fs);
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toEqual({ status: 'refused', reason: 'already-migrated' });
    expect(await queue.listLegacyUploads()).toMatchObject([{ uploadSessionId: id }]);
  });

  it('drops its claim after a generation conflict, so a retry may choose a free entry ID', async () => {
    const { fs, queue } = makeQueue();
    const id = 'offline_1731000000000_legacy006';
    await writeLegacy(fs, id);
    await stageOne(queue, FILE_ID);
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toMatchObject({ status: 'refused', reason: 'generation-conflict' });
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true, entryId: 'test-entry-free' })).toMatchObject({
      status: 'staged',
      entry: { entryId: 'test-entry-free', fileId: FILE_ID },
    });
  });

  it('never admits or removes a record rewritten under a claimed upload ID', async () => {
    const { fs, queue } = makeQueue();
    const id = 'offline_1731000000000_legacy007';
    await writeLegacy(fs, id);
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toMatchObject({ status: 'staged' });
    const store = new OPFSStore({ rootDir: LEGACY_ROOT, getRoot: async () => fs.root as never });
    await store.stagePendingUpload({ uploadSessionId: id, fileId: FILE_ID, policy: 'default',
      fileName: 'rewritten.txt', size: 9, mimeType: 'text/plain', fileData: new TextEncoder().encode('rewritten').buffer as ArrayBuffer,
      createdAt: '2026-01-02T00:00:00.000Z', retryCount: 0 });
    expect(await queue.migrateLegacyUpload(id, { ownershipVerified: true })).toEqual({ status: 'refused', reason: 'already-migrated' });
    expect(await queue.listLegacyUploads()).toMatchObject([{ uploadSessionId: id, fileName: 'rewritten.txt' }]);
    expect(await queue.list()).toHaveLength(1);
  });
});
