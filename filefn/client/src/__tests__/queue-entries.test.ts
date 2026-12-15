import { describe, expect, it } from 'vitest';
import * as entries from '../offline/queue-entries.js';
import * as lifecycle from '../offline/queue-lifecycle.js';
import type { QueueContext } from '../offline/queue-context.js';
import {
  OfflineQueueError,
  type OfflineQueueDirectoryHandle,
  type OfflineQueueEntry,
  type OfflineQueuePrincipal,
} from '../offline/queue-contract.js';
import {
  abortError,
  cancelMarker,
  decodeJournal,
  decodePartitionMeta,
  frameRecord,
  getDir,
  getFile,
  hasFile,
  JOURNAL_FILE,
  JOURNAL_VERSION,
  listNames,
  MAX_TOMBSTONES,
  normalizeOfflineQueuePartition,
  PARTITION_META_FILE,
  partitionIdentity,
  positionOf,
  removeEntry,
  snapshot,
  writeFile,
  type JournalRead,
  type JournalRecord,
  type PartitionMeta,
} from '../offline/queue-support.js';

// An in-memory OPFS: a file's content changes only when its writable closes.
// Every durable change passes `fault`, which may throw to interrupt it.
class NotFound extends Error {
  override name = 'NotFoundError';
}

class MemFs {
  log: string[] = [];
  fault: ((op: string) => void) | undefined;
  readonly root = new MemDir(this, '');
  mutate(op: string): void {
    this.fault?.(op);
    this.log.push(op);
  }
}

class MemDir implements OfflineQueueDirectoryHandle {
  readonly files = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly dirs = new Map<string, MemDir>();
  constructor(
    private readonly fs: MemFs,
    readonly path: string,
  ) {}
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemDir> {
    const found = this.dirs.get(name);
    if (found) return found;
    if (!options?.create) throw new NotFound(name);
    this.fs.mutate(`mkdir ${this.path}/${name}`);
    const dir = new MemDir(this.fs, `${this.path}/${name}`);
    this.dirs.set(name, dir);
    return dir;
  }
  async getFileHandle(name: string, options?: { create?: boolean }) {
    if (!this.files.has(name)) {
      if (!options?.create) throw new NotFound(name);
      this.fs.mutate(`create ${this.path}/${name}`);
      this.files.set(name, new Uint8Array());
    }
    return {
      getFile: async () => new Blob([this.files.get(name)!]),
      createWritable: async () => {
        let data: Uint8Array<ArrayBuffer> = new Uint8Array();
        return {
          write: async (chunk: ArrayBuffer | string) => {
            data = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk.slice(0));
          },
          close: async () => {
            this.fs.mutate(`write ${this.path}/${name}`);
            this.files.set(name, data);
          },
          abort: async () => {},
        };
      },
    };
  }
  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    if (this.files.has(name)) {
      this.fs.mutate(`rm ${this.path}/${name}`);
      this.files.delete(name);
      return;
    }
    const dir = this.dirs.get(name);
    if (!dir) throw new NotFound(name);
    if (!options?.recursive && (dir.files.size > 0 || dir.dirs.size > 0)) throw new Error('Directory is not empty');
    this.fs.mutate(`rmdir ${this.path}/${name}`);
    this.dirs.delete(name);
  }
  async *values(): AsyncIterable<{ kind: 'file' | 'directory'; name: string }> {
    for (const name of [...this.files.keys()]) yield { kind: 'file', name };
    for (const name of [...this.dirs.keys()]) yield { kind: 'directory', name };
  }
}

const PARTITION_ID = 'test-partition';
const ALICE: OfflineQueuePrincipal = { kind: 'user', principalId: 'test-alice', tenantId: 'test-tenant' };
const BOB: OfflineQueuePrincipal = { kind: 'user', principalId: 'test-bob', tenantId: 'test-tenant' };
const ENTRY = 'test-entry';
const KEY = `e-${ENTRY}`;

function lockManager() {
  const held = new Map<string, Promise<void>>();
  return {
    async request<T>(
      name: string,
      options: { signal?: AbortSignal; ifAvailable?: boolean },
      callback: (lock: unknown) => Promise<T>,
    ): Promise<T> {
      if (options.ifAvailable && held.has(name)) return callback(null);
      while (held.has(name)) {
        const signal = options.signal;
        if (signal?.aborted) throw abortError();
        await new Promise<void>((resolve, reject) => {
          void held.get(name)!.then(resolve);
          signal?.addEventListener('abort', () => reject(abortError()), { once: true });
        });
      }
      if (options.signal?.aborted) throw abortError();
      let release!: () => void;
      held.set(name, new Promise<void>((resolve) => (release = resolve)));
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
        release();
      }
    },
  };
}

