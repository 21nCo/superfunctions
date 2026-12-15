import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OfflineQueue,
  OfflineQueueError,
  type OfflineQueueHoldResult,
  type OfflineQueueHooks,
  type OfflineQueueOptions,
  type OfflineQueuePartition,
  type OfflineQueuePrincipal,
  type OfflineQueueUploader,
} from '../offline/queue.js';
import type { QueueContext } from '../offline/queue-context.js';
import { UPLOAD_SESSION_ENDED_ERROR, createUploadSessionEndedError } from '../upload-manager.js';
import {
  ChannelBus,
  MemoryDirectory,
  MemoryFile,
  SharedLockManager,
  createStorage,
  deferred,
  quotaExceeded,
} from './helpers/queue-tabs.js';

const ALICE: OfflineQueuePartition = { serviceId: 'svc-notes', principal: { kind: 'user', principalId: 'user-alice' } };
const BOB: OfflineQueuePartition = { serviceId: 'svc-notes', principal: { kind: 'user', principalId: 'user-bob' } };
const FILE_ID = 'file_00000000entry01';

let storage: ReturnType<typeof createStorage>;
let locks: SharedLockManager;
let bus: ChannelBus;

/** A deterministic uploader: records every call and returns ver_<n>. */
function recordingUploader() {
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

/** Every queue a test opened; each is disposed when the test ends, so none of its timers reaches a later test. */
const opened: OfflineQueue[] = [];

/** A queue over this test's storage only: the root is captured, never read from the variable a later test replaces. */
function open(options: OfflineQueueOptions): OfflineQueue {
  const queue = new OfflineQueue(options);
  opened.push(queue);
  return queue;
}

function tab(
  name: string,
  overrides: Partial<OfflineQueueOptions> = {},
): OfflineQueue {
  const root = storage.root;
  return open({
    partition: ALICE,
    uploader: recordingUploader(),
    coordinator: locks.forTab(name),
    getRoot: async () => root,
    currentPrincipal: () => (overrides.partition ?? ALICE).principal,
    channel: bus.channel,
    ...overrides,
  });
}

async function stage(queue: OfflineQueue, body = 'v1', extra: Record<string, unknown> = {}) {
  const result = await queue.stage({ policy: 'p', file: new Blob([body], { type: 'text/plain' }), fileName: 'a.txt', fileId: FILE_ID, ...extra });
  if (result.status !== 'staged') throw new Error(`stage refused: ${JSON.stringify(result)}`);
  return result;
}

function heldId(result: OfflineQueueHoldResult): string {
  if (result.status !== 'held') throw new Error(`hold refused: ${JSON.stringify(result)}`);
  return result.holdId;
}

/** The journal file of an entry, found by the entryId it records. */
function journalOf(entryId: string): MemoryFile {
  const walk = (dir: MemoryDirectory): MemoryFile | undefined => {
    for (const [name, entry] of dir.entries) {
      if (entry instanceof MemoryDirectory) {
        const found = walk(entry);
        if (found) return found;
      } else if (name === 'journal.json') {
        try {
          const text = new TextDecoder().decode(entry.content);
          if (JSON.parse(text.slice(text.indexOf('\n') + 1)).entryId === entryId) return entry;
        } catch {
          // An unreadable journal names no entry.
        }
      }
    }
    return undefined;
  };
  const found = walk(storage.root);
  if (!found) throw new Error(`no journal for ${entryId}`);
  return found;
}

/** The committed journal record of an entry (a checksum line, then the JSON). */
function journalRecord(entryId: string): { current: { dataRemoved?: boolean } } {
  const text = new TextDecoder().decode(journalOf(entryId).content);
  return JSON.parse(text.slice(text.indexOf('\n') + 1));
}

/** The partition's committed metadata (a checksum line, then the JSON). */
async function partitionMeta(): Promise<{ action?: { kind: string } }> {
  const text = new TextDecoder().decode(((await partitionDir()).entries.get('partition.json') as MemoryFile).content);
  return JSON.parse(text.slice(text.indexOf('\n') + 1));
}

/**
 * Kills the tab at the first storage step `at` matches: that step and every
 * later one fail (its rollback included), as if the tab died there, until the
 * test clears the fault and reloads.
 */
function killTabAt(at: (path: string, step: string) => boolean): void {
  let dead = false;
  storage.storage.fault = (path, step) => {
    if (dead || at(path, step)) {
      dead = true;
      throw new Error('crash');
    }
  };
}

async function writeCommitted(dir: MemoryDirectory, name: string, text: string): Promise<void> {
  const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await writable.write(text);
  await writable.close();
}

async function partitionDir(): Promise<MemoryDirectory> {
  const layout = await (await storage.root.getDirectoryHandle('filefn-offline-queue')).getDirectoryHandle('v1');
  return layout.entries.values().next().value as MemoryDirectory;
}

function dataFiles(): string[] {
  return storage.root.files().filter((path) => path.endsWith('.bin'));
}

beforeEach(() => {
  storage = createStorage();
  locks = new SharedLockManager();
  bus = new ChannelBus();
  // No ambient Web Locks or OPFS: each test chooses its coordinator and root.
  vi.stubGlobal('navigator', {});
});

afterEach(() => {
  for (const queue of opened.splice(0)) queue.dispose();
  vi.unstubAllGlobals();
});

describe('numeric queue options', () => {
  const invalidNumbers = [NaN, -1, Infinity, -Infinity];
  const invalidIntegers = [...invalidNumbers, 1.5, Number.MAX_SAFE_INTEGER + 1];

  it.each<[string, (value: number) => Partial<OfflineQueueOptions>, number[]]>([
    ['limits.maxEntries', (value) => ({ limits: { maxEntries: value } }), invalidIntegers],
    ['limits.maxBytes', (value) => ({ limits: { maxBytes: value } }), invalidIntegers],
    ['maxUploadAttempts', (value) => ({ maxUploadAttempts: value }), invalidIntegers],
    ['terminalRetentionMs', (value) => ({ terminalRetentionMs: value }), invalidNumbers],
    ['observeIntervalMs', (value) => ({ observeIntervalMs: value }), [...invalidNumbers, 2_147_483_648]],
  ])('rejects invalid %s values', (field, optionsWithValue, invalidValues) => {
    for (const value of invalidValues) {
      expect(() => tab('invalid', optionsWithValue(value))).toThrow(expect.objectContaining({
        code: 'FILEFN_QUEUE_INVALID_INPUT',
        message: expect.stringContaining(field),
        details: { field },
      }));
    }
  });

  it('accepts defaults, zero limits and durations, and fractional durations', () => {
    expect(tab('defaults')).toBeInstanceOf(OfflineQueue);
    expect(tab('zeros', {
      limits: { maxEntries: 0, maxBytes: 0 },
      maxUploadAttempts: 0,
      terminalRetentionMs: 0,
      observeIntervalMs: 0,
    })).toBeInstanceOf(OfflineQueue);
    expect(tab('fractions', { terminalRetentionMs: 1.5, observeIntervalMs: 1.5 })).toBeInstanceOf(OfflineQueue);
    expect(tab('maximums', {
      limits: { maxEntries: Number.MAX_SAFE_INTEGER, maxBytes: Number.MAX_SAFE_INTEGER },
      maxUploadAttempts: Number.MAX_SAFE_INTEGER,
      observeIntervalMs: 2_147_483_647,
    })).toBeInstanceOf(OfflineQueue);
  });
});

describe('identifier randomness', () => {
  it('mints identifiers and replay keys from crypto only, and reports a queue without a secure generator as not durable', async () => {
    const real = globalThis.crypto;
    const random = vi.spyOn(Math, 'random');
    vi.stubGlobal('crypto', { subtle: real.subtle, getRandomValues: real.getRandomValues.bind(real) });
    const uploader = recordingUploader();
    const a = tab('a', { uploader });
    await stage(a);
    expect(await a.process(FILE_ID)).toMatchObject({ status: 'published' });
    expect(uploader.calls).toEqual([expect.objectContaining({ idempotencyKey: expect.stringMatching(/^idem_[0-9a-f]{32}$/) })]);
    expect(await a.stage({ policy: 'p', file: new Blob(['kept']), entryId: 'kept', fileId: 'file_00000000entry02' })).toMatchObject({ status: 'staged' });
    // A default durable file ID comes from getRandomValues when randomUUID is missing.
    expect(await a.stage({ policy: 'p', file: new Blob(['generated']), hold: true })).toMatchObject({
      status: 'staged',
      entry: { fileId: expect.stringMatching(/^file_[0-9a-f]{32}$/) },
    });
    a.dispose();
    expect(random).not.toHaveBeenCalled();

    // No secure generator: the capability result says so, durable operations
    // refuse with the typed result, and staged work is left as it is.
    vi.stubGlobal('crypto', { subtle: real.subtle });
    const b = tab('b');
    expect(b.capabilities()).toMatchObject({ durable: false, reason: 'storage-unavailable' });
    expect(await b.stage({ policy: 'p', file: new Blob(['new']), fileId: FILE_ID })).toEqual({ status: 'refused', reason: 'storage-unavailable' });
    await expect(b.list()).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect(dataFiles()).toHaveLength(2);
    expect(random).not.toHaveBeenCalled();
    b.dispose();

    // A secure generator without crypto.subtle cannot name the partition: not durable either.
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) });
    const c = tab('c');
    expect(c.capabilities()).toMatchObject({ durable: false, reason: 'storage-unavailable' });
    expect(await c.stage({ policy: 'p', file: new Blob(['new']), fileId: FILE_ID })).toEqual({ status: 'refused', reason: 'storage-unavailable' });
    c.dispose();
    random.mockRestore();
  });
});

