import type { Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter, STORAGE_TARGET_NOT_CONFIGURED } from '@superfunctions/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEventEmitter, createFileFn, createPolicyRegistry, createProcessingJobHandler, createProcessingRoutes, createProcessingService,
  deferProcessing, type FileArtifactRecord, type FileFnConfig, type Processor,
} from '../src/index.js';
import type { StoredFileVersionRecord } from '../src/files/service.js';
import type { UploadSession } from '../src/upload-sessions/service.js';
import { processAndSettle } from './helpers/processing-settled.js';
import { uploadText } from './local-storage-harness.js';
import { createInspectableMemoryStorage, type MemoryObjects } from './workers/memory-storage.js';

const owner = { principalId: 'owner', tenantId: 'tenant' };
const namespace = 'filefn';
const original = 'first bytes';
const replacement = 'replacement bytes';
const missingTarget = {
  code: STORAGE_TARGET_NOT_CONFIGURED,
  status: 500,
  message: 'The storage target of this file version is not configured',
};

function where(field: string, value: string) {
  return [{ field, operator: 'eq' as const, value }];
}

function bucket(target: string) {
  const { storage, objects } = createInspectableMemoryStorage();
  storage.capabilities = { ...storage.capabilities, signedDownloadUrls: true };
  storage.signDownloadUrl = vi.fn(async ({ key }) => ({ url: `https://${target}.test/${key}` }));
  return { storage, objects };
}

function setup(overrides: Partial<FileFnConfig> = {}) {
  const database = memoryAdapter();
  const durable = bucket('durable');
  const temporary = bucket('temporary');
  const storage = createRoutedStorageAdapter({ adapters: { durable: durable.storage, temporary: temporary.storage } });
  const start = (options: Partial<FileFnConfig> = {}) => createFileFn({
    database,
    storage,
    namespace,
    policies: [
      { name: 'keep', storageTarget: 'durable' },
      { name: 'stage', storageTarget: 'temporary' },
    ],
    auth: { required: true, resolveSession: async () => owner },
    ...overrides,
    ...options,
  });
  const fileFn = start();
  const upload = (text: string, policy = 'keep', fileId?: string) =>
    uploadText(fileFn, owner, 'note.txt', text, policy, { fileId });
  const version = (versionId: string) => storedVersion(database, versionId);
  const removeVersionTarget = (versionId: string) => database.update({
    model: 'fileVersions', where: where('versionId', versionId), data: { storageTarget: null }, namespace,
  });
  /** Points a version at the stored copy of an equal one, as an earlier server did, and removes its own copy. */
  const share = async (shared: { versionId: string }, source: { versionId: string }, objects: MemoryObjects = durable.objects) => {
    const { storageKey } = await version(source.versionId);
    objects.delete((await version(shared.versionId)).storageKey);
    await database.update({ model: 'fileVersions', where: where('versionId', shared.versionId), data: { storageKey }, namespace });
  };
  const withoutTemporary = (options: Partial<FileFnConfig> = {}) => start({
    storage: createRoutedStorageAdapter({ adapters: { durable: durable.storage } }),
    policies: [{ name: 'keep', storageTarget: 'durable' }],
    ...options,
  });
  return { database, storage, durable, temporary, fileFn, start, upload, version, share, removeVersionTarget, withoutTemporary };
}

async function replace(overrides?: Partial<FileFnConfig>) {
  const fixture = setup(overrides);
  const first = await fixture.upload(original);
  const next = await fixture.upload(replacement, 'stage', first.fileId);
  return { ...fixture, first, next, fileId: first.fileId };
}

const quiet: Partial<FileFnConfig> = { observability: { logger: { error: () => {} } } };

const openUpload = (fileFn: ReturnType<typeof createFileFn>, fileId: string) => fileFn.createUploadSession({
  policy: 'keep', fileId, fileName: 'pending.txt', size: 1, mimeType: 'text/plain',
}, owner);

/** An uploaded file with a second upload that is still open. */
async function withOpenUpload() {
  const fixture = setup();
  const { fileId } = await fixture.upload(original);
  await openUpload(fixture.fileFn, fileId);
  return { ...fixture, fileId };
}

const setOpenUploadStatus = (database: Adapter, status: UploadSession['status']) => database.updateMany({
  model: 'uploadSessions', where: [{ field: 'status', operator: 'ne', value: 'completed' }], data: { status }, namespace,
});

type Query = Parameters<Adapter['findMany']>[0];

/** Runs `action` once, right before the first matching list read. */
function beforeRead(database: Adapter, matches: (query: Query) => boolean, action: () => Promise<unknown>) {
  const findMany = database.findMany.bind(database);
  const spy = vi.spyOn(database, 'findMany').mockImplementation(async (query) => {
    if (matches(query)) {
      spy.mockRestore();
      await action();
    }
    return findMany(query) as never;
  });
}

async function storedVersion(database: Adapter, versionId: string) {
  const row = await database.findOne<StoredFileVersionRecord>({ model: 'fileVersions', where: where('versionId', versionId), namespace });
  if (!row) throw new Error(`Missing stored version ${versionId}`);
  return row;
}

function readText(download: { stream: ReadableStream }) {
  return new Response(download.stream).text();
}

function rowSnapshot(database: Adapter) {
  return Promise.all(['files', 'fileVersions', 'fileShares', 'uploadSessions', 'uploadParts', 'fileArtifacts']
    .map((model) => database.findMany({ model, where: [], namespace })));
}

async function interruptPublication(fixture: ReturnType<typeof setup>) {
  const insert = fixture.database.create.bind(fixture.database);
  const pause = vi.spyOn(fixture.database, 'create').mockImplementation(async (query) => {
    if (query.model === 'fileVersions') throw new Error('test interrupted version insert');
    return insert(query);
  });
  try {
    await expect(fixture.upload(replacement, 'stage')).rejects.toThrow('test interrupted version insert');
  } finally {
    pause.mockRestore();
  }
  const [session] = await fixture.database.findMany<UploadSession>({ model: 'uploadSessions', where: [], namespace });
  expect(session).toMatchObject({ status: 'publishing', completionPublication: { storageTarget: 'temporary' } });
  return session;
}