const text = async (dir: OfflineQueueDirectoryHandle, name: string) => (await getFile(dir, name))?.text() ?? null;

/**
 * A queue whose staging, cancellation and lifecycle functions are the real
 * ones; its storage is a small stand-in that reads every record through the
 * FILE-86 decoders, so any intermediate state that recovery would refuse
 * fails the operation.
 */
function makeQueue(fs = new MemFs()) {
  let principal = ALICE;
  const partition = normalizeOfflineQueuePartition({ serviceId: 'test-file-service', principal: ALICE });
  const identity = partitionIdentity(partition);
  const coordinator = lockManager();
  const storage = {
    partitionId: async () => PARTITION_ID,
    partitionLockName: async () => 'test-lock',
    entryKey: async (entryId: string) => `e-${entryId}`,
    async transact<T>(
      this: QueueContext,
      fn: (root: OfflineQueueDirectoryHandle) => Promise<T>,
      options?: { signal?: AbortSignal },
    ): Promise<T> {
      return coordinator.request('test-lock', { signal: options?.signal }, () => fn(fs.root));
    },
    partitionDir: (root: OfflineQueueDirectoryHandle) => root.getDirectoryHandle('part', { create: true }),
    async inspectJournal(dir: OfflineQueueDirectoryHandle): Promise<JournalRead> {
      const read = await decodeJournal(await text(dir, JOURNAL_FILE), PARTITION_ID, identity);
      if (read.state === 'ok' && read.record.current.phase !== 'published' && (await hasFile(dir, cancelMarker(read.record.current.operationId))))
        return { ...read, cancelled: true };
      return read;
    },
    async readEntry(this: QueueContext, root: OfflineQueueDirectoryHandle, entryId: string, withCancelled = false) {
      const dir = await getDir(await this.partitionDir(root), await this.entryKey(entryId));
      if (!dir) return null;
      const read = await this.inspectJournal(dir);
      if (read.state !== 'ok') throw new OfflineQueueError('FILEFN_QUEUE_STORAGE_UNAVAILABLE', `journal ${read.state}`);
      if (read.cancelled && !withCancelled) return null;
      return { dir, record: read.record, ...(read.cancelled ? { cancelled: true as const } : {}) };
    },
    async requireRecord(this: QueueContext, root: OfflineQueueDirectoryHandle, entryId: string) {
      const found = await this.readEntry(root, entryId);
      if (!found) throw new OfflineQueueError('FILEFN_QUEUE_NOT_FOUND', 'not found', { entryId });
      return found;
    },
    async loadMeta(this: QueueContext, partitionDir: OfflineQueueDirectoryHandle): Promise<PartitionMeta> {
      const journals: Record<string, JournalRead> = {};
      for (const key of await listNames(partitionDir, 'directory')) journals[key] = await this.inspectJournal((await getDir(partitionDir, key))!);
      const read = await decodePartitionMeta(await text(partitionDir, PARTITION_META_FILE), PARTITION_ID, journals);
      if (read.state === 'ok') return read.meta;
      if (read.state !== 'missing') throw new OfflineQueueError('FILEFN_QUEUE_STORAGE_UNAVAILABLE', `meta ${read.state}`);
      return { journalVersion: JOURNAL_VERSION, partitionId: PARTITION_ID, lastGeneration: 0, migrated: [], migratedKeys: [], tombstones: [], revision: 0, epoch: '' };
    },
    async writeMeta(partitionDir: OfflineQueueDirectoryHandle, meta: PartitionMeta) {
      await writeFile(partitionDir, PARTITION_META_FILE, await frameRecord(meta));
    },
    async writeRecord(dir: OfflineQueueDirectoryHandle, record: JournalRecord) {
      record.revision += 1;
      await writeFile(dir, JOURNAL_FILE, await frameRecord(record));
    },
    removePath: (dir: OfflineQueueDirectoryHandle, name: string, recursive?: boolean) => removeEntry(dir, name, recursive),
    bumpRevision: async () => {},
    async noteRemoval(this: QueueContext, partitionDir: OfflineQueueDirectoryHandle, records: JournalRecord[]) {
      const published = records.filter((record) => record.current.phase === 'published');
      const migrated = records.flatMap((record) => (record.migratedFrom ? [record.migratedFrom] : []));
      if (published.length === 0 && migrated.length === 0) return;
      const meta = await this.loadMeta(partitionDir);
      meta.migrated = [...new Set([...meta.migrated, ...migrated])];
      const removedAt = new Date().toISOString();
      meta.tombstones = [
        ...meta.tombstones,
        ...published.map((record) => ({ entryId: record.entryId, generation: record.current.generation, removedAt, entry: snapshot(record) })),
      ].slice(-MAX_TOMBSTONES);
      await this.writeMeta(partitionDir, meta);
    },
    async finishCancelled(this: QueueContext, partitionDir: OfflineQueueDirectoryHandle, dir: OfflineQueueDirectoryHandle, name: string, record: JournalRecord) {
      for (const file of await listNames(dir, 'file'))
        if (file !== JOURNAL_FILE && file !== cancelMarker(record.current.operationId)) await this.removePath(dir, file);
      await this.noteRemoval(partitionDir, [record]);
      await this.removePath(partitionDir, name, true);
    },
    async scanIn(this: QueueContext, partitionDir: OfflineQueueDirectoryHandle) {
      const records: JournalRecord[] = [];
      const cancelled: JournalRecord[] = [];
      for (const key of await listNames(partitionDir, 'directory')) {
        const read = await this.inspectJournal((await getDir(partitionDir, key))!);
        if (read.state === 'ok') (read.cancelled ? cancelled : records).push(read.record);
      }
      return { records, cancelled };
    },
    async readAllIn(this: QueueContext, partitionDir: OfflineQueueDirectoryHandle) {
      return (await this.scanIn(partitionDir)).records;
    },
    ensureCapacity: async () => null,
    measure: async () => ({ entries: 0, bytes: 0 }),
    reclaimIn: async () => ({ removedEntries: 0, removedFiles: 0, freedBytes: 0 }),
    notifyWork: () => {},
    announceWork: () => {},
    workChannel: async () => undefined,
  };
  const queue = {
    ...entries,
    ...lifecycle,
    ...storage,
    options: { currentPrincipal: async () => principal },
    partition,
    identity,
    instanceId: 'test-instance',
    coordinator,
    limits: { maxEntries: 100, maxBytes: 1 << 20 },
    terminalRetentionMs: 1e9,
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
    objectUrls: new Map(),
    applied: new Map(),
    posting: Promise.resolve(),
    disposed: false,
    capabilities: () => ({ durable: true }),
  } as unknown as QueueContext;
  return { fs, queue, switchTo: (next: OfflineQueuePrincipal) => (principal = next) };
}