describe('two tabs sharing one storage and lock manager', () => {
  it('lets only one tab advance a generation and never lets a stale hold release a newer one', async () => {
    const a = tab('a');
    const b = tab('b');
    const first = await stage(a);
    const staleHold = heldId(await a.hold(FILE_ID, first.entry.generation));

    const results = await Promise.all([
      a.stage({ policy: 'p', file: new Blob(['from-a']), fileId: FILE_ID, expectedGeneration: 1, hold: true }),
      b.stage({ policy: 'p', file: new Blob(['from-b']), fileId: FILE_ID, expectedGeneration: 1, hold: true }),
    ]);
    const staged = results.filter((r) => r.status === 'staged');
    expect(staged).toHaveLength(1);
    expect(results.find((r) => r.status === 'refused')).toMatchObject({ reason: 'generation-conflict', currentGeneration: 2 });
    const winner = staged[0] as Extract<(typeof results)[number], { status: 'staged' }>;
    expect(winner.entry.generation).toBe(2);

    // The generation-1 hold cannot release generation 2, under either generation number.
    expect(await a.release(FILE_ID, 1, staleHold)).toBe(false);
    expect(await a.release(FILE_ID, 2, staleHold)).toBe(false);
    expect(await b.process(FILE_ID)).toMatchObject({ status: 'provisional', reason: 'held' });
    expect(await b.release(FILE_ID, 2, winner.holdId!)).toBe(true);
    expect(await b.process(FILE_ID)).toMatchObject({ status: 'published' });
    expect(dataFiles()).toEqual([]);
  });

  it.each([
    { blockedOn: 'partition lock', reason: undefined },
    { blockedOn: 'partition lock', reason: null },
    { blockedOn: 'initial principal check', reason: null },
  ])(
    'aborts admission during the $blockedOn with reason $reason before reserving a replacement',
    async ({ blockedOn, reason }) => {
      const a = tab('a');
      const prior = (await stage(a, 'old')).entry;
      const partitionLock = locks.requests[0]!;
      const release = deferred<void>();
      const lockAcquired = deferred<void>();
      const waiting = vi.fn();
      const uploader = recordingUploader();
      const inner = locks.forTab('b');
      const b = tab('b', {
        uploader,
        coordinator: {
          request(name, options, callback) {
            const running = inner.request(name, options, callback);
            if (blockedOn !== 'partition lock' || name !== partitionLock) return running;
            waiting();
            // Web Locks rejects a queued request with the signal's own reason.
            return running.catch((error: unknown) => {
              if (options.signal?.aborted) throw options.signal.reason;
              throw error;
            });
          },
        },
        currentPrincipal: async () => {
          if (blockedOn === 'initial principal check') {
            waiting();
          }
          await release.promise;
          return ALICE.principal;
        },
      });
      const blocker = blockedOn === 'partition lock'
        ? locks.forTab('a').request(partitionLock, {}, async () => {
            lockAcquired.resolve();
            await release.promise;
          })
        : undefined;
      const controller = new AbortController();
      try {
        if (blocker) await lockAcquired.promise;
        const admitted = b.stageAdmitted({ policy: 'p', file: new Blob(['new']), fileId: FILE_ID }, controller.signal);
        const settled = vi.fn();
        void admitted.then(settled, settled);
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
        expect(locks.isHeld(partitionLock)).toBe(true);
        controller.abort(reason);
        await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' })));
        expect(locks.isHeld(partitionLock)).toBe(Boolean(blocker));
        if (!blocker) expect(await a.get(FILE_ID)).toEqual(prior);
      } finally {
        controller.abort();
        release.resolve();
        await blocker;
      }
      expect(await a.get(FILE_ID)).toEqual(prior);
      expect(dataFiles()).toEqual([expect.stringMatching(/\/g1\.bin$/)]);
      expect(uploader.calls).toEqual([]);
      expect((await stage(a, 'later')).entry.generation).toBe(prior.generation + 1);
    },
  );

  it('uses the admitted upload input captured before the blob read finished', async () => {
    const queue = tab('a');
    const input = { policy: 'original', file: new Blob(['original']), fileId: FILE_ID, fileName: 'original.txt' };
    const release = deferred<ArrayBuffer>();
    const read = vi.spyOn(input.file, 'arrayBuffer').mockReturnValue(release.promise);
    const staging = queue.stageAdmitted(input, new AbortController().signal);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    input.file = new Blob(['changed'], { type: 'text/plain' });
    input.fileName = 'changed.txt';
    input.policy = 'changed';
    release.resolve(new ArrayBuffer(8));
    await expect(staging).resolves.toMatchObject({
      status: 'staged',
      entry: { policy: 'original', fileName: 'original.txt', mimeType: 'application/octet-stream', size: 8 },
    });
  });

  it('runs one upload when both tabs process an entry, and resumes in the other tab with the same key after the first closes', async () => {
    const hanging = deferred<{ fileId: string; versionId: string }>();
    const uploadA = vi.fn(() => hanging.promise);
    const publishB = vi.fn(async () => ({ result: { linked: true } }));
    const a = tab('a', { uploader: { upload: uploadA } });
    const uploaderB = recordingUploader();
    const b = tab('b', { uploader: uploaderB, hooks: { publish: { run: publishB, idempotent: true } } });
    await stage(a);

    const running = a.process(FILE_ID);
    await vi.waitFor(() => expect(uploadA).toHaveBeenCalledTimes(1));
    expect(await b.process(FILE_ID)).toEqual({ status: 'busy' });
    const firstKey = (uploadA.mock.calls[0] as unknown as [{ idempotencyKey: string }])[0].idempotencyKey;

    // Tab A closes mid-upload: the browser releases its locks and its code stops.
    locks.closeTab('a');
    a.dispose();
    await expect(running).rejects.toMatchObject({ code: 'FILEFN_QUEUE_DISPOSED' });

    // A disposed tab's interrupted upload uses up no attempt.
    expect(await b.process(FILE_ID)).toMatchObject({ status: 'published', entry: { attempts: 0, upload: { versionId: 'ver_1' } } });
    expect(uploaderB.calls.map((c) => c.idempotencyKey)).toEqual([firstKey]);
    expect(publishB).toHaveBeenCalledTimes(1);

    // Tab A's late upload result is fenced: it writes nothing.
    hanging.resolve({ fileId: FILE_ID, versionId: 'ver_late' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await b.get(FILE_ID)).toMatchObject({ phase: 'published', upload: { versionId: 'ver_1' } });
  });

  it.each([
    ['replaced', 'succeeds'],
    ['removed', 'succeeds'],
    ['replaced', 'fails'],
  ] as const)('replans a %s generation in the same batch after its upload %s', async (change, outcome) => {
    const oldUpload = deferred<{ fileId: string; versionId: string }>();
    const started = deferred<string>();
    const uploader = recordingUploader();
    const upload = vi.fn(uploader.upload).mockImplementationOnce(async (input) => {
      await input.assertPrincipal();
      started.resolve(input.idempotencyKey);
      return oldUpload.promise;
    });
    const a = tab('a', { uploader: { upload } });
    const b = tab('b');
    const nextFileId = 'file_00000000entry02';
    const old = await stage(a, 'old');
    await stage(a, 'next', { fileId: nextFileId });
    const running = a.processAll();
    const oldKey = await started.promise;
    const replacement = change === 'replaced'
      ? (await stage(b, 'new', { expectedGeneration: old.entry.generation })).entry
      : undefined;
    if (!replacement) expect(await b.cancel(FILE_ID, old.entry.generation)).toBe(true);

    if (outcome === 'succeeds') oldUpload.resolve({ fileId: FILE_ID, versionId: 'ver_old' });
    else oldUpload.reject(new Error('test upload failure'));
    expect(await running).toMatchObject([
      {
        entryId: FILE_ID,
        result: replacement
          ? { status: 'published', entry: { generation: replacement.generation, upload: { versionId: 'ver_1' } } }
          : { status: 'not-found' },
      },
      { entryId: nextFileId, result: { status: 'published' } },
    ]);
    expect(uploader.calls.map(({ body }) => body)).toEqual(replacement ? ['new', 'next'] : ['next']);
    expect(uploader.calls.map(({ idempotencyKey }) => idempotencyKey)).not.toContain(oldKey);
  });
});

describe('late hook results', () => {
  it('leaves waiters pending if a pass aborts after the observation principal check resolves', async () => {
    const controller = new AbortController();
    const a = tab('a', {
      hooks: { publish: { run: async () => ({}) } },
      observeIntervalMs: 0,
    });
    const staged = await stage(a);
    const waiter = a.whenSettled(FILE_ID, staged.entry.generation);
    const delivered = vi.fn();
    void waiter.then(delivered, delivered);
    await a.get(FILE_ID);

    const context = a as unknown as Pick<QueueContext, 'principalMatches'>;
    const check = vi.spyOn(context, 'principalMatches');
    a.subscribe((event) => {
      if (event.type !== 'published') return;
      check.mockImplementationOnce(() => {
        const match = deferred<boolean>();
        queueMicrotask(() => {
          match.resolve(true);
          controller.abort();
        });
        return match.promise;
      });
    });

    await expect(a.process(FILE_ID, { signal: controller.signal })).resolves.toEqual({ status: 'stopped', reason: 'aborted' });
    expect(delivered).not.toHaveBeenCalled();
    await expect(a.get(FILE_ID)).resolves.toMatchObject({ state: 'published' });
    await expect(waiter).resolves.toMatchObject({ generation: staged.entry.generation, state: 'published' });
  });

  it('never applies a verification that finishes after its generation was replaced', async () => {
    const verifying = deferred<{ verified: true }>();
    const verify = vi.fn(() => verifying.promise);
    const publish = vi.fn(async () => ({}));
    const a = tab('a', { hooks: { verify, publish: { run: publish } } });
    await stage(a, 'old');
    const running = a.process(FILE_ID);
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
    await stage(tab('b'), 'new');

    verifying.resolve({ verified: true });
    expect(await running).toEqual({ status: 'superseded' });
    expect(publish).not.toHaveBeenCalled();
    expect(await tab('c').get(FILE_ID)).toMatchObject({ generation: 2, phase: 'staged', state: 'provisional' });
    expect(journalRecord(FILE_ID).current).not.toHaveProperty('verification');
  });

  it('records no publication result that arrives after its queue was disposed, and reconciles it in the next tab', async () => {
    const publishing = deferred<{ result?: unknown }>();
    const run = vi.fn(() => publishing.promise);
    const a = tab('a', { hooks: { publish: { run } } });
    await stage(a);
    const running = a.process(FILE_ID);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    locks.closeTab('a');
    a.dispose();
    await expect(running).rejects.toMatchObject({ code: 'FILEFN_QUEUE_DISPOSED' });
    const journal = journalOf(FILE_ID).content;

    publishing.resolve({ result: 'late' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(journalOf(FILE_ID).content).toBe(journal);
    const b = tab('b', { hooks: { publish: { run } } });
    expect(await b.get(FILE_ID)).toMatchObject({ phase: 'publishing', state: 'provisional' });
    expect(await b.process(FILE_ID)).toMatchObject({ status: 'provisional', reason: 'needs-reconcile' });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('crash and reload', () => {
  it('leaves no entry when staging is interrupted before the journal commits, and reclaims the orphaned data', async () => {
    const a = tab('a');
    killTabAt((path, step) => path.endsWith('journal.json') && step === 'close');
    await expect(stage(a)).rejects.toThrow();
    storage.storage.fault = undefined;
    locks.closeTab('a');
    a.dispose();
    // The killed tab left its pending create action, an empty journal and the staged bytes.
    expect(await partitionMeta()).toMatchObject({ action: { kind: 'create' } });
    expect(dataFiles()).toHaveLength(1);

    const reloaded = tab('a2');
    expect(await reloaded.list()).toEqual([]);
    await reloaded.reclaim();
    // Only the partition's generation counter remains, with no pending action.
    expect(storage.root.files()).toEqual([expect.stringMatching(/\/partition\.json$/)]);
    expect((await partitionMeta()).action).toBeUndefined();
  });

  it('recovers an entry whose first journal a killed tab left empty, and fails closed once a committed journal is damaged', async () => {
    const a = tab('a', { limits: { maxEntries: 2, maxBytes: 100 } });
    await stage(a, 'other', { entryId: 'other' });
    // A tab killed between creating journal.json and closing its writable leaves it empty.
    killTabAt((path, step) => path.endsWith('journal.json') && step === 'close');
    await expect(stage(a, 'first-bytes')).rejects.toThrow();
    storage.storage.fault = undefined;
    locks.closeTab('a');
    a.dispose();
    expect(await partitionMeta()).toMatchObject({ action: { kind: 'create' } });
    expect(storage.root.files().filter((path) => path.endsWith('journal.json'))).toHaveLength(2);
    expect(() => journalOf(FILE_ID)).toThrow();
    expect(dataFiles()).toHaveLength(2);

    const reloaded = tab('a2', { limits: { maxEntries: 2, maxBytes: 100 } });
    expect((await reloaded.list()).map((e) => e.entryId)).toEqual(['other']);
    const restaged = await stage(reloaded, 'second');
    expect(restaged.entry).toMatchObject({ entryId: FILE_ID, phase: 'staged' });
    expect(await reloaded.process(FILE_ID)).toMatchObject({ status: 'published' });
    expect(await reloaded.usage()).toEqual({ entries: 2, bytes: 5 });

    // A journal that committed and later reads as damaged is never rebuilt or dropped: the partition refuses.
    journalOf('other').content = new TextEncoder().encode('{"journalVer');
    await expect(reloaded.reclaim()).rejects.toBeInstanceOf(OfflineQueueError);
    expect(dataFiles()).toEqual([expect.stringMatching(/\/g1\.bin$/)]);
  });

  it('retries an ambiguous upload after reload with the same recorded key', async () => {
    let fail = true;
    const keys: string[] = [];
    const uploader: OfflineQueueUploader = {
      async upload(input) {
        keys.push(input.idempotencyKey);
        if (fail) throw new TypeError('fetch failed');
        return { fileId: input.fileId, versionId: 'ver_1' };
      },
    };
    await stage(tab('a', { uploader }), 'v1', { idempotencyKey: 'test-replay-key-0001' });
    expect(await tab('a', { uploader }).process(FILE_ID)).toMatchObject({
      status: 'provisional',
      reason: 'ambiguous',
      entry: { state: 'provisional', pending: { stage: 'upload', reason: 'ambiguous' } },
    });

    fail = false;
    const reloaded = tab('a2', { uploader });
    expect((await reloaded.list())[0]).toMatchObject({ phase: 'uploading', state: 'provisional' });
    expect(await reloaded.process(FILE_ID)).toMatchObject({ status: 'published' });
    expect(keys[0]).toMatch(/^test-replay-key-0001:op_/);
    expect(keys).toEqual([keys[0], keys[0]]);
  });

  it('records a fresh key before replaying a session the server confirmed expired', async () => {
    const keys: string[] = [];
    const uploader: OfflineQueueUploader = {
      async upload(input) {
        keys.push(input.idempotencyKey);
        if (keys.length === 1) throw createUploadSessionEndedError('ups_1', 'expired');
        return { fileId: input.fileId, versionId: 'ver_1' };
      },
    };
    await stage(tab('a', { uploader }), 'v1', { idempotencyKey: 'test-replay-key-0002' });
    expect(await tab('a', { uploader }).process(FILE_ID)).toMatchObject({ status: 'published' });
    expect(keys[0]).toMatch(/^test-replay-key-0002:op_/);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('keeps the key when an error merely carries the session-ended code', async () => {
    const keys: string[] = [];
    const uploader: OfflineQueueUploader = {
      async upload(input) {
        keys.push(input.idempotencyKey);
        if (keys.length === 1) throw Object.assign(new Error('expired'), { code: UPLOAD_SESSION_ENDED_ERROR });
        return { fileId: input.fileId, versionId: 'ver_1' };
      },
    };
    await stage(tab('a', { uploader }), 'v1', { idempotencyKey: 'test-replay-key-0003' });
    expect(await tab('a', { uploader }).process(FILE_ID)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    expect(await tab('a', { uploader }).process(FILE_ID)).toMatchObject({ status: 'published' });
    expect(keys).toEqual([keys[0], keys[0]]);
  });

  it('keeps a custom uploader result that names an ended session provisional', async () => {
    const verify = vi.fn(async () => ({ verified: true as const }));
    const uploader: OfflineQueueUploader = {
      async upload(input) {
        return { fileId: input.fileId, versionId: 'ver_1', status: 'aborted' } as unknown as Awaited<ReturnType<OfflineQueueUploader['upload']>>;
      },
    };
    await stage(tab('a', { uploader, hooks: { verify } }), 'v1');
    expect(await tab('a', { uploader, hooks: { verify } }).process(FILE_ID)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    expect(verify).not.toHaveBeenCalled();
  });

  it('keeps an ambiguous or rejected verification provisional across reload and in completion notifications', async () => {
    let outcome: () => Promise<{ verified: true } | { verified: false; reason: string }> = async () => {
      throw new Error('verifier offline');
    };
    const publish = vi.fn(async () => ({}));
    const hooks: OfflineQueueHooks = { verify: () => outcome(), publish: { run: publish } };
    const a = tab('a', { hooks });
    const staged = await stage(a);
    const events: string[] = [];
    a.subscribe((event) => events.push(`${event.type}:${event.entry.phase}`));
    let settled = false;
    void a.whenSettled(FILE_ID, staged.entry.generation).then(() => (settled = true), () => (settled = true));

    expect(await a.process(FILE_ID)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    const reloaded = tab('a2', { hooks });
    expect((await reloaded.list())[0]).toMatchObject({ phase: 'verifying', state: 'provisional', pending: { stage: 'verification' } });
    expect(settled).toBe(false);
    expect(events).toContain('provisional:verifying');
    expect(events.every((e) => e.startsWith('provisional:'))).toBe(true);

    outcome = async () => ({ verified: false, reason: 'checksum mismatch' });
    const rejected = reloaded.whenSettled(FILE_ID, 1);
    expect(await reloaded.process(FILE_ID)).toMatchObject({ status: 'provisional', reason: 'rejected', entry: { state: 'provisional' } });
    await expect(rejected).rejects.toMatchObject({ code: 'FILEFN_QUEUE_REJECTED' });
    expect(publish).not.toHaveBeenCalled();
  });

  it('never retries an unconfirmed publication without reconciliation, and shows one result once reconciled', async () => {
    const run = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await stage(tab('a', { hooks: { publish: { run } } }));
    expect(await tab('a', { hooks: { publish: { run } } }).process(FILE_ID)).toMatchObject({ reason: 'ambiguous' });

    const reloaded = tab('a2', { hooks: { publish: { run } } });
    expect(await reloaded.process(FILE_ID)).toMatchObject({ status: 'provisional', reason: 'needs-reconcile' });
    expect(run).toHaveBeenCalledTimes(1);
    await expect(reloaded.stage({ policy: 'p', file: new Blob(['v2']), fileId: FILE_ID })).resolves.toMatchObject({
      status: 'refused',
      reason: 'publication-pending',
    });

    const published: string[] = [];
    reloaded.subscribe((event) => event.type === 'published' && published.push(event.entry.operationId));
    const [unconfirmed] = await reloaded.list();
    await reloaded.reconcile(FILE_ID, 1, { published: true, result: { recordId: 'rec-1' }, attemptId: unconfirmed.publicationAttemptId! });
    await reloaded.processAll();
    const entries = await reloaded.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ state: 'published', publication: { result: { recordId: 'rec-1' } } });
    expect(published).toHaveLength(1);
    expect(dataFiles()).toEqual([]);
  });

  it('asks the reconcile hook before running publication again after a crash, with the same operation identity', async () => {
    const hanging = deferred<{ result?: unknown }>();
    const firstRun = vi.fn((_ctx: { operationId: string }) => hanging.promise);
    const a = tab('a', { hooks: { publish: { run: firstRun } } });
    await stage(a);
    const running = a.process(FILE_ID);
    await vi.waitFor(() => expect(firstRun).toHaveBeenCalledTimes(1));
    locks.closeTab('a');
    a.dispose();
    await expect(running).rejects.toMatchObject({ code: 'FILEFN_QUEUE_DISPOSED' });

    const reconcile = vi.fn(async () => ({ published: false as const }));
    const secondRun = vi.fn(async (_ctx: { operationId: string }) => ({ result: 'ok' }));
    const b = tab('b', { hooks: { publish: { run: secondRun, reconcile } } });
    expect(await b.process(FILE_ID)).toMatchObject({ status: 'published' });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(secondRun.mock.calls[0][0].operationId).toBe(firstRun.mock.calls[0][0].operationId);
  });

  it('finishes an interrupted cleanup after reload without publishing again', async () => {
    const run = vi.fn(async () => ({}));
    let journalWrites = 0;
    storage.storage.fault = (path, step) => {
      // Journal writes: staged, uploading, uploaded, verified, publishing, published, then cleanup (the 7th).
      if (path.endsWith('journal.json') && step === 'close' && ++journalWrites === 7) throw new Error('crash');
    };
    await stage(tab('a', { hooks: { publish: { run } } }));
    await expect(tab('a', { hooks: { publish: { run } } }).process(FILE_ID)).rejects.toThrow('crash');
    storage.storage.fault = undefined;
    expect(journalRecord(FILE_ID).current.dataRemoved).toBeUndefined();

    const reloaded = tab('a2', { hooks: { publish: { run } } });
    expect((await reloaded.list())[0]).toMatchObject({ state: 'published' });
    await reloaded.processAll();
    expect(run).toHaveBeenCalledTimes(1);
    expect(dataFiles()).toEqual([]);
    expect(journalRecord(FILE_ID).current.dataRemoved).toBe(true);
  });
});

describe('principal partitions', () => {
  it('keeps one principal’s entries invisible and untouchable to another, and returns them to their owner', async () => {
    const alice = tab('a');
    await stage(alice);
    alice.dispose();

    // Same tab, new account.
    const bobUploader = recordingUploader();
    const bob = tab('a', { partition: BOB, uploader: bobUploader });
    expect(await bob.list()).toEqual([]);
    expect(await bob.get(FILE_ID)).toBeNull();
    expect(await bob.process(FILE_ID)).toEqual({ status: 'not-found' });
    expect(await bob.cancel(FILE_ID)).toBe(false);
    await expect(bob.hold(FILE_ID, 1)).rejects.toMatchObject({ code: 'FILEFN_QUEUE_NOT_FOUND' });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} });
    expect(await bob.getPendingLocalDescriptor(FILE_ID)).toBeNull();
    await bob.processAll();
    await bob.reclaim();
    expect(bobUploader.calls).toEqual([]);

    // A second tab still signed in as Alice keeps working on her entry.
    const aliceAgain = tab('b');
    expect(await aliceAgain.list()).toMatchObject([{ entryId: FILE_ID, state: 'provisional' }]);
    expect(await aliceAgain.process(FILE_ID)).toMatchObject({ status: 'published' });
  });

  it.each([
    [{ serviceId: 'a', principal: { kind: 'user', principalId: 'b:c' } }, { serviceId: 'a:b', principal: { kind: 'user', principalId: 'c' } }],
    [{ serviceId: 's', principal: { kind: 'user', principalId: 'x' } }, { serviceId: 's', principal: { kind: 'guest', namespace: 'x' } }],
    [{ serviceId: 's', principal: { kind: 'user', principalId: 'x' } }, { serviceId: 's', principal: { kind: 'user', principalId: 'x', tenantId: 't' } }],
  ] as Array<[OfflineQueuePartition, OfflineQueuePartition]>)('separates overlapping identifiers %j and %j', async (first, second) => {
    await stage(tab('a', { partition: first }));
    expect(await tab('a', { partition: second }).list()).toEqual([]);
    expect(await tab('a', { partition: first }).list()).toHaveLength(1);
  });

  it('fences late upload and hook results of a disposed principal’s queue', async () => {
    const upload = deferred<{ fileId: string; versionId: string }>();
    const publish = vi.fn(async () => ({}));
    const uploadLate = vi.fn(() => upload.promise);
    const alice = tab('a', { uploader: { upload: uploadLate }, hooks: { publish: { run: publish } } });
    await stage(alice);
    const running = alice.process(FILE_ID);
    // The uploading journal is committed and the request is out.
    await vi.waitFor(() => expect(uploadLate).toHaveBeenCalledTimes(1));
    const journalBefore = storage.root.files();
    alice.dispose();
    tab('a', { partition: BOB });
    upload.resolve({ fileId: FILE_ID, versionId: 'ver_late' });
    await expect(running).rejects.toMatchObject({ code: 'FILEFN_QUEUE_DISPOSED' });
    expect(publish).not.toHaveBeenCalled();
    expect(storage.root.files()).toEqual(journalBefore);
    expect(await tab('a3').get(FILE_ID)).toMatchObject({ phase: 'uploading', state: 'provisional' });
    await expect(alice.list()).rejects.toMatchObject({ code: 'FILEFN_QUEUE_DISPOSED' });
  });

  it('quarantines unscoped legacy uploads until migrated with ownership evidence', async () => {
    const legacy = await (await storage.root.getDirectoryHandle('filefn-pending-uploads', { create: true }))
      .getDirectoryHandle('offline_1731000000000_legacy001', { create: true });
    const data = await (await legacy.getFileHandle('data.bin', { create: true })).createWritable();
    await data.write(new TextEncoder().encode('old bytes').buffer);
    await data.close();
    const meta = await (await legacy.getFileHandle('metadata.json', { create: true })).createWritable();
    await meta.write(JSON.stringify({ uploadSessionId: 'offline_1731000000000_legacy001', fileId: FILE_ID, policy: 'p', fileName: 'old.txt', size: 9, mimeType: 'text/plain', createdAt: '2026-11-01T00:00:00.000Z', retryCount: 0, metadataVersion: 2 }));
    await meta.close();
    const uploader = recordingUploader();
    const queue = tab('a', { uploader });

    expect(await queue.list()).toEqual([]);
    await queue.processAll();
    expect(uploader.calls).toEqual([]);
    expect(await queue.listLegacyUploads()).toMatchObject([{ uploadSessionId: 'offline_1731000000000_legacy001', fileId: FILE_ID }]);
    await expect(queue.migrateLegacyUpload('offline_1731000000000_legacy001', {} as never)).rejects.toMatchObject({
      code: 'FILEFN_QUEUE_MIGRATION_UNVERIFIED',
    });

    expect(await queue.migrateLegacyUpload('offline_1731000000000_legacy001', { ownershipVerified: true })).toMatchObject({ status: 'staged' });
    expect(await queue.listLegacyUploads()).toEqual([]);
    expect(await queue.process(FILE_ID)).toMatchObject({ status: 'published' });
    expect(uploader.calls).toMatchObject([{ fileId: FILE_ID, body: 'old bytes' }]);
  });
});

describe('capacity and reclamation', () => {
  it('refuses new work past the entry and byte limits after reclaiming what it safely can', async () => {
    const queue = tab('a', { limits: { maxEntries: 2, maxBytes: 10 } });
    await stage(queue, 'aaaa', { entryId: 'one' });
    await stage(queue, 'bbbb', { entryId: 'two' });
    expect(await queue.stage({ policy: 'p', file: new Blob(['c']), entryId: 'three' })).toMatchObject({
      status: 'refused',
      reason: 'capacity',
      limit: 'entries',
      usage: { entries: 2, bytes: 8 },
    });
    expect(await queue.stage({ policy: 'p', file: new Blob(['ccccccc']), entryId: 'one' })).toMatchObject({ limit: 'bytes' });

    // A published entry is reclaimed under pressure; provisional ones never are.
    expect(await queue.process('one')).toMatchObject({ status: 'published' });
    expect(await queue.stage({ policy: 'p', file: new Blob(['cc']), entryId: 'three' })).toMatchObject({ status: 'staged' });
    expect((await queue.list()).map((e) => e.entryId).sort()).toEqual(['three', 'two']);
  });

  it('reclaims orphaned data and expired published entries but keeps provisional ones', async () => {
    const queue = tab('a', { terminalRetentionMs: 0 });
    await stage(queue, 'keep', { entryId: 'pending' });
    await stage(queue, 'done', { entryId: 'done' });
    await queue.process('done');
    // Data the pending entry's journal does not name is orphaned.
    const pendingDir = journalOf('pending');
    const entryDir = [...(await partitionDir()).entries.values()].find(
      (dir) => dir instanceof MemoryDirectory && dir.entries.get('journal.json') === pendingDir,
    ) as MemoryDirectory;
    await writeCommitted(entryDir, 'g0.bin', 'orphan');

    expect(await queue.reclaim()).toEqual({ removedEntries: 1, removedFiles: 1, freedBytes: 6 });
    expect((await queue.list()).map((e) => e.entryId)).toEqual(['pending']);
    expect(dataFiles()).toHaveLength(1);

    // A directory with no journal and no pending action is not the queue's: reads fail closed instead of removing it.
    await writeCommitted(await (await partitionDir()).getDirectoryHandle('e_orphan', { create: true }), 'g1.bin', 'orphan');
    await expect(queue.reclaim()).rejects.toMatchObject({ code: 'FILEFN_QUEUE_STORAGE_UNAVAILABLE' });
    expect(dataFiles()).toHaveLength(2);
  });

  it('reports quota exhaustion as a typed refusal and keeps pending work', async () => {
    const queue = tab('a');
    await stage(queue, 'first', { entryId: 'first' });
    storage.storage.fault = (path, step) => {
      if (path.endsWith('.bin') && step === 'write') throw quotaExceeded();
    };
    expect(await queue.stage({ policy: 'p', file: new Blob(['second']), entryId: 'second' })).toMatchObject({
      status: 'refused',
      reason: 'capacity',
      limit: 'quota',
    });
    storage.storage.fault = undefined;
    expect((await queue.list()).map((e) => e.entryId)).toEqual(['first']);
    expect(dataFiles()).toHaveLength(1);
  });
});

describe('Web Locks', () => {
  it('fails closed without Web Locks or a coordinator and leaves staged work for later', async () => {
    await stage(tab('a'));
    const root = storage.root;
    const unlocked = open({ partition: ALICE, currentPrincipal: () => ALICE.principal, uploader: recordingUploader(), getRoot: async () => root });
    expect(unlocked.capabilities()).toEqual({ durable: false, storage: 'custom', locks: 'unavailable', reason: 'locks-unavailable' });
    expect(await unlocked.stage({ policy: 'p', file: new Blob(['x']) })).toEqual({ status: 'refused', reason: 'locks-unavailable' });
    await expect(unlocked.list()).rejects.toMatchObject({ code: 'FILEFN_QUEUE_LOCKS_UNAVAILABLE' });
    await expect(unlocked.process(FILE_ID)).rejects.toMatchObject({ code: 'FILEFN_QUEUE_LOCKS_UNAVAILABLE' });
    expect(await tab('b').list()).toMatchObject([{ entryId: FILE_ID, state: 'provisional' }]);
  });

  it('uses navigator.locks for every journal write and replay claim when present', async () => {
    const webLocks = new SharedLockManager();
    vi.stubGlobal('navigator', { locks: webLocks.forTab('page') });
    const root = storage.root;
    const queue = open({ partition: ALICE, currentPrincipal: () => ALICE.principal, uploader: recordingUploader(), coordinator: locks.forTab('unused'), getRoot: async () => root });
    expect(queue.capabilities()).toMatchObject({ durable: true, locks: 'web-locks' });
    await stage(queue);
    await queue.process(FILE_ID);
    expect(locks.requests).toEqual([]);
    expect(webLocks.requests.some((name) => name.includes(':entry:'))).toBe(true);
    expect(new Set(webLocks.requests.filter((name) => !name.includes(':entry:'))).size).toBe(1);
  });
});


describe('verification and publication boundaries', () => {
  it('leaves a generation provisional in an instance that lacks the hooks it was staged with', async () => {
    const verify = vi.fn(async () => ({ verified: true as const }));
    const run = vi.fn(async () => ({}));
    const withHooks = tab('a', { hooks: { verify, publish: { run } } });
    await stage(withHooks);
    const bare = tab('b');
    expect(await bare.process(FILE_ID)).toMatchObject({
      status: 'provisional',
      reason: 'hook-unavailable',
      entry: { phase: 'uploaded', state: 'provisional' },
    });
    expect(await tab('c', { hooks: { verify } }).process(FILE_ID)).toMatchObject({ reason: 'hook-unavailable', entry: { phase: 'verified' } });
    expect(run).not.toHaveBeenCalled();
    expect(await withHooks.process(FILE_ID)).toMatchObject({ status: 'published' });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('fences reconcile and hold against a publication another tab is running, and publishes once', async () => {
    const hanging = deferred<{ result?: unknown }>();
    const run = vi.fn(() => hanging.promise);
    const a = tab('a', { hooks: { publish: { run } } });
    const b = tab('b', { hooks: { publish: { run } } });
    const { entry } = await stage(a);
    const published: string[] = [];
    for (const queue of [a, b]) queue.subscribe((event) => event.type === 'published' && published.push(event.entry.operationId));
    const running = a.process(FILE_ID);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));

    await expect(b.reconcile(FILE_ID, entry.generation, { published: true, attemptId: 'pub_unknown' })).rejects.toMatchObject({
      code: 'FILEFN_QUEUE_BUSY',
    });
    expect(await b.hold(FILE_ID, entry.generation)).toEqual({ status: 'refused', reason: 'publication-started', phase: 'publishing' });
    await expect(b.reconcile(FILE_ID, entry.generation, {} as never)).rejects.toMatchObject({ code: 'FILEFN_QUEUE_INVALID_INPUT' });

    hanging.resolve({ result: 'linked' });
    expect(await running).toMatchObject({ status: 'published', entry: { publication: { result: 'linked' } } });
    expect(published).toEqual([entry.operationId]);
    expect(await b.hold(FILE_ID, entry.generation)).toMatchObject({ status: 'refused', reason: 'final' });
  });
});


describe('parallel admissions of one upload step', () => {
  it('keeps the dispatched mark when a parallel admission of the same step sent its request', async () => {
    let principal = ALICE.principal;
    let armed = false;
    const firstReturned = deferred<void>();
    const releaseFirst = deferred<void>();
    const inner = locks.forTab('a');
    const coordinator: OfflineQueueOptions['coordinator'] = {
      async request(name, options, callback) {
        const hold = armed && !name.includes(':entry:') && !name.includes(':admission:') && !name.startsWith('filefn-offline-legacy:');
        if (hold) armed = false;
        const result = await inner.request(name, options, callback);
        if (hold) {
          firstReturned.resolve();
          await releaseFirst.promise;
        }
        return result;
      },
    };
    const sent: string[] = [];
    const uploader: OfflineQueueUploader = {
      async upload(input) {
        armed = true;
        // The first admission marks the generation; its coordinator return is held back.
        const first = input.assertPrincipal();
        void first.catch(() => {});
        await firstReturned.promise;
        // A parallel admission of the same step passes and sends its request.
        await input.assertPrincipal();
        sent.push('second');
        // Then the account switches before the first admission's final check.
        principal = BOB.principal;
        releaseFirst.resolve();
        await first;
        sent.push('first');
        return { fileId: input.fileId, versionId: 'ver_1' };
      },
    };
    const a = tab('a', { uploader, coordinator, currentPrincipal: () => principal });
    await stage(a);
    expect(await a.process(FILE_ID)).toMatchObject({ status: 'stopped', reason: 'principal-mismatch' });
    expect(sent).toEqual(['second']);
    principal = ALICE.principal;
    // A request went out under the replay key: the generation, bytes and key stay.
    await expect(a.abortStaged(FILE_ID, 1)).rejects.toMatchObject({ code: 'FILEFN_QUEUE_UPLOAD_STARTED' });
    expect(await a.get(FILE_ID)).toMatchObject({ generation: 1 });
    a.dispose();
  });

  it('withdraws the mark once every parallel admission of the step refused before sending', async () => {
    let principal = ALICE.principal;
    let held = 0;
    const returned = [deferred<void>(), deferred<void>()];
    const release = [deferred<void>(), deferred<void>()];
    const inner = locks.forTab('a');
    const coordinator: OfflineQueueOptions['coordinator'] = {
      async request(name, options, callback) {
        const partition = !name.includes(':entry:') && !name.includes(':admission:') && !name.startsWith('filefn-offline-legacy:');
        const slot = partition && armed && held < 2 ? held++ : -1;
        const result = await inner.request(name, options, callback);
        if (slot >= 0) {
          returned[slot].resolve();
          await release[slot].promise;
        }
        return result;
      },
    };
    let armed = false;
    const sent: string[] = [];
    const uploader: OfflineQueueUploader = {
      async upload(input) {
        armed = true;
        // Both admissions of the step commit (the first marks); their coordinator returns are held back.
        const first = input.assertPrincipal();
        void first.catch(() => {});
        await returned[0].promise;
        const second = input.assertPrincipal();
        void second.catch(() => {});
        await returned[1].promise;
        // The account switches: the first refuses while the second is still running, then the second refuses.
        principal = BOB.principal;
        release[0].resolve();
        await first.catch(() => {});
        release[1].resolve();
        await second;
        sent.push('sent');
        return { fileId: input.fileId, versionId: 'ver_1' };
      },
    };
    const a = tab('a', { uploader, coordinator, currentPrincipal: () => principal });
    await stage(a);
    expect(await a.process(FILE_ID)).toMatchObject({ status: 'stopped', reason: 'principal-mismatch' });
    expect(sent).toEqual([]);
    principal = ALICE.principal;
    // Nothing was sent: the abort removes the generation.
    expect(await a.abortStaged(FILE_ID, 1)).toBe(true);
    expect(await a.list()).toEqual([]);
    a.dispose();
  });
});