function sourceReader(sources: string[]): Processor {
  return {
    name: 'read-source',
    supportedMimeTypes: ['text/plain'],
    async process(_input, getData) {
      sources.push(new TextDecoder().decode(await getData()));
      return { success: true, artifacts: [] };
    },
  };
}

const importInput = {
  storageKey: 'imported/note.txt',
  fileName: 'note.txt',
  mimeType: 'text/plain',
  principalId: owner.principalId,
  tenantId: owner.tenantId,
  size: original.length,
  policy: 'stage',
};

describe('version storage targets', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('records each upload target and keeps the original policy on the file', async () => {
    const { fileFn, fileId, first, next, version } = await replace();
    expect(await version(first.versionId)).toMatchObject({ storageTarget: 'durable' });
    expect(await version(next.versionId)).toMatchObject({ storageTarget: 'temporary' });
    expect(await fileFn.services.files.getFile(fileId, owner)).toMatchObject({ policy: 'keep', currentVersionId: next.versionId });
  });

  it.each(['current', 'first'] as const)('serves the %s version from its store through downloads, shares and descriptors', async (which) => {
    const { fileFn, fileId, first, next, version } = await replace();
    const { files, shares } = fileFn.services;
    const isCurrent = which === 'current';
    const versionId = isCurrent ? undefined : first.versionId;
    const target = isCurrent ? 'temporary' : 'durable';
    const { storageKey } = await version(versionId ?? next.versionId);
    const url = `https://${target}.test/${storageKey}`;
    const bytes = isCurrent ? replacement : original;

    expect(await files.getDownloadUrl(fileId, versionId, owner)).toMatchObject({ url });
    expect(await readText(await files.getDownloadStream(fileId, versionId, owner))).toBe(bytes);
    expect(await files.getRenderDescriptor(fileId, { intent: 'download', versionId }, owner)).toMatchObject({
      source: { mode: 'original', url },
    });
    const { token } = await shares.createShareLink({ fileId, versionId }, owner);
    expect(await shares.downloadViaShareLink(token, owner)).toMatchObject({ url });
    expect(await readText(await shares.getDownloadStreamViaShareLink(token, owner))).toBe(bytes);
  });

  it.each(['inline', 'queued', 'backfill'] as const)('reads the replacement from its store during %s processing', async (mode) => {
    const { fileId, next, start } = await replace();
    const sources: string[] = [];
    const jobs: unknown[] = [];
    const processing: FileFnConfig['processing'] = { enabled: true, processors: [sourceReader(sources)] };
    if (mode === 'queued') {
      processing.flowFn = { getQueue: () => ({
        name: 'filefn.processing',
        async add(job) { jobs.push(job); return { jobId: 'test-processing-job' }; },
      }) };
    }
    const server = start({ processing });
    if (mode === 'backfill') {
      await expect(server.services.processing.backfillMissingRenders({ mimeTypes: ['text/plain'] }, owner))
        .resolves.toMatchObject({ triggered: 1, failed: 0 });
    } else if (mode === 'queued') {
      await expect(server.services.processing.triggerProcessingForFile(fileId, owner, next.versionId))
        .resolves.toMatchObject({ enqueued: true });
      expect(jobs).toHaveLength(1);
      await expect(createProcessingJobHandler(server).handle(jobs[0])).resolves.toMatchObject({ status: 'completed' });
    } else {
      await processAndSettle(server, fileId, owner, next.versionId);
    }
    expect(sources).toEqual([replacement]);
  });

  /** A host's own service that passes the process route's trigger on to FileFn, at once or later. */
  function hostService({ database, storage }: Pick<ReturnType<typeof setup>, 'database' | 'storage'>, how: 'at once' | 'later') {
    const sources: string[] = [];
    const started = vi.fn();
    const events = createEventEmitter();
    events.on('processing.started', started);
    const inner = createProcessingService({
      db: database, storage, events, namespace, processors: [sourceReader(sources)], logger: { error() {}, warn() {}, info() {}, debug() {} },
      policies: createPolicyRegistry([{ name: 'keep', storageTarget: 'durable' }]),
    });
    const kept: ReturnType<typeof deferProcessing>[] = [];
    const routes = createProcessingRoutes({
      service: {
        ...inner,
        async triggerProcessing(input, ctx) {
          if (how === 'at once') return inner.triggerProcessing({ ...input }, ctx);
          kept.push(deferProcessing(inner, { ...input }, ctx));
          return { enqueued: false };
        },
      },
      auth: { resolveSession: async () => owner },
    });
    const process = async (fileId: string, versionId: string) => {
      const response = await routes.triggerProcessing(new Request('https://filefn.test/process', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ versionId }),
      }), fileId);
      await kept.shift()?.();
      return response;
    };
    return { inner, process, sources, started };
  }

  it.each(['at once', 'later'] as const)('reads versions with one mark from their own stores when a host service passes the trigger on %s', async (how) => {
    const { fileId, first, next, version, ...fixture } = await replace();
    expect((await version(first.versionId)).generationId).toBe((await version(next.versionId)).generationId);
    const { process, sources } = hostService(fixture, how);

    await process(fileId, first.versionId);
    await vi.waitFor(() => expect(sources).toEqual([original]));
    await process(fileId, next.versionId);
    await vi.waitFor(() => expect(sources).toEqual([original, replacement]));
  });

  it('reads the recorded key in the recorded target, and another key a host gives in the target of the policy', async () => {
    const { fileId, first, next, version, ...fixture } = await replace();
    const { inner, sources } = hostService(fixture, 'at once');
    for (const { versionId } of [next, first]) {
      const { storageKey, size } = await version(versionId);
      await expect(inner.runProcessing({
        fileId, versionId: next.versionId, storageKey, mimeType: 'text/plain', size, fileName: 'note.txt',
      }, owner)).resolves.toMatchObject({ errors: [] });
    }
    expect(sources).toEqual([replacement, original]);
  });

  it.each(['at once', 'later'] as const)('announces no run a host service passes on %s when the recorded target is missing', async (how) => {
    const { fileId, next, database, durable } = await replace();
    const storage = createRoutedStorageAdapter({ adapters: { durable: durable.storage } });
    const { process, sources, started } = hostService({ database, storage }, how);

    if (how === 'later') await expect(process(fileId, next.versionId)).rejects.toMatchObject(missingTarget);
    else expect((await process(fileId, next.versionId)).status).toBe(500);
    expect(started).not.toHaveBeenCalled();
    expect(sources).toEqual([]);
  });

  it('answers no missing target of a file that takes the same IDs while a run is triggered', async () => {
    const { fileId, next, database, durable, version } = await replace();
    const { storageKey } = await version(next.versionId);
    const storage = createRoutedStorageAdapter({ adapters: { durable: durable.storage } });
    const { inner, sources, started } = hostService({ database, storage }, 'at once');
    // The first read binds the run, the second one checks the target.
    const findOne = database.findOne.bind(database);
    let reads = 0;
    vi.spyOn(database, 'findOne').mockImplementation(async (query) => {
      if (query.model === 'fileVersions' && ++reads === 2) {
        for (const model of ['files', 'fileVersions']) {
          await database.updateMany({ model, where: where('fileId', fileId), data: { generationId: 'test-other-generation' }, namespace });
        }
      }
      return findOne(query) as never;
    });

    await expect(inner.triggerProcessing({
      fileId, versionId: next.versionId, storageKey, mimeType: 'text/plain', size: replacement.length, fileName: 'note.txt',
    }, owner)).resolves.toEqual({ enqueued: false });
    // The run is bound to the earlier file, finds another one and stops.
    await vi.waitFor(() => expect(reads).toBeGreaterThan(2));
    expect(started).toHaveBeenCalledTimes(1);
    expect(sources).toEqual([]);
  });

  /** A file processed once, and a server whose policy stores artifacts in another target since. */
  async function movedArtifacts(overrides?: Partial<FileFnConfig>) {
    const fixture = setup(overrides);
    const { fileId, versionId } = await fixture.upload(original);
    const process = async (artifactStorageTarget: string) => {
      const server = fixture.start({
        ...quiet,
        policies: [{ name: 'keep', storageTarget: 'durable', artifactStorageTarget }],
        processing: { enabled: true, processors: [{
          name: 'text',
          supportedMimeTypes: ['text/plain'],
          process: async () => ({
            success: true,
            artifacts: [{ kind: 'text', data: Buffer.from(artifactStorageTarget), mimeType: 'text/plain', storageKey: 'out/text.txt' }],
          }),
        }] },
      });
      await processAndSettle(server, fileId, owner, versionId);
    };
    await process('durable');
    const rows = async () => {
      const all = await fixture.database.findMany<FileArtifactRecord>({ model: 'fileArtifacts', where: [], namespace });
      const targets = (list: FileArtifactRecord[]) => list
        .map(({ metadata }) => (metadata?.processing as { storageTarget: string }).storageTarget).sort();
      expect(new Set(all.map(({ storageKey }) => storageKey)).size).toBe(1);
      return {
        key: all[0].storageKey,
        named: targets(all.filter(({ kind }) => kind === 'text')),
        // One record per ID: the memory adapter also keeps a second row with the same ID.
        recorded: targets([...new Map(all.filter(({ kind }) => kind !== 'text').map((row) => [row.artifactId, row])).values()]),
      };
    };
    return { ...fixture, process, rows };
  }

  it('keeps the earlier artifact object recorded when the same key moves to another target', async () => {
    const { process, rows, durable, temporary } = await movedArtifacts();
    expect(await rows()).toMatchObject({ named: ['durable'], recorded: [] });

    await process('temporary');
    const { key, ...targets } = await rows();
    expect(targets).toEqual({ named: ['temporary'], recorded: ['durable'] });
    expect(Buffer.from(durable.objects.get(key)!).toString()).toBe('durable');
    expect(Buffer.from(temporary.objects.get(key)!).toString()).toBe('temporary');
  });

  it.each(['fails', 'changes no row'])('keeps a new artifact object recorded when its row write %s and the row names the key in another target', async (how) => {
    const { database, process, rows, temporary } = await movedArtifacts();
    const updateMany = database.updateMany.bind(database);
    vi.spyOn(database, 'updateMany').mockImplementation(async (query) => {
      if (query.model !== 'fileArtifacts') return updateMany(query);
      if (how === 'fails') throw new Error('test row write failed');
      return 0;
    });

    await process('temporary');
    const { key, ...targets } = await rows();
    expect(targets).toEqual({ named: ['durable'], recorded: ['durable', 'temporary'] });
    expect(temporary.objects.has(key)).toBe(true);
  });

  it('records no second artifact object when a policy names another target on single-store storage', async () => {
    const { process, rows } = await movedArtifacts({ storage: createInspectableMemoryStorage().storage });
    await process('temporary');
    expect(await rows()).toMatchObject({ named: ['temporary'], recorded: [] });
  });

  it('deletes both objects, retires the deletion records and refunds both versions', async () => {
    const recordUsage = vi.fn(async () => {});
    const { database, durable, temporary, fileFn, fileId } = await replace({
      quota: { checkQuota: async () => ({ allowed: true, current: 0, limit: 1000 }), recordUsage },
    });
    await fileFn.deleteFile({ fileId }, owner);

    expect(durable.objects.keys()).toEqual([]);
    expect(temporary.objects.keys()).toEqual([]);
    expect(await database.findMany({ model: 'fileArtifacts', where: [], namespace })).toEqual([]);
    expect(recordUsage).toHaveBeenLastCalledWith(expect.objectContaining({ bytes: -(original.length + replacement.length) }));
  });

  it('keeps an object another file still uses in the version target, and the equal object of another target', async () => {
    const { durable, temporary, fileFn, fileId, next, upload, version, share } = await replace({ dedup: { enabled: true } });
    const inDurable = await upload(replacement);
    const inTemporary = await upload(replacement, 'stage');
    await share(inTemporary, next, temporary.objects);
    const kept = await version(next.versionId);
    const separate = await version(inDurable.versionId);
    expect(separate.storageKey).not.toBe(kept.storageKey);
    expect(await version(inTemporary.versionId)).toMatchObject({ storageKey: kept.storageKey });

    fileFn.definePolicy('stage', { storageTarget: 'durable' });
    await fileFn.deleteFile({ fileId }, owner);
    expect(temporary.objects.keys()).toEqual([kept.storageKey]);
    expect(durable.objects.keys()).toEqual([separate.storageKey]);
  });

  describe('keeps the upload\'s own object next to an equal one', () => {
    async function withEarlierUpload() {
      const fixture = setup({ dedup: { enabled: true } });
      const earlier = await fixture.upload(original);
      const read = async ({ fileId, versionId }: { fileId: string; versionId: string }) =>
        readText(await fixture.fileFn.services.files.getDownloadStream(fileId, versionId, owner));
      return { ...fixture, earlier, earlierKey: (await fixture.version(earlier.versionId)).storageKey, read };
    }

    /** An older version without a target, and an equal upload after its policy moved to another store. */
    async function withMovedPolicy() {
      const fixture = await withEarlierUpload();
      await fixture.removeVersionTarget(fixture.earlier.versionId);
      fixture.fileFn.definePolicy('keep', { storageTarget: 'temporary' });
      const moved = await fixture.upload(original);
      return { ...fixture, moved, stored: await fixture.version(moved.versionId) };
    }

    it('keeps the upload\'s own object after the policy moved to another store', async () => {
      const { durable, temporary, earlierKey, moved, stored, read } = await withMovedPolicy();
      expect(stored.storageTarget).toBe('temporary');
      expect(stored.storageKey).not.toBe(earlierKey);
      expect(temporary.objects.keys()).toEqual([stored.storageKey]);
      expect(durable.objects.keys()).toEqual([earlierKey]);
      expect(await read(moved)).toBe(original);
    });

    it('reads every version from the store that holds it after the policy moved back', async () => {
      const { fileFn, durable, temporary, earlier, earlierKey, moved, stored, upload, version, read } = await withMovedPolicy();
      fileFn.definePolicy('keep', { storageTarget: 'durable' });
      const later = await upload(original);

      for (const each of [earlier, moved, later]) expect(await read(each)).toBe(original);
      expect(stored.storageTarget).toBe('temporary');
      expect(temporary.objects.keys()).toEqual([stored.storageKey]);
      const { storageKey: laterKey, storageTarget } = await version(later.versionId);
      expect(storageTarget).toBe('durable');
      expect(durable.objects.keys().sort()).toEqual([earlierKey, laterKey].sort());
    });

    it.each(['a recorded', 'no recorded'])('keeps a second copy next to that of a version with %s target', async (target) => {
      const { durable, earlier, earlierKey, upload, version, removeVersionTarget, read } = await withEarlierUpload();
      if (target === 'no recorded') await removeVersionTarget(earlier.versionId);
      const equal = await upload(original);
      const { storageKey, storageTarget } = await version(equal.versionId);
      expect(storageTarget).toBe('durable');
      expect(storageKey).not.toBe(earlierKey);
      expect(durable.objects.keys().sort()).toEqual([earlierKey, storageKey].sort());
      expect(await read(equal)).toBe(original);
    });

    it('completes without a look at the equal object', async () => {
      const { durable, earlier, earlierKey, upload, version, read } = await withEarlierUpload();
      const stat = durable.storage.statObject!.bind(durable.storage);
      const look = vi.spyOn(durable.storage, 'statObject').mockImplementation(async (input) => {
        if (input.key === earlierKey) throw Object.assign(new Error('test access denied'), { statusCode: 403 });
        return stat(input);
      });
      const equal = await upload(original);
      const { storageKey, storageTarget } = await version(equal.versionId);

      expect(look).not.toHaveBeenCalledWith(expect.objectContaining({ key: earlierKey }));
      expect(storageTarget).toBe('durable');
      expect(storageKey).not.toBe(earlierKey);
      expect(durable.objects.keys().sort()).toEqual([earlierKey, storageKey].sort());
      for (const each of [earlier, equal]) expect(await read(each)).toBe(original);
    });
  });

  it('keeps shared bytes when a legacy policy moves on single-store storage', async () => {
    const { storage, objects } = createInspectableMemoryStorage();
    const { fileFn, upload, version, share, removeVersionTarget } = setup({ storage, dedup: { enabled: true } });
    const legacy = await upload(original);
    await removeVersionTarget(legacy.versionId);
    const shared = await upload(original);
    await share(shared, legacy, objects);
    const { storageKey } = await version(legacy.versionId);
    expect(await version(shared.versionId)).toMatchObject({ storageKey, storageTarget: 'durable' });

    fileFn.definePolicy('keep', { storageTarget: 'temporary' });
    await fileFn.deleteFile({ fileId: shared.fileId }, owner);
    expect(await readText(await fileFn.services.files.getDownloadStream(legacy.fileId, undefined, owner))).toBe(original);
    await fileFn.deleteFile({ fileId: legacy.fileId }, owner);
    expect(objects.has(storageKey)).toBe(false);
  });

  it('deletes and refunds one object for two versions sharing a key on single-store storage', async () => {
    const { storage, objects } = createInspectableMemoryStorage();
    const recordUsage = vi.fn(async () => {});
    const { fileFn, upload, version, share, removeVersionTarget } = setup({
      storage,
      dedup: { enabled: true },
      quota: { checkQuota: async () => ({ allowed: true, current: 0, limit: 1000 }), recordUsage },
    });
    const legacy = await upload(original);
    await removeVersionTarget(legacy.versionId);
    const next = await upload(original, 'keep', legacy.fileId);
    await share(next, legacy, objects);
    const { storageKey } = await version(legacy.versionId);
    expect(await version(next.versionId)).toMatchObject({ storageKey, storageTarget: 'durable' });

    fileFn.definePolicy('keep', { storageTarget: 'temporary' });
    const remove = vi.spyOn(storage, 'deleteObject');
    await fileFn.deleteFile({ fileId: legacy.fileId }, owner);
    expect(remove).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: storageKey }));
    expect(recordUsage).toHaveBeenLastCalledWith(expect.objectContaining({ bytes: -original.length }));
  });

  it('publishes from the saved target after the policy moves', async () => {
    const fixture = setup();
    const { fileFn, version } = fixture;
    const session = await interruptPublication(fixture);
    fileFn.definePolicy('stage', { storageTarget: 'durable' });
    const { fileId, versionId } = await fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, owner);

    expect(await version(versionId)).toMatchObject({ storageTarget: 'temporary' });
    expect(await readText(await fileFn.services.files.getDownloadStream(fileId, versionId, owner))).toBe(replacement);
  });

  it.each(['inline', 'queued'] as const)('completes a saved publication when %s processing cannot read its target', async (mode) => {
    const fixture = setup();
    const session = await interruptPublication(fixture);
    const sources: string[] = [];
    const add = vi.fn(async () => ({ jobId: 'test-processing-job' }));
    const server = fixture.withoutTemporary({
      processing: {
        enabled: true,
        processors: [sourceReader(sources)],
        ...(mode === 'queued' && { flowFn: { getQueue: () => ({ name: 'filefn.processing', add }) } }),
      },
      ...quiet,
    });
    const failed = vi.fn();
    server.events.on('processing.failed', failed);
    const open = vi.spyOn(fixture.durable.storage, 'openDownloadStream');
    const input = { uploadSessionId: session.uploadSessionId };

    const complete = await server.completeUploadSession(input, owner);
    await expect(server.completeUploadSession(input, owner)).resolves.toMatchObject(complete);
    expect(await fixture.version(complete.versionId)).toMatchObject({ storageTarget: 'temporary' });
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      fileId: complete.fileId, versionId: complete.versionId, error: missingTarget.message,
    }));
    expect(add).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(sources).toEqual([]);
  });

  it('leaves the target empty for a journal written by an earlier server', async () => {
    const { database, durable, fileFn, version } = setup();
    const { uploadSessionId } = await fileFn.createUploadSession({
      policy: 'keep', fileName: 'note.txt', size: original.length, mimeType: 'text/plain',
    }, owner);
    const sessionWhere = where('uploadSessionId', uploadSessionId);
    const session = (await database.findOne<UploadSession>({ model: 'uploadSessions', where: sessionWhere, namespace }))!;
    durable.objects.set(session.storageKey, Buffer.from(original));
    await database.update({
      model: 'uploadSessions', where: sessionWhere, namespace,
      data: { status: 'publishing', completionPublication: {
        versionId: session.completionVersionId, storageKey: session.storageKey,
        checksumSha256Base64: null, baseVersionId: null, unusedKeys: [],
      } },
    });

    const completed = await fileFn.completeUploadSession({ uploadSessionId }, owner);
    expect(await version(completed.versionId)).toMatchObject({ storageTarget: null });
  });

  it('keeps the checksum but reuses no object when the completing server no longer knows the policy', async () => {
    const { fileFn, start, upload, version } = setup({ dedup: { enabled: true } });
    const first = await upload(original);
    fileFn.definePolicy('removed', { storageTarget: 'durable' });
    const { uploadSessionId } = await fileFn.createUploadSession({
      policy: 'removed', fileName: 'note.txt', size: original.length, mimeType: 'text/plain',
    }, owner);
    const part = await fileFn.services.uploads.uploadPartBytes(uploadSessionId, 1, Buffer.from(original), original.length, owner);
    await fileFn.completeUploadPart({ uploadSessionId, partNumber: 1, etag: part.etag, size: part.size }, owner);

    const completed = await start().completeUploadSession({ uploadSessionId }, owner);
    const stored = await version(completed.versionId);
    expect(stored.storageTarget).toBeNull();
    const reusable = await version(first.versionId);
    expect(stored.storageKey).not.toBe(reusable.storageKey);
    expect(reusable.checksumSha256Base64).toEqual(expect.any(String));
    expect(stored.checksumSha256Base64).toBe(reusable.checksumSha256Base64);
  });

  it('uses the policy target to read, sign and delete a version with an empty target', async () => {
    const { durable, fileFn, upload, removeVersionTarget, version } = setup();
    const { fileId, versionId } = await upload(original);
    const { storageKey } = await version(versionId);
    await removeVersionTarget(versionId);

    expect(await readText(await fileFn.services.files.getDownloadStream(fileId, versionId, owner))).toBe(original);
    expect(await fileFn.services.files.getDownloadUrl(fileId, versionId, owner)).toMatchObject({ url: `https://durable.test/${storageKey}` });
    await fileFn.deleteFile({ fileId }, owner);
    expect(durable.objects.has(storageKey)).toBe(false);
  });

  it('moves legacy reads with the policy and leaves recorded reads in their original target', async () => {
    const { temporary, fileFn, upload, removeVersionTarget, version } = setup();
    const legacy = await upload(original);
    const recorded = await upload(replacement);
    const { storageKey } = await version(legacy.versionId);
    await removeVersionTarget(legacy.versionId);
    temporary.objects.set(storageKey, Buffer.from('legacy copy in the new target'));
    fileFn.definePolicy('keep', { storageTarget: 'temporary' });

    const { files } = fileFn.services;
    expect(await readText(await files.getDownloadStream(legacy.fileId, undefined, owner))).toBe('legacy copy in the new target');
    expect(await readText(await files.getDownloadStream(recorded.fileId, undefined, owner))).toBe(replacement);
  });

  it('fails download, share and processing before using storage if a recorded target is missing', async () => {
    const { database, durable, fileFn, fileId, next, version, withoutTemporary } = await replace();
    const mark = (await version(next.versionId)).generationId;
    const { token } = await fileFn.services.shares.createShareLink({ fileId }, owner);
    const open = vi.spyOn(durable.storage, 'openDownloadStream');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const sources: string[] = [];
      const server = withoutTemporary({ processing: { enabled: true, processors: [sourceReader(sources)] } });
      const { files, shares, processing } = server.services;
      const expected = { ...missingTarget, details: { versionId: next.versionId } };
      await expect(files.getDownloadUrl(fileId, undefined, owner)).rejects.toMatchObject(expected);
      await expect(files.getDownloadStream(fileId, undefined, owner)).rejects.toMatchObject(expected);
      await expect(shares.downloadViaShareLink(token, owner)).rejects.toMatchObject(expected);
      await expect(shares.getDownloadStreamViaShareLink(token, owner)).rejects.toMatchObject(expected);
      await expect(processing.triggerProcessingForFile(fileId, owner)).rejects.toMatchObject(expected);
      await expect(createProcessingJobHandler(server).handle({ fileId, versionId: next.versionId, generation: { file: mark, version: mark } }))
        .resolves.toMatchObject({ status: 'retry', errors: [missingTarget.message] });

      const response = await server.router.handle(new Request(`https://filefn.test/${fileId}/download`));
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body).toMatchObject({ error: { code: missingTarget.code, message: missingTarget.message, details: expected.details } });
      expect(JSON.stringify(body)).not.toContain('temporary');
      expect(open).not.toHaveBeenCalled();
      expect(durable.storage.signDownloadUrl).not.toHaveBeenCalled();
      expect(sources).toEqual([]);
      expect(await database.findMany({ model: 'fileShares', where: [], namespace })).toMatchObject([{ downloads: 0 }]);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('"storageTarget":"temporary"'));
    } finally {
      log.mockRestore();
    }
  });

  it('names a missing target when the router comes from another copy of the storage package', async () => {
    const { fileId, next, storage, start } = await replace(quiet);
    const capabilitiesForTarget = storage.capabilitiesForTarget!.bind(storage);
    const { files } = start({ storage: { ...storage, capabilitiesForTarget(target) {
      if (target === 'temporary') throw Object.assign(new Error('test router error'), { code: STORAGE_TARGET_NOT_CONFIGURED });
      return capabilitiesForTarget(target);
    } } }).services;
    await expect(files.getDownloadUrl(fileId, undefined, owner))
      .rejects.toMatchObject({ ...missingTarget, details: { versionId: next.versionId } });
  });

  it('keeps all rows and both objects on a refused delete, then deletes after the target returns', async () => {
    const { database, durable, temporary, fileFn, fileId, next, withoutTemporary } = await replace();
    await fileFn.services.shares.createShareLink({ fileId }, owner);
    await openUpload(fileFn, fileId);
    const before = structuredClone(await rowSnapshot(database));
    const remove = vi.spyOn(durable.storage, 'deleteObject');

    await expect(withoutTemporary().deleteFile({ fileId }, owner)).rejects.toMatchObject({
      ...missingTarget, details: { versionId: next.versionId },
    });
    expect(await rowSnapshot(database)).toEqual(before);
    expect(remove).not.toHaveBeenCalled();
    expect(durable.objects.keys()).toHaveLength(1);
    expect(temporary.objects.keys()).toHaveLength(1);

    await fileFn.deleteFile({ fileId }, owner);
    expect(durable.objects.keys()).toEqual([]);
    expect(temporary.objects.keys()).toEqual([]);
  });

  it('changes nothing if a replacement in a missing target finishes right before the delete looks', async () => {
    const { database, durable, temporary, fileId, upload, withoutTemporary } = await withOpenUpload();
    let before: Awaited<ReturnType<typeof rowSnapshot>> | undefined;
    let versionId: string | undefined;
    beforeRead(database, ({ model }) => model === 'uploadSessions', async () => {
      ({ versionId } = await upload(replacement, 'stage', fileId));
      before = structuredClone(await rowSnapshot(database));
    });
    const remove = vi.spyOn(durable.storage, 'deleteObject');

    const refusal = await withoutTemporary(quiet).deleteFile({ fileId }, owner).catch((error: unknown) => error);
    expect(versionId).toBeDefined();
    expect(refusal).toMatchObject({ ...missingTarget, details: { versionId } });
    expect(await rowSnapshot(database)).toEqual(before);
    expect(remove).not.toHaveBeenCalled();
    expect(durable.objects.keys()).toHaveLength(1);
    expect(temporary.objects.keys()).toHaveLength(1);
  });

  it('keeps the file, its versions and their objects when a missing target appears after the first check', async () => {
    const { database, durable, fileFn, fileId, withoutTemporary } = await withOpenUpload();
    await fileFn.services.shares.createShareLink({ fileId }, owner);
    const late = {
      versionId: 'ver_late', fileId, generationId: null, storageKey: 'late/note.txt', storageTarget: 'temporary', mimeType: 'text/plain',
      size: 1, checksumSha256Base64: null, tenantId: owner.tenantId, createdAt: new Date().toISOString(),
    };
    const isCompletedRead = (query: Query) => query.model === 'uploadSessions'
      && Boolean(query.where?.some(({ operator, value }) => operator === 'eq' && value === 'completed'));
    beforeRead(database, isCompletedRead, () => database.create({ model: 'fileVersions', data: late, namespace }));
    const rows = () => Promise.all(['files', 'fileShares'].map((model) => database.findMany({ model, where: [], namespace })));
    const before = structuredClone(await rows());

    await expect(withoutTemporary(quiet).deleteFile({ fileId }, owner)).rejects.toMatchObject({ ...missingTarget, details: { versionId: 'ver_late' } });
    expect(await rows()).toEqual(before);
    expect(await database.findMany({ model: 'fileVersions', where: [], namespace })).toHaveLength(2);
    expect(durable.objects.keys()).toHaveLength(1);
  });

  it.each(['completing', 'publishing'] as const)('names the missing target of a file whose other upload is %s', async (status) => {
    const { database, fileId, fileFn, withoutTemporary } = await replace();
    await openUpload(fileFn, fileId);
    await setOpenUploadStatus(database, status);
    const before = structuredClone(await rowSnapshot(database));
    await expect(withoutTemporary(quiet).deleteFile({ fileId }, owner)).rejects.toMatchObject(missingTarget);
    await expect(fileFn.deleteFile({ fileId }, owner)).rejects.toMatchObject({ status: 409 });
    expect(await rowSnapshot(database)).toEqual(before);
  });

  it('names a missing target whose name differs only in case, also in a store that treats both spellings as equal', async () => {
    const { database, fileId, fileFn, next } = await replace();
    const { id: _id, ...stored } = await storedVersion(database, next.versionId) as StoredFileVersionRecord & { id?: string };
    await database.create({
      model: 'fileVersions', namespace, data: { ...stored, versionId: 'ver_other_case', storageTarget: 'TEMPORARY' },
    });
    await openUpload(fileFn, fileId);
    await setOpenUploadStatus(database, 'completing');
    // As a column with a case-insensitive collation compares and orders.
    const findMany = database.findMany.bind(database);
    const fold = (value: unknown) => String(value ?? '').toLowerCase();
    vi.spyOn(database, 'findMany').mockImplementation(async (query) => {
      const clause = query.where?.find(({ field }) => field === 'storageTarget');
      if (query.model !== 'fileVersions' || !clause) return findMany(query);
      const rows = await findMany<any>({ ...query, where: query.where!.filter((entry) => entry !== clause), limit: undefined, orderBy: undefined });
      const matching = rows.filter((row) => row.storageTarget && (clause.operator === 'eq'
        ? fold(row.storageTarget) === fold(clause.value) : fold(row.storageTarget) > fold(clause.value)));
      matching.sort((a, b) => fold(a.storageTarget).localeCompare(fold(b.storageTarget)));
      return matching.slice(0, query.limit) as never;
    });

    await expect(fileFn.deleteFile({ fileId }, owner)).rejects.toMatchObject({ ...missingTarget, details: { versionId: 'ver_other_case' } });
  });

  it.each(['same', 'other'] as const)('keeps an object that an older version of a file with the %s policy still names', async (which) => {
    const { database, durable, fileFn, upload, share, removeVersionTarget } = setup({ dedup: { enabled: true } });
    fileFn.definePolicy('other', { storageTarget: 'durable' });
    const legacy = await upload(original, which === 'same' ? 'keep' : 'other');
    await removeVersionTarget(legacy.versionId);
    const shared = await upload(original);
    await share(shared, legacy);
    const { storageKey } = await storedVersion(database, legacy.versionId);
    expect(await storedVersion(database, shared.versionId)).toMatchObject({ storageKey, storageTarget: 'durable' });

    // The policies move away: only the recorded version still says where the object is.
    fileFn.definePolicy('keep', { storageTarget: 'temporary' });
    if (which === 'other') fileFn.definePolicy('other', { storageTarget: 'archive' });
    await fileFn.deleteFile({ fileId: shared.fileId }, owner);
    expect(durable.objects.keys()).toEqual([storageKey]);

    // Filling in the older version's target makes it readable again.
    await database.update({ model: 'fileVersions', where: where('versionId', legacy.versionId), data: { storageTarget: 'durable' }, namespace });
    expect(await readText(await fileFn.services.files.getDownloadStream(legacy.fileId, undefined, owner))).toBe(original);
    await fileFn.deleteFile({ fileId: legacy.fileId }, owner);
    expect(durable.objects.keys()).toEqual([]);
  });

  it.each([
    ['keeps an imported object that a preview without a recorded target names', undefined],
    ['deletes an imported object when a preview names its key in another recorded target', 'archive'],
  ] as const)('%s', async (_name, recorded) => {
    const stores = { durable: bucket('durable'), temporary: bucket('temporary'), archive: bucket('archive') };
    const { durable, temporary, archive } = stores;
    const { database, fileFn, upload, version } = setup({ storage: createRoutedStorageAdapter({
      adapters: { durable: durable.storage, temporary: temporary.storage, archive: archive.storage },
    }) });
    const { processing, files } = fileFn.services;
    const { storageKey } = importInput;
    fileFn.definePolicy('other', { storageTarget: 'durable' });
    const { fileId, versionId } = await upload(replacement, 'other');
    const { generationId } = await version(versionId);
    const artifactId = 'art_preview';
    for (const target of ['durable', recorded ?? 'durable'] as const) stores[target].objects.set(storageKey, Buffer.from(original));
    await database.create({ model: 'fileArtifacts', namespace, data: {
      artifactId, fileId, versionId, generationId, kind: 'preview', storageKey, mimeType: 'image/png', size: original.length,
      metadata: recorded ? { processing: { source: 'server', storageTarget: recorded } } : {}, createdAt: new Date().toISOString(),
    } });
    const imported = await files.importObject({ ...importInput, policy: 'keep' });
    expect(await version(imported.version.versionId)).toMatchObject({ storageKey, storageTarget: 'durable' });

    // Both policies move, each to a store of its own.
    fileFn.definePolicy('keep', { storageTarget: 'temporary' });
    fileFn.definePolicy('other', { storageTarget: 'durable', artifactStorageTarget: 'archive' });
    await fileFn.deleteFile({ fileId: imported.file.fileId }, owner);
    expect(durable.objects.has(storageKey)).toBe(recorded === undefined);

    // With the policy back on the earlier store, the preview reads from where it lies.
    fileFn.definePolicy('other', { storageTarget: 'durable' });
    expect(await readText(await processing.getArtifactDownloadStreamForFile(fileId, artifactId, owner))).toBe(original);
  });

  it('refunds an object once when an older version of the same file names it without a target', async () => {
    const recordUsage = vi.fn(async () => {});
    const { durable, fileFn, upload, share, removeVersionTarget } = setup({
      dedup: { enabled: true },
      quota: { checkQuota: async () => ({ allowed: true, current: 0, limit: 1000 }), recordUsage },
    });
    const legacy = await upload(original);
    await removeVersionTarget(legacy.versionId);
    await share(await upload(original, 'keep', legacy.fileId), legacy);
    fileFn.definePolicy('keep', { storageTarget: 'temporary' });

    await fileFn.deleteFile({ fileId: legacy.fileId }, owner);
    expect(durable.objects.keys()).toEqual([]);
    expect(recordUsage).toHaveBeenLastCalledWith(expect.objectContaining({ bytes: -original.length }));
  });

  it.each(['inline', 'queued'] as const)('completes an upload and still starts %s processing when the target lookup fails', async (mode) => {
    const fixture = setup();
    const sources: string[] = [];
    const add = vi.fn(async () => ({ jobId: 'test-processing-job' }));
    const server = fixture.start({
      processing: {
        enabled: true,
        processors: [sourceReader(sources)],
        ...(mode === 'queued' && { flowFn: { getQueue: () => ({ name: 'filefn.processing', add }) } }),
      },
    });
    const findOne = fixture.database.findOne.bind(fixture.database);
    let lookupFailed = false;
    server.events.on('file:uploaded', () => {
      const spy = vi.spyOn(fixture.database, 'findOne').mockImplementation(async (query) => {
        if (query.model !== 'fileVersions') return findOne(query);
        spy.mockRestore();
        lookupFailed = true;
        throw new Error('test version lookup failed');
      });
    });

    const { versionId } = await uploadText(server, owner, 'note.txt', original, 'keep', {});
    expect(lookupFailed).toBe(true);
    expect(await fixture.version(versionId)).toMatchObject({ storageTarget: 'durable' });
    if (mode === 'queued') expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ versionId }));
    else await vi.waitFor(() => expect(sources).toEqual([original]));
  });

  type Sinks = Partial<Record<'error' | 'warn' | 'info' | 'debug', () => void>>;
  const broken = () => { throw new Error('test sink failed'); };

  it.each<[string, () => { logger: Sinks; reported?: ReturnType<typeof vi.fn> }]>([
    ['with an error sink', () => { const reported = vi.fn(); return { logger: { error: reported, warn: broken }, reported }; }],
    ['with only a warn sink', () => { const reported = vi.fn(); return { logger: { warn: reported }, reported }; }],
    ['with only an info sink', () => { const reported = vi.fn(); return { logger: { info: reported }, reported }; }],
    ['whose error sink throws', () => { const reported = vi.fn(); return { logger: { error: broken, info: reported }, reported }; }],
    ['without any sink', () => ({ logger: {} })],
    ['whose sinks all throw', () => ({ logger: { error: broken, warn: broken, info: broken, debug: broken } })],
  ])('reports a missing target to every caller for a logger %s', async (_name, sinks) => {
    const { fileFn, fileId, next, withoutTemporary } = await replace();
    const { token } = await fileFn.services.shares.createShareLink({ fileId }, owner);
    const { logger, reported } = sinks();
    const { files, shares, processing } = withoutTemporary({
      processing: { enabled: true, processors: [sourceReader([])] },
      observability: { logger },
    }).services;
    for (const call of [
      () => files.getDownloadUrl(fileId, undefined, owner),
      () => shares.getDownloadStreamViaShareLink(token, owner),
      () => processing.triggerProcessingForFile(fileId, owner),
      () => files.deleteFile(fileId, owner),
    ]) {
      reported?.mockClear();
      await expect(call()).rejects.toMatchObject({ ...missingTarget, details: { versionId: next.versionId } });
      if (reported) {
        expect(reported).toHaveBeenCalledWith(missingTarget.message, expect.objectContaining({
          storageTarget: 'temporary', versionId: next.versionId,
        }));
      }
    }
  });

  it('stores the import target and omits it from import results and version APIs', async () => {
    const { temporary, fileFn, version } = setup();
    const schema = fileFn.getSchema();
    expect(schema.version).toBe(3);
    expect(schema.schemas.find(({ modelName }) => modelName === 'fileVersions')?.fields.storageTarget)
      .toEqual({ type: 'string', required: false });

    temporary.objects.set(importInput.storageKey, Buffer.from(original));
    const { files } = fileFn.services;
    const imported = await files.importObject(importInput);
    const { fileId } = imported.file;
    const { versionId } = imported.version;
    expect(await version(versionId)).toMatchObject({ storageTarget: 'temporary' });
    expect(imported.version).not.toHaveProperty('storageTarget');
    expect((await files.importObject(importInput)).version).not.toHaveProperty('storageTarget');
    expect(await files.getVersion(fileId, versionId, owner)).not.toHaveProperty('storageTarget');
    const listed = await files.listVersions(fileId, owner);
    expect(listed.versions).toHaveLength(1);
    expect(listed.versions[0]).not.toHaveProperty('storageTarget');
  });
});