const part = (fs: MemFs) => fs.root.dirs.get('part')!;
const entryDir = (fs: MemFs) => part(fs).dirs.get(KEY);
const bytesOf = (fs: MemFs, name: string) => {
  const data = entryDir(fs)?.files.get(name);
  return data && new TextDecoder().decode(data);
};

async function persisted(fs: MemFs) {
  const dir = fs.root.dirs.get('part') ?? new MemDir(fs, '/part');
  const journals: Record<string, JournalRead> = {};
  for (const [key, child] of dir.dirs) journals[key] = await decodeJournal(await text(child, JOURNAL_FILE), PARTITION_ID, partitionIdentity(normalizeOfflineQueuePartition({ serviceId: 'test-file-service', principal: ALICE })));
  return { journals, meta: await decodePartitionMeta(await text(dir, PARTITION_META_FILE), PARTITION_ID, journals) };
}

const metaAction = (fs: MemFs) => {
  const raw = part(fs).files.get(PARTITION_META_FILE);
  return raw ? (JSON.parse(new TextDecoder().decode(raw).slice(65)) as PartitionMeta).action : undefined;
};

const stageInput = (content: string) => ({ policy: 'default', file: new Blob([content]), entryId: ENTRY, fileName: 'test.txt', mimeType: 'text/plain' });

async function staged(queue: QueueContext, content: string): Promise<OfflineQueueEntry> {
  const result = await queue.stage(stageInput(content));
  if (result.status !== 'staged') throw new Error(`not staged: ${JSON.stringify(result)}`);
  return result.entry;
}

