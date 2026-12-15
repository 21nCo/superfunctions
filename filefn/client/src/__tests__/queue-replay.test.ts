import { describe, expect, it } from 'vitest';
import * as entries from '../offline/queue-entries.js';
import * as lifecycle from '../offline/queue-lifecycle.js';
import * as storage from '../offline/queue-storage.js';
import * as migration from '../offline/queue-migration.js';
import * as replay from '../offline/queue-replay.js';
import type { QueueContext } from '../offline/queue-context.js';
import {
  OfflineQueueError,
  type OfflineQueueDirectoryHandle,
  type OfflineQueuePrincipal,
  type OfflineQueueUploader,
} from '../offline/queue-contract.js';
import {
  CREDENTIALS_UNAVAILABLE_ERROR,
  normalizeOfflineQueuePartition,
  partitionIdentity,
  type GenerationState,
  type JournalRecord,
} from '../offline/queue-support.js';
import { createHttpClient } from '../client.js';
import { UploadManager } from '../upload-manager.js';
import { MemFs, lockManager } from './helpers/queue-memfs.js';

const ALICE: OfflineQueuePrincipal = { kind: 'user', principalId: 'test-alice', tenantId: 'test-tenant' };
const BOB: OfflineQueuePrincipal = { kind: 'user', principalId: 'test-bob', tenantId: 'test-tenant' };
const ENTRY = 'test-entry';
const SCOPE = 'rs_test-replay-scope';
const OTHER_SCOPE = 'rs_test-other-scope';
const VERSION = 'ver_test0001';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A queue whose staging, lifecycle, storage, migration and replay functions are all the real ones. */
function makeQueue(uploader: OfflineQueueUploader, maxUploadAttempts = 3) {
  const fs = new MemFs();
  let principal = ALICE;
  const partition = normalizeOfflineQueuePartition({ serviceId: 'test-file-service', principal: ALICE });
  const coordinator = lockManager();
  const queue = {
    ...entries,
    ...lifecycle,
    ...storage,
    ...migration,
    ...replay,
    options: { currentPrincipal: async () => principal, uploader },
    partition,
    identity: partitionIdentity(partition),
    instanceId: 'test-instance',
    rootDirName: 'test-queue',
    legacyRootDirName: 'test-legacy',
    coordinator,
    getRoot: async () => fs.root,
    limits: { maxEntries: 100, maxBytes: 1 << 20 },
    terminalRetentionMs: 1e9,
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

const current = (queue: QueueContext): Promise<GenerationState | null> =>
  queue.transact(async (root) => (await queue.readEntry(root, ENTRY))?.record.current ?? null);

const stageInput = { policy: 'default', file: new Blob(['abc']), entryId: ENTRY, fileName: 'test.txt', mimeType: 'text/plain' };

/**
 * The built-in transport's shape: credentials are read under `checkPrincipal`
 * and every request is admitted by `assertPrincipal` right before it is sent.
 */
function builtInUploader(sent: string[]): OfflineQueueUploader {
  const send = (async (url: string | URL | Request) => {
    sent.push(String(url));
    throw new Error('test-no-server');
  }) as typeof fetch;
  return {
    replayScope: async () => SCOPE,
    upload: async (input) => {
      const http = createHttpClient(
        { baseUrl: 'https://api.test/files', fetch: send, retryOptions: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 } },
        {
          beforeSend: input.assertPrincipal,
          authHeaders: async () => {
            await input.checkPrincipal();
            return { authorization: 'Bearer test-token' };
          },
        },
      );
      const manager = new UploadManager(http);
      manager.bindAbortSignal(input.signal);
      return manager.startUpload(input, undefined, { scope: input.replayScope! });
    },
  };
}

/** A custom uploader that admits two part requests in parallel. */
function parallelUploader(sent: string[]): OfflineQueueUploader {
  return {
    upload: async (input) => {
      await input.checkPrincipal();
      await Promise.all(
        ['part-1', 'part-2'].map(async (part) => {
          await input.assertPrincipal();
          sent.push(`${part}:${input.idempotencyKey}`);
        }),
      );
      return { fileId: input.fileId, versionId: VERSION };
    },
  };
}

describe('offline replay admission', () => {
  const uploaders = { 'built-in': [builtInUploader, 1], 'parallel custom': [parallelUploader, 2] } as const;
  const cases = (['abort', 'principal switch'] as const).flatMap((refusal) =>
    (Object.keys(uploaders) as Array<keyof typeof uploaders>).map((kind) => [kind, refusal] as const),
  );

  it.each(cases)(
    'offline-abort-before-stage-return-races-replay: %s uploader, %s after the provisional dispatch sends nothing and the staging abort removes the generation',
    async (kind, refusal) => {
      const sent: string[] = [];
      const [make, admissions] = uploaders[kind];
      const settledUploads: Promise<unknown>[] = [];
      const inner = make(sent);
      const { queue, switchTo } = makeQueue({
        ...inner,
        upload: (input) => {
          const running = inner.upload(input);
          settledUploads.push(running.catch(() => {}));
          return running;
        },
      });

      // The staging call keeps its admission lock and abort listener after its hold is released, until it returns.
      const released = deferred();
      const returnGate = deferred();
      const endAdmission = queue.endAdmission;
      queue.endAdmission = async function (this: QueueContext, ...args: Parameters<QueueContext['endAdmission']>) {
        const outcome = await endAdmission.apply(this, args);
        released.resolve();
        await returnGate.promise;
        return outcome;
      };
      // Pause every guard that starts after the dispatch mark committed: the last check before a request goes out.
      let marked = false;
      let pausedGuards = 0;
      const paused = deferred();
      const resume = deferred();
      const writeRecord = queue.writeRecord;
      queue.writeRecord = async function (this: QueueContext, dir: OfflineQueueDirectoryHandle, record: JournalRecord) {
        await writeRecord.call(this, dir, record);
        if (record.current.dispatched) marked = true;
      };
      const guardPrincipal = queue.guardPrincipal;
      queue.guardPrincipal = async function (this: QueueContext, signal: AbortSignal) {
        if (marked) {
          pausedGuards += 1;
          if (pausedGuards === admissions) paused.resolve();
          await resume.promise;
        }
        return guardPrincipal.call(this, signal);
      };

      const admission = new AbortController();
      const staging = queue.stageAdmitted(stageInput, admission.signal);
      await released.promise;
      const pass = new AbortController();
      const processing = queue.process(ENTRY, { signal: pass.signal });
      await paused.promise;
      expect((await current(queue))?.dispatched).toBe(true);

      if (refusal === 'abort') pass.abort();
      else switchTo(BOB);
      resume.resolve();
      await Promise.all(settledUploads);
      expect(await processing).toEqual({
        status: 'stopped',
        reason: refusal === 'abort' ? 'aborted' : 'principal-mismatch',
      });
      switchTo(ALICE);
      // The refused admission withdrew its mark and used no attempt.
      const after = await current(queue);
      expect(after).toMatchObject({ generation: 1, attempts: 0 });
      expect(after?.dispatched).toBeUndefined();

      admission.abort();
      returnGate.resolve();
      const result = await staging;
      expect(result).toEqual({ status: 'cancelled', entryId: ENTRY, generation: 1 });
      expect(await current(queue)).toBeNull();
      expect(sent).toEqual([]);
    },
  );

  it('keeps the generation for reconciliation once the dispatch mark stands when the staging abort arrives', async () => {
    const sent: string[] = [];
    const { queue } = makeQueue(parallelUploader(sent));
    const staged = await queue.stage(stageInput);
    if (staged.status !== 'staged') throw new Error(staged.status);
    const resume = deferred();
    const paused = deferred();
    let marked = false;
    const writeRecord = queue.writeRecord;
    queue.writeRecord = async function (this: QueueContext, dir: OfflineQueueDirectoryHandle, record: JournalRecord) {
      await writeRecord.call(this, dir, record);
      if (record.current.dispatched) marked = true;
    };
    const guardPrincipal = queue.guardPrincipal;
    queue.guardPrincipal = async function (this: QueueContext, signal: AbortSignal) {
      if (marked) {
        paused.resolve();
        await resume.promise;
      }
      return guardPrincipal.call(this, signal);
    };
    const processing = queue.process(ENTRY);
    await paused.promise;
    await expect(queue.abortStaged(ENTRY, 1)).rejects.toMatchObject({ code: 'FILEFN_QUEUE_UPLOAD_STARTED' });
    resume.resolve();
    expect(await processing).toMatchObject({ status: 'published', entry: { generation: 1 } });
    expect(sent).toHaveLength(2);
  });
});

describe('offline replay scope refusals', () => {
  it('offline-scope-refusal-consumes-replay-attempts: refusals beyond maxUploadAttempts use no attempt and the right account sends once under the same key', async () => {
    const sends: Array<{ key: string; scope: string | undefined }> = [];
    const scopes: Array<() => Promise<string>> = [
      async () => SCOPE,
      async () => {
        throw Object.assign(new Error('test-no-account'), { code: 'FILEFN_REPLAY_SCOPE_UNCONFIRMED' });
      },
      async () => OTHER_SCOPE,
      async () => SCOPE,
      async () => {
        throw Object.assign(new Error('test-no-account'), { code: 'FILEFN_REPLAY_SCOPE_UNCONFIRMED' });
      },
      async () => SCOPE,
    ];
    const uploads: Array<() => Promise<void>> = [
      async () => {
        throw new Error('test-network');
      },
      async () => {
        throw new OfflineQueueError(CREDENTIALS_UNAVAILABLE_ERROR, 'test-no-credentials');
      },
      async () => {},
    ];
    let resolved = 0;
    let uploaded = 0;
    const { queue } = makeQueue(
      {
        replayScope: () => scopes[resolved++]!(),
        upload: async (input) => {
          const step = uploads[uploaded++]!;
          await input.checkPrincipal();
          await step();
          await input.assertPrincipal();
          sends.push({ key: input.idempotencyKey, scope: input.replayScope });
          return { fileId: input.fileId, versionId: VERSION };
        },
      },
      2,
    );
    const staged = await queue.stage(stageInput);
    if (staged.status !== 'staged') throw new Error(staged.status);

    // The first upload journals the scope with the replay identity and fails ambiguously: one attempt.
    expect(await queue.process(ENTRY)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    const { idempotencyKey } = (await current(queue))!.replay;
    expect(await current(queue)).toMatchObject({ attempts: 1, replay: { scope: SCOPE } });

    // No account, another account's scope, then missing credentials: more refusals than the attempt limit.
    for (const _ of [1, 2, 3, 4]) {
      expect(await queue.process(ENTRY)).toMatchObject({ status: 'provisional', reason: 'scope-unconfirmed' });
      expect(await current(queue)).toMatchObject({ attempts: 1, phase: expect.stringMatching(/^(staged|uploading)$/) });
    }
    expect(sends).toEqual([]);

    expect(await queue.process(ENTRY)).toMatchObject({ status: 'published', entry: { generation: 1 } });
    expect(sends).toEqual([{ key: idempotencyKey, scope: SCOPE }]);
    expect(resolved).toBe(scopes.length);
    expect(await current(queue)).toMatchObject({ attempts: 1, replay: { idempotencyKey, scope: SCOPE, retiredKeys: [] } });
  });
});