/** Marks the current generation published, as replay would. */
async function publish(fs: MemFs, queue: QueueContext) {
  const dir = entryDir(fs)!;
  const read = await queue.inspectJournal(dir);
  if (read.state !== 'ok') throw new Error('no journal');
  const cur = read.record.current;
  Object.assign(cur, { phase: 'published', upload: { fileId: cur.fileId, versionId: 'test-version' }, verification: { verified: true, byHook: false }, publication: {} });
  await queue.writeRecord(dir, read.record);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('offline queue staging under the recovery protocol', () => {
  it('commits a create action before any file of a first staging and clears it once the journal is committed', async () => {
    const { fs, queue } = makeQueue();
    const actionsAt: Array<[string, string | undefined]> = [];
    fs.fault = (op) => {
      if (op.includes(KEY)) actionsAt.push([op, metaAction(fs)?.kind]);
    };
    const entry = await staged(queue, 'abc');
    expect(entry.generation).toBe(1);
    expect(actionsAt.map(([, kind]) => kind)).toEqual(['create', 'create', 'create', 'create', 'create']);
    expect(actionsAt[0]![0]).toBe(`mkdir /part/${KEY}`);
    const { meta, journals } = await persisted(fs);
    expect(meta).toMatchObject({ state: 'ok', meta: { lastGeneration: 1 } });
    expect(meta.state === 'ok' && meta.meta.action).toBeUndefined();
    expect(journals[KEY]).toMatchObject({ state: 'ok', record: { current: { generation: 1, phase: 'staged' } } });
    expect(bytesOf(fs, 'g1.bin')).toBe('abc');
  });

  it('retires a replaced published generation after its replacement journal and keeps it for waiters', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    await publish(fs, queue);
    const entry = await staged(queue, 'new');
    expect(entry.generation).toBe(2);
    const { meta } = await persisted(fs);
    if (meta.state !== 'ok') throw new Error(meta.state);
    expect(meta.meta.action).toBeUndefined();
    expect(meta.meta.tombstones.map((t) => t.generation)).toEqual([1]);
    expect(bytesOf(fs, 'g1.bin')).toBeUndefined();
    expect(bytesOf(fs, 'g2.bin')).toBe('new');
  });

  it('rolls a failed replacement back under an abort action and keeps the previous generation and its bytes', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    let abortSeen: string | undefined;
    fs.fault = (op) => {
      if (op === `write /part/${KEY}/${JOURNAL_FILE}`) throw new Error('test-disk-failure');
      if (op === `rm /part/${KEY}/g2.bin`) abortSeen = metaAction(fs)?.kind;
    };
    await expect(queue.stage(stageInput('new'))).rejects.toThrow('test-disk-failure');
    fs.fault = undefined;
    expect(abortSeen).toBe('abort');
    const { meta, journals } = await persisted(fs);
    expect(meta).toMatchObject({ state: 'ok', meta: { lastGeneration: 2 } });
    expect(meta.state === 'ok' && meta.meta.action).toBeUndefined();
    expect(journals[KEY]).toMatchObject({ state: 'ok', record: { current: { generation: 1 } } });
    expect(bytesOf(fs, 'g1.bin')).toBe('old');
    expect(bytesOf(fs, 'g2.bin')).toBeUndefined();
    // The reserved number is never handed out again.
    expect((await staged(queue, 'newer')).generation).toBe(3);
  });

  it('removes a failed first staging only after recording its abort, and keeps the reservation', async () => {
    const { fs, queue } = makeQueue();
    fs.fault = (op) => {
      if (op === `write /part/${KEY}/g1.bin`) throw new Error('test-disk-failure');
    };
    await expect(queue.stage(stageInput('abc'))).rejects.toThrow('test-disk-failure');
    fs.fault = undefined;
    expect(entryDir(fs)).toBeUndefined();
    expect(fs.log.filter((op) => op.startsWith('write /part/partition.json'))).toHaveLength(3);
    expect(metaAction(fs)).toBeUndefined();
    expect((await staged(queue, 'abc')).generation).toBe(2);
  });

  it('leaves the create action for recovery when the failed journal write may have committed', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    const write = queue.writeRecord;
    queue.writeRecord = async function (this: QueueContext, dir, record) {
      await write.call(this, dir, record);
      throw new Error('test-uncertain-write');
    };
    await expect(queue.stage(stageInput('new'))).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE', details: { generation: 2, reason: 'unfinished' } });
    expect(metaAction(fs)).toMatchObject({ kind: 'create', key: KEY, generation: 2 });
    const { meta, journals } = await persisted(fs);
    expect(meta.state).toBe('ok');
    expect(journals[KEY]).toMatchObject({ state: 'ok', record: { current: { generation: 2 } } });
    expect(bytesOf(fs, 'g2.bin')).toBe('new');
  });

  it('reports a staging whose journal committed as unfinished, never as a capacity refusal, when finishing it runs out of storage', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    await publish(fs, queue);
    let writes = 0;
    fs.fault = (op) => {
      if (op === 'write /part/partition.json' && ++writes === 2) throw Object.assign(new Error('test-quota'), { name: 'QuotaExceededError' });
    };
    await expect(queue.stage(stageInput('new'))).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE', details: { generation: 2 } });
    fs.fault = undefined;
    expect(metaAction(fs)).toMatchObject({ kind: 'create', generation: 2, retires: { generation: 1, phase: 'published' } });
    expect((await persisted(fs)).meta.state).toBe('ok');
  });

  it('reports a journal write that committed and then failed on quota as unfinished', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    const write = queue.writeRecord;
    queue.writeRecord = async function (this: QueueContext, dir, record) {
      await write.call(this, dir, record);
      throw Object.assign(new Error('test-quota'), { name: 'QuotaExceededError' });
    };
    await expect(queue.stage(stageInput('new'))).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE', details: { generation: 2, reason: 'unfinished' } });
    expect(metaAction(fs)).toMatchObject({ kind: 'create', generation: 2 });
  });

  it('an admission abort of an unfinished staging removes it while the admission lock is held', async () => {
    const { fs, queue } = makeQueue();
    const controller = new AbortController();
    const write = queue.writeRecord;
    queue.writeRecord = async function (this: QueueContext, dir, record) {
      await write.call(this, dir, record);
      controller.abort();
      throw Object.assign(new Error('test-quota'), { name: 'QuotaExceededError' });
    };
    const result = await queue.stageAdmitted(stageInput('new'), controller.signal);
    expect(result).toMatchObject({ status: 'cancelled', entryId: ENTRY, generation: 1 });
    expect(entryDir(fs)).toBeUndefined();
    expect(metaAction(fs)).toBeUndefined();
  });

  it('reports an unverified rollback as unfinished, never as a capacity refusal', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    const quota = () => Object.assign(new Error('test-quota'), { name: 'QuotaExceededError' });
    let failing = false;
    fs.fault = (op) => {
      if (op === `write /part/${KEY}/g2.bin`) failing = true;
      if (failing) throw quota();
    };
    await expect(queue.stage(stageInput('new'))).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE', details: { generation: 2, reason: 'unfinished' } });
    fs.fault = undefined;
    expect(metaAction(fs)).toMatchObject({ kind: 'create', generation: 2 });
    expect(bytesOf(fs, 'g1.bin')).toBe('old');
  });

  it('never finishes a recorded cancellation of another entry found at the key', async () => {
    const { fs, queue } = makeQueue();
    const other = await staged(queue, 'other');
    await entryDir(fs)!.getFileHandle(cancelMarker(other.operationId), { create: true });
    const dir = entryDir(fs)!;
    const read = await queue.inspectJournal(dir);
    if (read.state !== 'ok') throw new Error('no journal');
    read.record.entryId = 'test-other-entry';
    await queue.writeRecord(dir, read.record);
    await expect(queue.stage(stageInput('new'))).rejects.toMatchObject({ code: 'FILEFN_QUEUE_INVALID_INPUT' });
    expect(bytesOf(fs, 'g1.bin')).toBe('other');
    expect(metaAction(fs)).toBeUndefined();
  });

  describe('every unverified outcome after the reservation is unfinished, with its identity', () => {
    const quota = () => Object.assign(new Error('test-quota'), { name: 'QuotaExceededError' });
    const unfinishedAt = (generation: number) => ({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE', details: { generation, reason: 'unfinished' } });

    it('a non-quota error retiring the replaced generation after the journal commits', async () => {
      const { fs, queue } = makeQueue();
      await staged(queue, 'old');
      await publish(fs, queue);
      queue.noteRemoval = async () => {
        throw new Error('test-io-failure');
      };
      await expect(queue.stage(stageInput('new'))).rejects.toMatchObject(unfinishedAt(2));
      expect(metaAction(fs)).toMatchObject({ kind: 'create', generation: 2 });
    });

    it('a failed journal readback during rollback', async () => {
      const { fs, queue } = makeQueue();
      await staged(queue, 'old');
      let failed = false;
      fs.fault = (op) => {
        if (op === `write /part/${KEY}/g2.bin`) failed = true;
        if (failed) throw new Error('test-io-failure');
      };
      const inspect = queue.inspectJournal;
      queue.inspectJournal = async function (this: QueueContext, dir) {
        if (failed) throw new Error('test-readback-failure');
        return inspect.call(this, dir);
      };
      await expect(queue.stage(stageInput('new'))).rejects.toMatchObject(unfinishedAt(2));
    });

    it('a reservation write that commits and then fails is rolled back before any refusal', async () => {
      const { fs, queue } = makeQueue();
      await staged(queue, 'old');
      const writeMeta = queue.writeMeta;
      let failed = false;
      queue.writeMeta = async function (this: QueueContext, dir, meta) {
        await writeMeta.call(this, dir, meta);
        if (!failed && meta.action?.kind === 'create') {
          failed = true;
          throw quota();
        }
      };
      await expect(queue.stage(stageInput('new'))).resolves.toMatchObject({ status: 'refused', reason: 'capacity' });
      expect(metaAction(fs)).toBeUndefined();
      expect(bytesOf(fs, 'g1.bin')).toBe('old');
    });

    it('an admission abort leaves a generation of another operation when the reservation never landed', async () => {
      const { queue } = makeQueue();
      await staged(queue, 'old');
      const controller = new AbortController();
      const writeMeta = queue.writeMeta;
      queue.writeMeta = async function (this: QueueContext, dir, meta) {
        if (meta.action) {
          controller.abort();
          throw new Error('test-io-failure');
        }
        return writeMeta.call(this, dir, meta);
      };
      const rejected = await queue.stageAdmitted(stageInput('new'), controller.signal).catch((error: OfflineQueueError) => error);
      expect(rejected).toMatchObject({ details: { reason: 'unfinished', generation: 2, operationId: expect.any(String) } });
      queue.writeMeta = writeMeta;
      // The number it named was never reserved: a later staging takes it, and the old generation was left alone.
      const later = await staged(queue, 'later');
      expect(later.generation).toBe(2);
      expect(later.operationId).not.toBe((rejected as OfflineQueueError).details?.operationId);
    });

    it('an admission abort of an unfinished replacement keeps the replaced publication as a tombstone', async () => {
      const { fs, queue } = makeQueue();
      await staged(queue, 'old');
      await publish(fs, queue);
      const controller = new AbortController();
      const write = queue.writeRecord;
      queue.writeRecord = async function (this: QueueContext, dir, record) {
        await write.call(this, dir, record);
        if (record.current.generation === 2) {
          controller.abort();
          throw new Error('test-io-failure');
        }
      };
      await expect(queue.stageAdmitted(stageInput('new'), controller.signal)).resolves.toMatchObject({ status: 'cancelled', generation: 2 });
      const { meta } = await persisted(fs);
      if (meta.state !== 'ok') throw new Error(meta.state);
      expect(meta.meta.action).toBeUndefined();
      expect(meta.meta.tombstones).toMatchObject([{ generation: 1, entry: { phase: 'published' } }]);
    });

    it('retires the replaced publication once even when its tombstone committed before the cleanup', async () => {
      const { fs, queue } = makeQueue();
      await staged(queue, 'old');
      await publish(fs, queue);
      const controller = new AbortController();
      const writeMeta = queue.writeMeta;
      let failed = false;
      queue.writeMeta = async function (this: QueueContext, dir, meta) {
        if (!failed && !meta.action && meta.tombstones.length === 1) {
          failed = true;
          controller.abort();
          throw new Error('test-io-failure');
        }
        return writeMeta.call(this, dir, meta);
      };
      await expect(queue.stageAdmitted(stageInput('new'), controller.signal)).resolves.toMatchObject({ status: 'cancelled', generation: 2 });
      const { meta } = await persisted(fs);
      if (meta.state !== 'ok') throw new Error(meta.state);
      expect(meta.meta.tombstones.map((t) => t.generation)).toEqual([1]);
    });

    it('a storage abort after the journal commits keeps the identity while the queue is live', async () => {
      const { queue, fs } = makeQueue();
      const controller = new AbortController();
      const writeMeta = queue.writeMeta;
      let failed = false;
      queue.writeMeta = async function (this: QueueContext, dir, meta) {
        if (!failed && !meta.action && entryDir(fs)?.files.has(JOURNAL_FILE)) {
          failed = true;
          controller.abort();
          throw abortError();
        }
        return writeMeta.call(this, dir, meta);
      };
      const result = await queue.stageAdmitted(stageInput('new'), controller.signal);
      queue.writeMeta = writeMeta;
      expect(result).toMatchObject({ status: 'cancelled', generation: 1 });
    });

    it('an admission abort removes a staging whose finalization failed with any error', async () => {
      const { fs, queue } = makeQueue();
      const controller = new AbortController();
      const write = queue.writeRecord;
      queue.writeRecord = async function (this: QueueContext, dir, record) {
        await write.call(this, dir, record);
        controller.abort();
        throw new Error('test-io-failure');
      };
      await expect(queue.stageAdmitted(stageInput('new'), controller.signal)).resolves.toMatchObject({ status: 'cancelled', generation: 1 });
      expect(entryDir(fs)).toBeUndefined();
      expect(metaAction(fs)).toBeUndefined();
    });
  });

  it('refuses a reservation the counter cannot hold, before writing anything', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    const meta = await queue.loadMeta(part(fs));
    meta.lastGeneration = Number.MAX_SAFE_INTEGER - 1;
    await queue.writeMeta(part(fs), meta);
    const before = fs.log.length;
    await expect(queue.stage(stageInput('new'))).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect(fs.log.slice(before)).toEqual([]);
  });

  it('finishes a recorded cancellation under a remove action after freeing its bytes', async () => {
    const { fs, queue } = makeQueue();
    const entry = await staged(queue, 'old');
    await entryDir(fs)!.getFileHandle(cancelMarker(entry.operationId), { create: true });
    const seen: Array<[string, string | undefined]> = [];
    fs.fault = (op) => seen.push([op, metaAction(fs)?.kind]);
    expect(await queue.cancel(ENTRY)).toBe(true);
    fs.fault = undefined;
    expect(seen[0]).toEqual([`rm /part/${KEY}/g1.bin`, undefined]);
    expect(seen.find(([op]) => op === `rmdir /part/${KEY}`)?.[1]).toBe('remove');
    expect(entryDir(fs)).toBeUndefined();
    expect(metaAction(fs)).toBeUndefined();
  });

  it('refuses to stage over a damaged journal and keeps its data', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    entryDir(fs)!.files.set(JOURNAL_FILE, new TextEncoder().encode('test-damaged-journal'));
    await expect(queue.stage(stageInput('new'))).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect(bytesOf(fs, 'g1.bin')).toBe('old');
    expect(bytesOf(fs, JOURNAL_FILE)).toBe('test-damaged-journal');
    expect(bytesOf(fs, 'g2.bin')).toBeUndefined();
  });

  it('reserves nothing while another recovery action is pending', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    const meta = await queue.loadMeta(part(fs));
    meta.action = { kind: 'abort', key: 'e-test-other', entryId: 'test-other', operationId: 'test-operation', generation: 2 };
    meta.lastGeneration = 2;
    await queue.writeMeta(part(fs), meta);
    await expect(queue.stage(stageInput('new'))).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect(bytesOf(fs, 'g3.bin')).toBeUndefined();
    expect(metaAction(fs)).toMatchObject({ kind: 'abort', key: 'e-test-other' });
  });
});

describe('interrupted staging and removal', () => {
  class Crash extends Error {}

  type Scenario = { name: string; setup: (fs: MemFs, queue: QueueContext) => Promise<void>; run: (queue: QueueContext) => Promise<unknown> };
  const scenarios: Scenario[] = [
    { name: 'first staging', setup: async () => {}, run: (queue) => queue.stage(stageInput('new')) },
    { name: 'staged replacement', setup: async (_fs, queue) => void (await staged(queue, 'old')), run: (queue) => queue.stage(stageInput('new')) },
    {
      name: 'published replacement',
      setup: async (fs, queue) => {
        await staged(queue, 'old');
        await publish(fs, queue);
      },
      run: (queue) => queue.stage(stageInput('new')),
    },
    { name: 'cancel of a staged generation', setup: async (_fs, queue) => void (await staged(queue, 'old')), run: (queue) => queue.cancel(ENTRY) },
    {
      name: 'cancel of a published generation',
      setup: async (fs, queue) => {
        await staged(queue, 'old');
        await publish(fs, queue);
      },
      run: (queue) => queue.cancel(ENTRY),
    },
    { name: 'abort of a staged generation', setup: async (_fs, queue) => void (await staged(queue, 'old')), run: (queue) => queue.abortStaged(ENTRY, 1) },
  ];

  for (const scenario of scenarios) {
    it(`leaves a partition recovery accepts after every interruption of a ${scenario.name}`, async () => {
      const clean = makeQueue();
      await scenario.setup(clean.fs, clean.queue);
      const before = clean.fs.log.length;
      await scenario.run(clean.queue);
      const steps = clean.fs.log.length - before;
      expect(steps).toBeGreaterThan(2);
      for (let crashAt = 0; crashAt < steps; crashAt += 1) {
        const { fs, queue } = makeQueue();
        await scenario.setup(fs, queue);
        let seen = 0;
        let crashed = false;
        fs.fault = () => {
          if (crashed || seen++ === crashAt) {
            crashed = true;
            throw new Crash(`interrupted at step ${crashAt}`);
          }
        };
        // Only the best-effort reclaim of replaced bytes may swallow the interruption.
        await scenario.run(queue).then(
          () => expect(fs.log.at(-1), `step ${crashAt}`).toMatch(/^write \/part\/partition\.json$/),
          // A staging whose rollback was interrupted reports itself unfinished, with its generation.
          (error) => expect(error instanceof Crash || (error as OfflineQueueError).details?.reason === 'unfinished', String(error)).toBe(true),
        );
        fs.fault = undefined;
        const { meta, journals } = await persisted(fs);
        expect(meta, `step ${crashAt}: ${fs.log.slice(before).join(', ')}`).toMatchObject({ state: Object.keys(journals).length ? 'ok' : expect.stringMatching(/^(ok|missing)$/) });
        const live = journals[KEY];
        if (scenario.name === 'published replacement' && meta.state === 'ok') {
          // Generation 1's published history survives: still live, tombstoned, or carried by the pending action.
          const carried = (meta.meta.action as { retires?: OfflineQueueEntry } | undefined)?.retires?.generation === 1;
          const kept = (live?.state === 'ok' && live.record.current.generation === 1) || meta.meta.tombstones.some((t) => t.generation === 1);
          expect(carried || kept, `step ${crashAt}`).toBe(true);
        }
        if (live?.state === 'ok') {
          // Whichever generation is live keeps its bytes.
          expect(bytesOf(fs, live.record.current.dataFile), `step ${crashAt}`).toBeDefined();
        }
      }
    });
  }
});

describe('admission aborts and principal fences', () => {
  it('an abort while the staged replacement waits for the partition lock leaves the previous generation and its bytes', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'old');
    const transact = queue.transact;
    const signals: Array<AbortSignal | undefined> = [];
    queue.transact = function <T>(this: QueueContext, fn: (root: OfflineQueueDirectoryHandle) => Promise<T>, options?: { signal?: AbortSignal }) {
      signals.push(options?.signal);
      return transact.call(this, fn, options) as Promise<T>;
    };
    let unblock!: () => void;
    const blocker = queue.transact(() => new Promise<void>((resolve) => (unblock = resolve)));
    const controller = new AbortController();
    const admitted = queue.stageAdmitted(stageInput('new'), controller.signal);
    await flush();
    controller.abort();
    unblock();
    await blocker;
    await expect(admitted).rejects.toMatchObject({ name: 'AbortError' });
    // The admission signal never reaches the transaction's commit fences.
    expect(signals.every((signal) => signal !== controller.signal)).toBe(true);
    const { meta, journals } = await persisted(fs);
    expect(meta).toMatchObject({ state: 'ok', meta: { lastGeneration: 1 } });
    expect(journals[KEY]).toMatchObject({ state: 'ok', record: { current: { generation: 1 } } });
    expect(bytesOf(fs, 'g1.bin')).toBe('old');
  });

  it('an abort once the staging committed removes that generation under a remove action', async () => {
    const { fs, queue } = makeQueue();
    const controller = new AbortController();
    let removeSeen: string | undefined;
    fs.fault = (op) => {
      if (op === `mkdir /part/${KEY}`) queueMicrotask(() => controller.abort());
      if (op === `rmdir /part/${KEY}`) removeSeen = metaAction(fs)?.kind;
    };
    const result = await queue.stageAdmitted(stageInput('new'), controller.signal);
    expect(result).toMatchObject({ status: 'cancelled', entryId: ENTRY, generation: 1 });
    expect(removeSeen).toBe('remove');
    expect(entryDir(fs)).toBeUndefined();
    expect(metaAction(fs)).toBeUndefined();
    expect((await staged(queue, 'again')).generation).toBe(2);
  });

  it('settles no waiter under a switched principal and keeps the removal committed for its owner', async () => {
    const { fs, queue, switchTo } = makeQueue();
    await staged(queue, 'old');
    let settled = false;
    void queue.whenSettled(ENTRY, 1).then(
      () => (settled = true),
      () => (settled = true),
    );
    await flush();
    // The account switches once the removal is committed, before the call returns.
    fs.fault = (op) => op === `rmdir /part/${KEY}` && switchTo(BOB);
    await expect(queue.cancel(ENTRY)).rejects.toMatchObject({ code: 'FILEFN_QUEUE_PRINCIPAL_MISMATCH' });
    fs.fault = undefined;
    await flush();
    expect(settled).toBe(false);
    expect(entryDir(fs)).toBeUndefined();
    switchTo(ALICE);
    await queue.lookup(ENTRY);
    await flush();
    expect(settled).toBe(true);
  });

  it('a removal read at an older generation never settles a waiter of a newer one', async () => {
    const { fs, queue } = makeQueue();
    await staged(queue, 'one');
    await staged(queue, 'two');
    const read = await queue.inspectJournal(entryDir(fs)!);
    if (read.state !== 'ok') throw new Error('no journal');
    let outcome: string | undefined;
    queue.waiters.set(ENTRY, [
      { generation: 2, from: positionOf(read.record), resolve: () => (outcome = 'resolved'), reject: (error: Error) => (outcome = (error as OfflineQueueError).code) },
    ]);
    queue.observe(read.record);
    queue.settleAbsent(ENTRY, [], 1);
    expect(outcome).toBeUndefined();
    queue.settleAbsent(ENTRY, [], 2);
    expect(outcome).toBe('FILEFN_QUEUE_CANCELLED');
  });

  it('disposal rejects waiters, runs dispose listeners once and refuses later calls', async () => {
    const { queue } = makeQueue();
    await staged(queue, 'one');
    const waiting = queue.whenSettled(ENTRY, 1);
    let disposed = 0;
    queue.onDispose(() => (disposed += 1));
    queue.dispose();
    queue.dispose();
    await expect(waiting).rejects.toMatchObject({ code: 'FILEFN_QUEUE_DISPOSED' });
    expect(disposed).toBe(1);
    await expect(queue.stage(stageInput('two'))).rejects.toMatchObject({ code: 'FILEFN_QUEUE_DISPOSED' });
  });
});
