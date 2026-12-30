import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { describe, expect, it, vi } from 'vitest';
import {
  isGeneratedArtifactKey,
  refusedProcessorKeyReason,
  versionBoundArtifactKey,
  type ArtifactKeyScope,
} from '../src/processing/artifact-keys.js';
import { forbidden } from '../src/errors.js';
import { withHandoff } from '../src/files/handoff.js';
import { withoutFileGeneration } from '../src/ids.js';
import { triggerStoredProcessing } from '../src/processing/service.js';
import {
  createEventEmitter,
  createFileFn,
  createProcessingJobHandler,
  createProcessingRoutes,
  createProcessingService,
  deferProcessing,
  type ArtifactOwner,
  type FileArtifactRecord,
  type ProcessingService,
  type Processor,
  type ProcessorInput,
} from '../src/index.js';
import { createInspectableMemoryStorage } from './workers/memory-storage.js';
import { processAndSettle } from './helpers/processing-settled.js';

const NAMESPACE = 'filefn';
const VERSIONED_KEY = /^filefn\/generated-artifacts\/art_v2[0-9a-z]{32}-/;
const alice = { principalId: 'alice', tenantId: 'tenant-a' };
const bob = { principalId: 'bob', tenantId: 'tenant-b' };
type Caller = typeof alice;

/** A processor that emits one text artifact per key `keysFor` proposes, holding the version it was made from. */
function proposing(
  name: string,
  keysFor: (input: ProcessorInput) => string[],
  kindFor: (index: number) => string = (index) => `text-${index}`,
): Processor {
  return {
    name,
    supportedMimeTypes: ['*/*'],
    process: async (input) => ({
      success: true,
      artifacts: keysFor(input).map((storageKey, index) => ({
        kind: kindFor(index),
        data: new TextEncoder().encode(`${name}:${input.versionId}`),
        mimeType: 'text/plain',
        storageKey,
      })),
    }),
  };
}

const setup = (...processors: Processor[]) => setupOn(createInspectableMemoryStorage(), ...processors);

function setupOn({ storage, objects }: ReturnType<typeof createInspectableMemoryStorage>, ...processors: Processor[]) {
  const database = memoryAdapter();
  const jobs: unknown[] = [];
  const queue = { name: 'filefn.processing', add: async (job: unknown) => ({ jobId: `job-${jobs.push(job)}` }) };
  const services = { database, storage, namespace: NAMESPACE };
  const direct = createFileFn({ ...services, processing: { enabled: true, processors } });
  const queued = createFileFn({ ...services, processing: { enabled: true, processors, flowFn: { getQueue: () => queue } } });

  return {
    database,
    storage,
    objects,
    jobs,
    deleteFile: (caller: Caller, { fileId }: { fileId: string }) => direct.services.files.deleteFile(fileId, caller),
    processing: queued.services.processing,
    jobHandler: createProcessingJobHandler(queued),
    generated: () => objects.keys().filter((key) => isGeneratedArtifactKey(key)),
    async source(caller: Caller, storageKey: string) {
      objects.set(storageKey, new Uint8Array([1, 2, 3]));
      const { file, version } = await direct.services.files.importObject({
        ...caller, storageKey, fileName: 'source.bin', mimeType: 'text/plain', size: 3,
      });
      return { fileId: file.fileId, versionId: version.versionId };
    },
    async run(caller: Caller, { fileId, versionId }: { fileId: string; versionId: string }) {
      await processAndSettle(direct, fileId, caller, versionId);
      return direct.services.processing.listArtifactsForFile(fileId, caller);
    },
    async enqueue(caller: Caller, { fileId, versionId }: { fileId: string; versionId: string }) {
      await queued.services.processing.triggerProcessingForFile(fileId, caller, versionId);
      return jobs[jobs.length - 1];
    },
  };
}

const delivery = (attempts: number) => ({ attempts });
const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

async function markOf(database: ReturnType<typeof memoryAdapter>, versionId: string) {
  const version = await database.findOne<{ generationId?: string | null }>({
    model: 'fileVersions', where: [{ field: 'versionId', operator: 'eq', value: versionId }], namespace: NAMESPACE,
  });
  return version?.generationId ?? null;
}

async function legacySource(database: ReturnType<typeof memoryAdapter>, fileId: string) {
  for (const model of ['files', 'fileVersions']) {
    await database.updateMany({
      model, where: [{ field: 'fileId', operator: 'eq', value: fileId }], data: { generationId: null }, namespace: NAMESPACE,
    });
  }
}

const scope: ArtifactKeyScope = {
  namespace: NAMESPACE,
  tenantId: 'tenant-a',
  ownerId: 'alice',
  fileId: 'file_1',
  versionId: 'ver_1',
  processor: 'stamp',
  instance: 1,
};

describe('version-bound artifact keys', () => {
  it.each<[string, Partial<ArtifactKeyScope>]>([
    ['namespace', { namespace: 'other' }],
    ['tenant', { tenantId: 'tenant-b' }],
    ['absent tenant', { tenantId: null }],
    ['tenant named like an absent one', { tenantId: 'null' }],
    ['owner', { ownerId: 'bob' }],
    ['file', { fileId: 'file_2' }],
    ['version', { versionId: 'ver_2' }],
    ['generation', { generationId: 'gen_other' }],
    ['processor', { processor: 'other' }],
    ['processor instance', { instance: 2 }],
    ['file and version boundary', { fileId: 'file_1ver', versionId: '_1' }],
  ])('separates another %s', (_part, change) => {
    const key = versionBoundArtifactKey(scope, 'text', 'a.txt');
    expect(versionBoundArtifactKey({ ...scope, ...change }, 'text', 'a.txt')).not.toBe(key);
    expect(versionBoundArtifactKey({ ...scope }, 'text', 'a.txt')).toBe(key);
  });

  it('separates kinds whose readable labels are the same', () => {
    expect(versionBoundArtifactKey(scope, 'a.b', 'x')).not.toBe(versionBoundArtifactKey(scope, 'a:b', 'x'));
  });

  it('keeps the published key form, which no earlier key has', () => {
    const stored = versionBoundArtifactKey({ ...scope, generationId: 'gen_example' }, 'text', 'dir.v1/custom name.txt');
    expect(stored).toBe('filefn/generated-artifacts/art_v2rvhm74vqgn7y0g6f1z8xrtbnm7qxqc2v-text.txt');
    expect(stored).toMatch(VERSIONED_KEY);
    expect(isGeneratedArtifactKey(stored)).toBe(true);
    // An earlier ID is 20 characters, even one that happens to start with `v2`.
    expect(`filefn/generated-artifacts/art_v2${'0'.repeat(18)}-text.txt`).not.toMatch(VERSIONED_KEY);
  });

  it.each([
    ['', 'empty key'],
    ['/etc/example.txt', 'absolute key'],
    ['C:/example.txt', 'absolute key'],
    ['out/../../other/example.txt', 'dot segment'],
    ['out\\example.txt', 'backslash'],
    ['out//example.txt', 'empty segment'],
    ['out/exa\u0000mple.txt', 'control character'],
    ['filefn/generated-artifacts/art_x-text.txt', 'reserved namespace'],
    ['FileFn/Generated-Artifacts/art_x-text.txt', 'reserved namespace'],
  ])('refuses the processor key %j', (key, reason) => {
    expect(refusedProcessorKeyReason(key, 'uploads/source.png')).toBe(reason);
  });

  it.each([
    ['a custom path', 'custom/reports/summary.final.txt', 'uploads/source.png'],
    ['a key built on an extensionless source', 'uploads.v1/source-thumb.png', 'uploads.v1/source'],
    ['a key built on an absolute imported source', '/legacy/source-thumb.png', '/legacy/source.png'],
    ['a key appended to an absolute imported source', '/legacy/source.png.gz', '/legacy/source.png'],
    ['a key built on an imported source with an empty segment', 'legacy//source.png.gz', 'legacy//source.png'],
    ['a key built on an absolute source with only an extension', '/.png-thumb.png', '/.png'],
    ['a key built on the stem of such a source', '/-thumb.png', '/.png'],
    ['a key appended to an absolute source that ends in a separator', '/legacy/.webp', '/legacy/'],
    ['a key built on the stem of a source under the prefix with only an extension', 'filefn/generated-artifacts/-thumb.png', 'filefn/generated-artifacts/.png'],
    ['a key built on a source already under the prefix', 'filefn/generated-artifacts/art_x-thumb.png', 'filefn/generated-artifacts/art_x.png'],
  ])('accepts %s', (_case, key, source) => {
    expect(refusedProcessorKeyReason(key, source)).toBeUndefined();
  });

  it.each([
    ['/legacy/source/../../other.png', '/legacy/source.png', 'dot segment'],
    ['/legacy/../other.png', '/legacy/.png', 'absolute key'],
    ['/_other.png', '/.png', 'absolute key'],
    ['/.other.png', '/.png', 'absolute key'],
    ['/-other/name.png', '/.png', 'absolute key'],
    ['/legacy/_other.png', '/legacy/', 'absolute key'],
    ['filefn/generated-artifacts/_other.png', 'filefn/generated-artifacts/.png', 'reserved namespace'],
    ['filefn/generated-artifacts/.other.png', 'filefn/generated-artifacts/.png', 'reserved namespace'],
    ['/elsewhere/other.png', '/legacy/source.png', 'absolute key'],
    ['../other.png', '/.png', 'dot segment'],
    ['/etc/other.png', '/.png', 'absolute key'],
    ['/legacy/sources/other.png', '/legacy/source.png', 'absolute key'],
    ['filefn/generated-artifacts/art_y.png', 'filefn/generated-artifacts/art_x.png', 'reserved namespace'],
  ])('still refuses %j for the unusual source %j', (key, source, reason) => {
    expect(refusedProcessorKeyReason(key, source)).toBe(reason);
  });
});

describe('processing with version-bound keys', () => {
  it('keeps owners, versions and processor instances apart when every processor proposes one key', async () => {
    const shared = () => ['shared/summary.txt'];
    const kinds = ['first', 'second'];
    const app = setup(...kinds.map((kind) => proposing('stamp', shared, () => kind)));
    const ofAlice = await app.source(alice, 'src/alice');
    const ofBob = await app.source(bob, 'src/bob');
    const row = await app.database.findOne<Record<string, unknown>>({
      model: 'fileVersions', where: [{ field: 'versionId', operator: 'eq', value: ofAlice.versionId }], namespace: NAMESPACE,
    });
    const newer = { fileId: ofAlice.fileId, versionId: 'ver_newer' };
    await app.database.create({ model: 'fileVersions', data: { ...row, id: undefined, versionId: newer.versionId }, namespace: NAMESPACE });

    await app.run(alice, ofAlice);
    const rows = [...await app.run(alice, newer), ...await app.run(bob, ofBob)];

    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((artifact) => artifact.storageKey)).size).toBe(6);
    expect(app.generated()).toHaveLength(6);
    expect(app.objects.has('shared/summary.txt')).toBe(false);
    for (const artifact of rows) {
      expect(artifact.storageKey).toMatch(VERSIONED_KEY);
      expect(artifact.storageKey.endsWith('.txt')).toBe(true);
      expect(text(app.objects.get(artifact.storageKey))).toBe(`stamp:${artifact.versionId}`);
    }
  });

  it('keeps two services apart in shared storage when only the stored owner differs', async () => {
    const shared = createInspectableMemoryStorage();
    const stamp = proposing('stamp', () => ['out/a.txt']);
    const ofAlice = setupOn(shared, stamp);
    const ofBob = setupOn(shared, stamp);
    const source = await ofAlice.source(alice, 'src/one.txt');
    const bobInTenantA = { ...alice, principalId: 'bob' };
    for (const [model, change] of [['files', { ownerId: 'bob' }], ['fileVersions', {}]] as const) {
      const row = await ofAlice.database.findOne<Record<string, unknown>>({
        model, where: [{ field: 'fileId', operator: 'eq', value: source.fileId }], namespace: NAMESPACE,
      });
      await ofBob.database.create({ model, data: { ...row, ...change }, namespace: NAMESPACE });
    }

    const [first] = await ofAlice.run(alice, source);
    const [second] = await ofBob.run(bobInTenantA, source);

    expect(second).toMatchObject({ ...source, kind: first.kind });
    expect(second.storageKey).not.toBe(first.storageKey);
    expect(shared.objects.keys().filter(isGeneratedArtifactKey).sort()).toEqual([first.storageKey, second.storageKey].sort());
  });

  it('gives two instances that emit the same kind separate objects, and the row names the later one', async () => {
    const same = () => 'summary';
    const app = setup(proposing('stamp', () => ['out/a.txt'], same), proposing('stamp', () => ['out/a.txt'], same));
    const rows = await app.run(alice, await app.source(alice, 'src/extensionless'));

    expect(rows).toHaveLength(1);
    expect(app.generated()).toHaveLength(2);
    expect(app.generated()).toContain(rows[0].storageKey);
  });

  it.each([
    ['direct run', false],
    ['queued job', true],
  ])('refuses a whole result with one unsafe key before writing anything: %s', async (_case, viaQueue) => {
    const app = setup(proposing('stamp', () => ['out/good.txt', '../escape.txt']));
    const source = await app.source(alice, 'src/one.txt');
    const before = app.objects.keys();

    if (viaQueue) {
      const outcome = await app.jobHandler.handle(await app.enqueue(alice, source), delivery(1));
      expect(outcome).toEqual({ status: 'retry', errors: ['stamp: processor emitted an unsafe storage key for text-1: dot segment'] });
    } else {
      expect(await app.run(alice, source)).toEqual([]);
    }

    expect(app.objects.keys()).toEqual(before);
    expect(await app.processing.listArtifactsForFile(source.fileId, alice)).toEqual([]);
  });

  it('writes a redelivered job to the key its interrupted delivery used, and a direct run agrees', async () => {
    let failing = true;
    const flaky = proposing('flaky', () => {
      if (failing) throw new Error('interrupted');
      return ['out/flaky.txt'];
    }, () => 'flaky');
    const app = setup(proposing('stamp', () => ['out/a.txt']), flaky);
    const source = await app.source(alice, 'src/one.txt');
    const job = await app.enqueue(alice, source);

    expect(await app.jobHandler.handle(job, delivery(1))).toMatchObject({ status: 'retry' });
    const interrupted = app.generated();
    expect(interrupted).toHaveLength(1);
    // The object landed but its run record was lost, so the redelivery stores it again.
    await app.database.deleteMany({ model: 'fileArtifacts', where: [{ field: 'fileId', operator: 'eq', value: source.fileId }], namespace: NAMESPACE });
    failing = false;
    expect(await app.jobHandler.handle(job, delivery(2))).toMatchObject({ status: 'completed', artifactsCreated: 2 });
    const settled = app.generated();
    expect(settled).toHaveLength(2);
    expect(settled).toContain(interrupted[0]);

    await app.run(alice, source);
    expect(app.generated()).toEqual(settled);
  });

  it('drops a queued delivery for a previously deleted generation', async () => {
    const app = setup(proposing('stamp', () => ['out/a.txt']));
    const source = await app.source(alice, 'src/one.txt');
    const job = await app.enqueue(alice, source);
    await app.deleteFile(alice, source);
    const replacement = await app.source(alice, 'src/one.txt');
    expect(replacement).toEqual(source);
    const [current] = await app.run(alice, replacement);

    expect(await app.jobHandler.handle(job, delivery(1))).toEqual({ status: 'dropped', reason: 'version-deleted' });
    expect(await app.processing.listArtifactsForFile(source.fileId, alice)).toEqual([current]);
    expect(app.generated()).toEqual([current.storageKey]);
  });

  it.each([
    ['direct run', false],
    ['queued job', true],
  ])('stores the key it validated when a later read answers differently: %s', async (_case, viaQueue) => {
    let reads = 0;
    const shifting = proposing('stamp', () => ['out/a.txt']);
    const app = setup({
      ...shifting,
      process: async (input, getData) => {
        const result = await shifting.process(input, getData);
        Object.defineProperty(result.artifacts[0], 'storageKey', {
          enumerable: true, get: () => ((reads += 1) === 1 ? 'out/a.txt' : '../escape.html'),
        });
        return result;
      },
    });
    const source = await app.source(alice, 'src/one.txt');

    if (viaQueue) await app.jobHandler.handle(await app.enqueue(alice, source), delivery(1));
    else await app.run(alice, source);

    const [artifact] = await app.processing.listArtifactsForFile(source.fileId, alice);
    expect(reads).toBe(1);
    expect(artifact.storageKey).toMatch(/\.txt$/);
    expect(app.generated()).toEqual([artifact.storageKey]);
  });

  it('stores under the version being processed even when the processor changes its input', async () => {
    const app = setup(proposing('stamp', (input) => {
      input.fileId = 'file_other';
      input.versionId = 'ver_other';
      return ['out/a.txt'];
    }));
    const source = await app.source(alice, 'src/one.txt');
    const [artifact] = await app.run(alice, source);

    expect(artifact).toMatchObject(source);
    expect(app.generated()).toEqual([artifact.storageKey]);
  });

  it('leaves an artifact stored under an earlier key readable until its version is processed again', async () => {
    const app = setup(proposing('stamp', () => ['out/a.txt'], () => 'summary'));
    const source = await app.source(alice, 'src/one.txt');
    await legacySource(app.database, source.fileId);
    const earlierKey = `filefn/generated-artifacts/art_${'0'.repeat(20)}-summary.txt`;
    app.objects.set(earlierKey, new TextEncoder().encode('earlier'));
    await app.database.create({
      model: 'fileArtifacts',
      data: {
        ...source, artifactId: 'art_earlier', kind: 'summary', storageKey: earlierKey, mimeType: 'text/plain', size: 7,
        metadata: { processing: { source: 'server', storageTarget: 'default' } }, createdAt: '2026-01-01T00:00:00.000Z',
      },
      namespace: NAMESPACE,
    });

    const read = await app.processing.getArtifactDownloadStreamForFile(source.fileId, 'art_earlier', alice);
    expect(await new Response(read.stream).text()).toBe('earlier');

    const [replaced] = await app.run(alice, source);
    expect(replaced.artifactId).toBe('art_earlier');
    expect(replaced.storageKey).toMatch(VERSIONED_KEY);
    expect(text(app.objects.get(earlierKey))).toBe('earlier');
  });

  it('hides an unmarked server row on a marked version and stores tagged client artifacts', async () => {
    const app = setup(proposing('stamp', () => ['out/a.txt']));
    const source = await app.source(alice, 'src/one.txt');
    const [old] = await app.run(alice, source);
    await app.database.updateMany({
      model: 'fileArtifacts', where: [{ field: 'artifactId', operator: 'eq', value: old.artifactId }],
      data: { generationId: null }, namespace: NAMESPACE,
    });
    const client = await app.processing.attachClientArtifact({
      ...source, kind: 'thumbnail-small', mimeType: 'image/png', body: new Blob(['test image']),
    }, alice);

    expect(client).not.toHaveProperty('generationId');
    expect(await app.database.findOne({
      model: 'fileArtifacts', where: [{ field: 'artifactId', operator: 'eq', value: client.artifactId }], namespace: NAMESPACE,
    })).toHaveProperty('generationId', await markOf(app.database, source.versionId));
    expect(await app.processing.listArtifactsForFile(source.fileId, alice, { limit: 1 })).toEqual([client]);
    await expect(app.processing.getArtifactDownloadUrlForFile(source.fileId, old.artifactId, alice)).rejects.toMatchObject({ status: 404 });
    const read = await app.processing.getArtifactDownloadStreamForFile(source.fileId, client.artifactId, alice);
    expect(await new Response(read.stream).text()).toBe('test image');
  });
});

describe('objects and errors of a run that fails', () => {
  const DISPLACED = 'filefn.displaced-object';

  /** An app whose artifact rows cannot be written while `failing.on`; `onUpload` runs before each object is stored. */
  async function failingRows(onUpload: () => Promise<void> = async () => {}) {
    const failing = { on: false, afterCommit: false };
    const app = setup(proposing('stamp', () => ['out/a.txt'], () => 'summary'));
    const { database } = app;
    const create = database.create.bind(database);
    const updateMany = database.updateMany.bind(database);
    const refuse = () => Promise.reject(new Error('row write failed'));
    database.create = ((params: Parameters<typeof create>[0]) =>
      failing.on && params.model === 'fileArtifacts' && params.data.kind === 'summary' ? refuse() : create(params)) as typeof database.create;
    database.updateMany = ((params: Parameters<typeof updateMany>[0]) =>
      failing.on && params.model === 'fileArtifacts'
        ? (failing.afterCommit ? updateMany(params) : Promise.resolve()).then(refuse)
        : updateMany(params)) as typeof database.updateMany;
    const open = app.storage.openUploadStream!.bind(app.storage);
    app.storage.openUploadStream = async (...args: Parameters<typeof open>) => {
      await onUpload();
      return open(...args);
    };
    // By key: this adapter does not enforce the unique `artifactId`, so a replaced object may have two equal records.
    const records = async () => [...new Set((await database.findMany<{ storageKey: string }>({
      model: 'fileArtifacts', where: [{ field: 'kind', operator: 'eq', value: DISPLACED }], namespace: NAMESPACE,
    })).map((row) => row.storageKey))];
    return { app, failing, records, source: await app.source(alice, 'src/one.txt') };
  }

  it.each([
    ['a first artifact', false, false],
    ['a replacement of an earlier-key artifact', true, false],
    ['a replacement whose row write landed but was reported as failed', true, true],
  ])('records the object of %s before its upload, until a row names it', async (_case, replaces, afterCommit) => {
    const recordedAtUpload: string[][] = [];
    const { app, failing, records, source } = await failingRows(async () => { recordedAtUpload.push(await records()); });
    const earlierKey = `filefn/generated-artifacts/art_${'0'.repeat(20)}-summary.txt`;
    if (replaces) {
      await legacySource(app.database, source.fileId);
      app.objects.set(earlierKey, new Uint8Array([1]));
      await app.database.create({
        model: 'fileArtifacts',
        data: {
          ...source, artifactId: 'art_earlier', kind: 'summary', storageKey: earlierKey, mimeType: 'text/plain', size: 1,
          metadata: { processing: { source: 'server', storageTarget: 'default' } }, createdAt: '2026-01-01T00:00:00.000Z',
        },
        namespace: NAMESPACE,
      });
    }
    const displaced = replaces ? [earlierKey] : [];

    Object.assign(failing, { on: true, afterCommit });
    await app.run(alice, source);
    const stored = app.generated().filter((key) => key !== earlierKey);
    expect(stored).toHaveLength(1);
    expect(recordedAtUpload).toEqual([stored]);
    expect((await records()).sort()).toEqual([...stored, ...displaced].sort());

    failing.on = false;
    const [row] = await app.run(alice, source);
    expect(row.storageKey).toBe(stored[0]);
    expect(await records()).toEqual(displaced);
  });

  it('keeps the record of an object whose row was never written when its file is deleted', async () => {
    const { app, failing, records, source } = await failingRows();
    failing.on = true;
    await app.run(alice, source);
    failing.on = false;
    await app.deleteFile(alice, source);

    expect(app.generated()).toHaveLength(1);
    expect(await records()).toEqual(app.generated());
  });

  it('removes the object and its record when the version is deleted before a queued job writes the row', async () => {
    let onUpload = async () => {};
    const { app, failing, records, source } = await failingRows(() => onUpload());
    const job = await app.enqueue(alice, source);
    onUpload = async () => {
      await app.deleteFile(alice, source);
      failing.on = true;
    };

    expect(await app.jobHandler.handle(job, delivery(1))).toEqual({ status: 'dropped', reason: 'version-deleted' });
    expect(app.generated()).toEqual([]);
    expect(await records()).toEqual([]);
  });

  it.each([
    ['a refused key', ['../escape.txt'], ['processing.completed', 'processing.failed']],
    ['no error', ['out/a.txt'], ['processing.completed']],
  ])('reports the errors of a run without a queue: %s', async (_case, keys, expected) => {
    const events = createEventEmitter();
    const seen: string[] = [];
    const messages: unknown[] = [];
    events.on('processing.completed', () => { seen.push('processing.completed'); });
    events.on('processing.failed', (event) => {
      seen.push('processing.failed');
      messages.push(event.error);
    });
    const scheduled: (() => Promise<unknown>)[] = [];
    const host = createProcessingService({
      db: memoryAdapter(), storage: createInspectableMemoryStorage().storage, events, namespace: NAMESPACE,
      processors: [proposing('stamp', () => keys)],
      background: { schedule: (task) => { scheduled.push(task); }, track: () => {} },
    });
    await host.triggerProcessing({
      fileId: 'file_1', versionId: 'ver_1', storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'one.txt',
    }, alice);
    await scheduled[0]();

    expect(seen).toEqual(expected);
    expect(messages).toEqual(expected.length > 1 ? ['stamp: processor emitted an unsafe storage key for text-0: dot segment'] : []);
  });
});

describe('runs without a queue of files FileFn stores', () => {
  const reader = { principalId: 'reader', tenantId: 'tenant-a' };
  const createdAt = '2026-01-01T00:00:00.000Z';
  type Moment = 'before the run reads the file' | 'while the processor runs' | 'while the object is uploaded'
    | 'before the row is inserted' | 'once the row is inserted' | 'while the file is absent';

  /**
   * An app whose files the whole tenant may read. The owner deletes the processed file at `deleteAt.moment`, and
   * `importedBy` then imports the same object, which gets the same IDs, and processes it to the end when `processed`.
   */
  function sharedFiles(options: {
    sameTimestamp?: boolean;
    observeInsert?: (app: ReturnType<typeof createFileFn>, row: FileArtifactRecord, service: ReturnType<typeof createProcessingService>) => Promise<void>;
  } = {}) {
    const { storage, objects } = createInspectableMemoryStorage();
    const database = memoryAdapter();
    const deleteAt: { moment?: Moment; importedBy?: Caller; processed?: boolean } = {};
    const attempts: string[] = [];
    const sourceMimeType = options.observeInsert ? 'image/png' : 'text/plain';
    let originalMark: string | null = null;
    const deletes: string[] = [];
    const settled: string[] = [];
    const work: Promise<unknown>[] = [];
    const reach = async (moment: Moment, fileId: string, beforeImport?: () => Promise<unknown>) => {
      if (deleteAt.moment !== moment) return;
      deleteAt.moment = undefined;
      await app.services.files.deleteFile(fileId, alice);
      deletes.length = 0;
      await beforeImport?.();
      if (!deleteAt.importedBy) return;
      expect((await importNote(deleteAt.importedBy, options.sameTimestamp ? createdAt : undefined)).fileId).toBe(fileId);
      if (deleteAt.processed) await app.services.processing.backfillMissingRenders({ mimeTypes: ['text/plain'] });
    };
    const importNote = async (caller: Caller, createdAt?: string) => {
      objects.set('src/note.txt', new Uint8Array([1, 2, 3]));
      const { file, version } = await app.services.files.importObject({
        ...caller, policy: 'note', storageKey: 'src/note.txt', fileName: 'note.txt', mimeType: sourceMimeType, size: 3, createdAt,
      });
      return { fileId: file.fileId, versionId: version.versionId };
    };
    let processing = '';
    let sequence = 0;
    const kind = options.observeInsert ? 'thumbnail-small' : 'summary';
    const stamp = proposing('stamp', () => ['out/a.txt'], () => 'summary');
    const app = createFileFn({
      database, storage, namespace: NAMESPACE,
      policies: [{ name: 'note', contentTypes: [sourceMimeType], visibility: 'shared' }],
      auth: { resolveSession: async () => reader },
      runtime: { defer: (task) => { work.push(Promise.resolve(task)); } },
      processing: {
        enabled: true,
        processors: [{
          ...stamp,
          process: async (input, getData) => {
            processing = input.fileId;
            const run = ++sequence;
            await reach('while the processor runs', input.fileId);
            const result = await stamp.process(input, getData);
            for (const artifact of result.artifacts ?? []) {
              artifact.kind = kind;
              if (options.observeInsert) artifact.mimeType = 'image/png';
              artifact.data = new TextEncoder().encode(`run ${run}`);
            }
            return result;
          },
        }],
      },
    });
    for (const event of ['processing.completed', 'processing.failed'] as const) app.events.on(event, () => { settled.push(event); });

    const findMany = database.findMany.bind(database);
    database.findMany = (async (params: Parameters<typeof findMany>[0]) => {
      const fileId = params.model === 'fileArtifacts' && params.where?.find((part) => 'field' in part && part.field === 'fileId');
      if (fileId && 'value' in fileId) await reach('before the run reads the file', fileId.value as string);
      return findMany(params);
    }) as typeof database.findMany;
    const create = database.create.bind(database);
    database.create = (async (params: Parameters<typeof create>[0]) => {
      if (params.model !== 'fileArtifacts' || !isGeneratedArtifactKey(String(params.data.storageKey))) return create(params);
      attempts.push('record');
      if (params.data.kind !== kind) return create(params);
      await reach('before the row is inserted', processing);
      // As the schema declares; the memory adapter does not enforce it.
      const insert = async () => {
        const taken = await findMany({ model: 'fileArtifacts', where: [{ field: 'artifactId', operator: 'eq', value: params.data.artifactId }], namespace: NAMESPACE });
        if (taken.length > 0) throw new Error('UNIQUE constraint failed: artifactId');
        return create(params);
      };
      let row: Awaited<ReturnType<typeof insert>> | undefined;
      await reach('while the file is absent', processing, async () => { row = await insert(); });
      row ??= await insert();
      await reach('once the row is inserted', processing);
      if (options.observeInsert) {
        const service = createProcessingService({ db: database, storage, namespace: NAMESPACE, events: app.events });
        await options.observeInsert(app, params.data as unknown as FileArtifactRecord, service);
      }
      return row;
    }) as typeof database.create;
    const open = storage.openUploadStream!.bind(storage);
    storage.openUploadStream = async (...args: Parameters<typeof open>) => {
      if (isGeneratedArtifactKey(args[0].key)) {
        attempts.push('upload');
        await reach('while the object is uploaded', processing);
      }
      return open(...args);
    };
    const remove = storage.deleteObject!.bind(storage);
    storage.deleteObject = (object) => {
      deletes.push(object.key);
      return remove(object);
    };

    return {
      app, database, objects, deleteAt, attempts, settled,
      /** Objects deleted since the owner's delete was over. */
      deletes,
      stored: () => objects.keys().filter((key) => isGeneratedArtifactKey(key)),
      /** Rows that name an artifact, not a record of an object. */
      rows: () => findMany({ model: 'fileArtifacts', where: [{ field: 'kind', operator: 'eq', value: 'summary' }], namespace: NAMESPACE }),
      records: async () => (await findMany<{ storageKey: string }>({ model: 'fileArtifacts', where: [], namespace: NAMESPACE }))
        .map((row) => row.storageKey).filter((key) => isGeneratedArtifactKey(key)),
      originalMark: () => originalMark,
      async source() {
        const ids = await importNote(alice, createdAt);
        originalMark = await markOf(database, ids.versionId);
        return ids;
      },
      /** Waits for the background work, including work that work schedules. */
      async finish() {
        for (let done = 0; done < work.length; done += 1) await work[done];
      },
    };
  }

  type Shared = ReturnType<typeof sharedFiles>;
  const entryPoints: Record<string, (shared: Shared, arm: () => void) => Promise<unknown>> = {
    'a trigger by a reader': async ({ app, source }, arm) => {
      const { fileId, versionId } = await source();
      arm();
      return app.services.processing.triggerProcessingForFile(fileId, reader, versionId);
    },
    'the process route called by a reader': async ({ app, source }, arm) => {
      const { fileId } = await source();
      arm();
      const response = await app.router.handle(new Request(`http://localhost/${fileId}/process`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      }));
      expect(response!.status).toBe(200);
    },
    'a backfill': async ({ app, source }, arm) => {
      await source();
      arm();
      expect(await app.services.processing.backfillMissingRenders({ mimeTypes: ['text/plain'] }, reader)).toMatchObject({ failed: 0 });
    },
    'an upload': async ({ app }, arm) => {
      const body = Buffer.from([1, 2, 3]);
      const { uploadSessionId } = await app.createUploadSession({ policy: 'note', fileName: 'note.txt', size: 3, mimeType: 'text/plain' }, alice);
      const { etag, size } = await app.services.uploads.uploadPartBytes(uploadSessionId, 1, body, 3, alice);
      await app.completeUploadPart({ uploadSessionId, partNumber: 1, etag, size }, alice);
      arm();
      return app.completeUploadSession({ uploadSessionId }, alice);
    },
  };

  it.each(Object.keys(entryPoints).flatMap((entry) => [
    [entry, 'before the run reads the file', []],
    [entry, 'while the processor runs', []],
    [entry, 'while the object is uploaded', ['record', 'upload']],
    [entry, 'before the row is inserted', ['record', 'upload', 'record']],
  ] as [string, Moment, string[]][]))('%s publishes nothing of a file its owner deletes %s', async (entry, moment, attempts) => {
    const shared = sharedFiles();
    await entryPoints[entry](shared, () => { shared.deleteAt.moment = moment; });
    await shared.finish();

    expect(shared.deleteAt.moment).toBeUndefined();
    expect(shared.attempts).toEqual(attempts);
    // An object already uploaded is kept, with its record; its row is not.
    expect(shared.stored()).toHaveLength(attempts.includes('upload') ? 1 : 0);
    expect([...new Set(await shared.records())]).toEqual(shared.stored());
    // An insert already in flight can land, retaining the old mark and object locator.
    expect(await shared.rows()).toHaveLength(moment === 'before the row is inserted' ? 1 : 0);
    expect(shared.deletes).toEqual([]);
    expect(shared.settled).toEqual([]);
  });

  const importable = Object.keys(entryPoints).filter((entry) => entry !== 'an upload');
  const moments: Moment[] = ['before the run reads the file', 'while the processor runs', 'while the object is uploaded', 'before the row is inserted'];
  const summaryKey = (owner: Caller, ids: { fileId: string; versionId: string }, generationId: string | null) =>
    versionBoundArtifactKey({ ...scope, ownerId: owner.principalId, tenantId: owner.tenantId, generationId, ...ids }, 'summary', 'out/a.txt');

  /** Runs `entry` while its file is deleted and imported again, and returns the new file's artifacts. */
  async function reimport(entry: string, deleteAt: Shared['deleteAt'] & { importedBy: Caller }) {
    const shared = sharedFiles();
    await entryPoints[entry](shared, () => { Object.assign(shared.deleteAt, deleteAt); });
    await shared.finish();
    expect(shared.deleteAt.moment).toBeUndefined();
    const { files: [row] } = await shared.app.listFiles({}, deleteAt.importedBy);
    const ids = { fileId: row.fileId, versionId: row.currentVersionId! };
    const artifacts = await shared.app.services.processing.listArtifactsForFile(ids.fileId, deleteAt.importedBy);
    return { ...shared, ids, keys: artifacts.map((artifact) => artifact.storageKey) };
  }

  it.each(importable.flatMap((entry) => [bob, alice].flatMap((owner) => moments.map((moment) => [entry, owner.principalId, moment, owner] as const))))(
    '%s publishes nothing for the file %s imports again %s', async (entry, _name, moment, importedBy) => {
      const { ids, keys, stored, records, deletes, settled, originalMark } = await reimport(entry, { moment, importedBy });

      expect(keys).toEqual([]);
      expect(stored()).toEqual(moments.indexOf(moment) < 2 ? [] : [summaryKey(alice, ids, originalMark())]);
      expect(new Set(await records())).toEqual(new Set(stored()));
      expect(deletes).toEqual([]);
      expect(settled).toEqual([]);
    },
  );

  it.each(importable.flatMap((entry) => [bob, alice].flatMap((owner) =>
    [...moments, 'once the row is inserted' as const].map((moment) => [entry, owner.principalId, moment, owner] as const))))(
    '%s leaves the artifacts of the file %s imports and processes again %s', async (entry, _name, moment, importedBy) => {
      const { database, ids, keys, stored, deletes, settled } = await reimport(entry, { moment, importedBy, processed: true });

      const key = summaryKey(importedBy, ids, await markOf(database, ids.versionId));
      expect(keys).toEqual([key]);
      expect(stored()).toContain(key);
      expect(deletes).toEqual([]);
      // Of the new file's own run only.
      expect(settled).toEqual(['processing.completed']);
    },
  );

  it.each(Object.keys(entryPoints))('%s stores under the owner on the file row', async (entry) => {
    const shared = sharedFiles();
    await entryPoints[entry](shared, () => {});
    await shared.finish();

    const { files: [row] } = await shared.app.listFiles({}, alice);
    const ids = { fileId: row.fileId, versionId: row.currentVersionId };
    const key = summaryKey(alice, ids, await markOf(shared.database, ids.versionId));
    expect(shared.stored()).toEqual([key]);
    expect(shared.settled).toEqual(['processing.completed']);
  });

  async function visibleArtifactReads({ services }: ReturnType<typeof createFileFn>, row: FileArtifactRecord, owner: Caller,
    service: ReturnType<typeof createProcessingService>) {
    const { fileId, artifactId } = row;
    const { processing, files } = services;
    const reads = await Promise.allSettled([
      service.getArtifactDownloadUrl(artifactId, owner),
      processing.getArtifactDownloadUrlForFile(fileId, artifactId, owner),
      processing.getArtifactDownloadStreamForFile(fileId, artifactId, owner),
    ]);
    return {
      list: (await processing.listArtifactsForFile(fileId, owner)).some((artifact) => artifact.artifactId === artifactId),
      render: (await files.getRenderDescriptor(fileId, { intent: 'thumbnail' }, owner)).source?.mode === 'artifact',
      downloads: reads.map((read) => read.status === 'fulfilled'),
    };
  }

  it('keeps a late artifact row invisible to the new owner while the write is in flight', async () => {
    const observed: Awaited<ReturnType<typeof visibleArtifactReads>>[] = [];
    const shared = sharedFiles({ observeInsert: async (app, row, service) => { observed.push(await visibleArtifactReads(app, row, bob, service)); } });
    await entryPoints['a trigger by a reader'](shared, () => {
      Object.assign(shared.deleteAt, { moment: 'before the row is inserted', importedBy: bob });
    });
    await shared.finish();
    expect(observed).toEqual([{ list: false, render: false, downloads: [false, false, false] }]);
  });

  it.each([alice, bob].flatMap((owner) =>
    (['once the row is inserted', 'while the file is absent', 'before the row is inserted'] as const)
      .map((moment) => [owner.principalId, moment, owner] as const),
  ))('hides old artifacts after %s imports a replacement when deletion ran %s', async (_name, moment, owner) => {
    const observed: Awaited<ReturnType<typeof visibleArtifactReads>>[] = [];
    const shared = sharedFiles({
      sameTimestamp: true,
      async observeInsert(app, row, service) {
        // Share links read the source version directly, including during this race.
        const { token } = await app.services.shares.createShareLink({ fileId: row.fileId, versionId: row.versionId }, owner);
        const source = await app.services.shares.getDownloadStreamViaShareLink(token, owner);
        expect([...new Uint8Array(await new Response(source.stream).arrayBuffer())]).toEqual([1, 2, 3]);
        observed.push(await visibleArtifactReads(app, row, owner, service));
      },
    });
    await entryPoints['a trigger by a reader'](shared, () => {
      Object.assign(shared.deleteAt, { moment, importedBy: owner });
    });
    await shared.finish();
    expect(observed).toEqual([{ list: false, render: false, downloads: [false, false, false] }]);
  });

  it('keeps the new object intact when a previous generation finishes uploading last', async () => {
    const shared = sharedFiles();
    await entryPoints['a trigger by a reader'](shared, () => {
      Object.assign(shared.deleteAt, { moment: 'while the object is uploaded', importedBy: alice, processed: true });
    });
    await shared.finish();
    const { files: [file] } = await shared.app.listFiles({}, alice);
    const [artifact] = await shared.app.services.processing.listArtifactsForFile(file.fileId, alice);
    expect(text(shared.objects.get(artifact.storageKey))).toBe('run 2');
    expect(shared.stored()).toHaveLength(2);
  });

  it('drops an old run even when the owner and both creation timestamps are reused', async () => {
    const shared = sharedFiles({ sameTimestamp: true });
    await entryPoints['a trigger by a reader'](shared, () => {
      Object.assign(shared.deleteAt, { moment: 'while the processor runs', importedBy: alice });
    });
    await shared.finish();
    const { files: [file] } = await shared.app.listFiles({}, alice);
    expect(await shared.app.services.processing.listArtifactsForFile(file.fileId, alice)).toEqual([]);
    expect(shared.stored()).toEqual([]);
  });
});

describe('runs that a delete, an import or an upgrade overtakes', () => {
  const failing: Processor = {
    name: 'failing', supportedMimeTypes: ['*/*'], process: async () => ({ success: false, error: 'example failure' }),
  };

  /** An app with one processor, a queue-less host on the same data whose runs wait in `scheduled`, and its events. */
  function overtaken(...earlier: Processor[]) {
    const processors = [...earlier, proposing('stamp', () => ['out/a.txt'], () => 'ocr-text')];
    const app = setup(...processors);
    const events = createEventEmitter();
    const seen: string[] = [];
    for (const event of ['processing.completed', 'processing.failed'] as const) events.on(event, () => { seen.push(event); });
    const scheduled: (() => Promise<unknown>)[] = [];
    const host = createProcessingService({
      db: app.database, storage: app.storage, events, namespace: NAMESPACE,
      processors,
      background: { schedule: (task) => { scheduled.push(task); }, track: () => {} },
    });
    const trigger = (ids: { fileId: string; versionId: string }) => host.triggerProcessing({
      ...ids, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'source.bin', force: true,
    }, alice);
    const rows = (kind: string) => app.database.findMany<FileArtifactRecord>({
      model: 'fileArtifacts', where: [{ field: 'kind', operator: 'eq', value: kind }], namespace: NAMESPACE,
    });
    /** Gives the unmarked file the mark it gets when a replacement upload is opened. */
    const openReplacement = ({ fileId }: { fileId: string }) => app.database.updateMany({
      model: 'files', where: [{ field: 'fileId', operator: 'eq', value: fileId }],
      data: { generationId: 'gen_legacy_example' }, namespace: NAMESPACE,
    });
    return { app, host, seen, scheduled, trigger, rows, openReplacement };
  }

  it.each(['deleted and imported again', 'imported only'])('a deferred standalone run stores nothing for a file %s after its trigger', async (change) => {
    const { app, seen, scheduled, trigger, rows } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    if (change === 'imported only') await app.deleteFile(alice, source);
    await trigger(source);
    if (change !== 'imported only') await app.deleteFile(alice, source);
    expect(await app.source(bob, 'src/one.txt')).toEqual(source);
    await scheduled[0]();

    expect(await rows('ocr-text')).toEqual([]);
    expect(app.generated()).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('a run triggered before its version was stored stores nothing for an unmarked file found later', async () => {
    const { app, seen, scheduled, trigger, rows } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    await app.deleteFile(alice, source);
    await trigger(source);
    expect(await app.source(bob, 'src/one.txt')).toEqual(source);
    await legacySource(app.database, source.fileId);
    await scheduled[0]();

    expect(await rows('ocr-text')).toEqual([]);
    expect(app.generated()).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('checks and runs a queued job for the marks it was delivered with', async () => {
    const { app, host, seen, rows } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    const job = await app.enqueue(alice, source) as { generation: { file: string | null; version: string | null } };
    await app.deleteFile(alice, source);
    expect(await app.source(bob, 'src/one.txt')).toEqual(source);
    const mark = await markOf(app.database, source.versionId);
    const run = host.processJob(job, { attempts: 1, finalAttempt: true });
    Object.assign(job.generation, { file: mark, version: mark });
    expect(await run).toEqual({ status: 'dropped', reason: 'version-deleted' });
    expect(await rows('ocr-text')).toEqual([]);
    expect(app.generated()).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('reports nothing for a queued job whose first read of the version fails on its last delivery', async () => {
    const { app, host, seen } = overtaken();
    const job = await app.enqueue(alice, await app.source(alice, 'src/one.txt'));
    const findOne = app.database.findOne.bind(app.database);
    app.database.findOne = (async (params: Parameters<typeof findOne>[0]) => {
      if (params.model === 'fileVersions') throw new Error('database unavailable');
      return findOne(params);
    }) as typeof app.database.findOne;
    expect(await host.processJob(job, { attempts: 1, finalAttempt: false })).toEqual({ status: 'retry', errors: ['database unavailable'] });
    expect(await host.processJob(job, { attempts: 2, finalAttempt: true })).toEqual({ status: 'failed', errors: ['database unavailable'] });
    expect(seen).toEqual([]);
  });

  it('finishes runs and client artifacts of an unmarked version when its file gets a legacy mark meanwhile', async () => {
    const { app, host, seen, scheduled, trigger, rows, openReplacement } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    await legacySource(app.database, source.fileId);
    const job = await app.enqueue(alice, source);
    await trigger(source);
    const first = await host.attachClientArtifact(
      { ...source, kind: 'thumbnail-small', mimeType: 'image/png', body: new Uint8Array([1]) }, alice);

    let sent = false;
    const second = await host.attachClientArtifact({
      ...source, kind: 'thumbnail-small', mimeType: 'image/png',
      body: new ReadableStream({
        async pull(controller) {
          if (sent) return controller.close();
          sent = true;
          await openReplacement(source);
          controller.enqueue(new Uint8Array([2]));
        },
      }),
    }, alice);
    expect(app.objects.get(second.storageKey)).toEqual(new Uint8Array([2]));
    expect(app.objects.get(first.storageKey)).toBeUndefined();
    expect((await rows('thumbnail-small')).map((row) => row.storageKey)).toEqual([second.storageKey]);

    await scheduled[0]();
    expect(seen).toEqual(['processing.completed']);
    expect(await app.jobHandler.handle(job, delivery(1))).toMatchObject({ status: 'completed', artifactsCreated: 1 });
  });

  it.each(['without a queue', 'from a queue'])('keeps a record of an object whose row lands %s between the artifact list and the delete', async (mode) => {
    const { app, scheduled, trigger, rows } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    const job = mode === 'from a queue' ? await app.enqueue(alice, source) : await trigger(source);
    const { database } = app;
    const create = database.create.bind(database);
    const deleteMany = database.deleteMany.bind(database);
    let landed = false;
    database.create = (async (params: Parameters<typeof create>[0]) => {
      if (landed || params.data.kind !== 'ocr-text') return create(params);
      let row: unknown;
      database.deleteMany = (async (removed: Parameters<typeof deleteMany>[0]) => {
        if (removed.model === 'fileArtifacts' && !landed) {
          landed = true;
          row = await create(params);
        }
        return deleteMany(removed);
      }) as typeof database.deleteMany;
      await app.deleteFile(alice, source);
      // The same IDs are stored again, so no cleanup by the old run applies.
      await app.source(bob, 'src/one.txt');
      return row;
    }) as typeof database.create;
    await (mode === 'from a queue' ? app.jobHandler.handle(job, delivery(1)) : scheduled[0]());

    expect(landed).toBe(true);
    expect(await rows('ocr-text')).toEqual([]);
    expect(app.generated()).toHaveLength(1);
    expect((await rows('filefn.displaced-object')).map((row) => row.storageKey)).toEqual(expect.arrayContaining(app.generated()));
  });

  it.each([
    ['without a queue', 'every processor succeeded', []],
    ['without a queue', 'one processor failed', [failing]],
    ['from a queue', 'every processor succeeded', []],
    ['from a queue', 'one processor failed', [failing]],
  ] as const)('reports nothing for a run %s when %s and its file is replaced while its records are removed', async (mode, _result, earlier) => {
    const { app, host, seen, scheduled, trigger } = overtaken(...earlier);
    const source = await app.source(alice, 'src/one.txt');
    const job = mode === 'from a queue' ? await app.enqueue(alice, source) : await trigger(source);
    const { database } = app;
    const remove = database.delete.bind(database);
    let replaced = false;
    database.delete = (async (params: Parameters<typeof remove>[0]) => {
      if (params.model === 'fileArtifacts' && !replaced) {
        replaced = true;
        await app.deleteFile(alice, source);
        expect(await app.source(bob, 'src/one.txt')).toEqual(source);
      }
      return remove(params);
    }) as typeof database.delete;
    if (mode === 'from a queue') {
      expect(await host.processJob(job, { attempts: 1, finalAttempt: true })).toEqual({ status: 'dropped', reason: 'version-deleted' });
    } else {
      await scheduled[0]();
    }

    expect(replaced).toBe(true);
    expect(seen).toEqual([]);
    expect(await app.processing.listArtifactsForFile(source.fileId, bob)).toEqual([]);
  });

  it.each(['without a queue', 'from a queue', 'by a backfill'] as const)('reports nothing for a run %s when the read after its records are removed fails', async (mode) => {
    const { app, host, seen, scheduled, trigger } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    const job = mode === 'from a queue' ? await app.enqueue(alice, source) : undefined;
    if (mode === 'without a queue') await trigger(source);
    const { database } = app;
    const remove = database.delete.bind(database);
    const findOne = database.findOne.bind(database);
    let removed = false;
    database.delete = (async (params: Parameters<typeof remove>[0]) => {
      removed = params.model === 'fileArtifacts';
      return remove(params);
    }) as typeof database.delete;
    database.findOne = (async (params: Parameters<typeof findOne>[0]) => {
      if (removed && params.model === 'fileVersions') throw new Error('database unavailable');
      return findOne(params);
    }) as typeof database.findOne;
    if (mode === 'from a queue') {
      expect(await host.processJob(job, { attempts: 1, finalAttempt: false })).toMatchObject({ status: 'retry' });
      removed = false;
      const { idempotencyKey, ...rest } = job as Record<string, unknown>;
      expect(await host.processJob({ ...rest, idempotencyKey: `${idempotencyKey}-again` }, { attempts: 2, finalAttempt: true }))
        .toEqual({ status: 'failed', errors: ['database unavailable'] });
    } else if (mode === 'by a backfill') {
      expect(await host.backfillMissingRenders({ mimeTypes: ['text/plain'] }, alice)).toMatchObject({ failed: 1 });
    } else {
      await scheduled[0]();
    }

    expect(removed).toBe(true);
    expect(seen).toEqual([]);
  });

  it('reports a job queued without marks for a marked version as failed, and still runs one for an unmarked version', async () => {
    const { app, host, seen, rows } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    const { generation, ...earlier } = await app.enqueue(alice, source) as Record<string, unknown>;
    expect(generation).toEqual({ file: await markOf(app.database, source.versionId), version: await markOf(app.database, source.versionId) });

    expect(await host.processJob(earlier, { attempts: 1, finalAttempt: false })).toEqual({
      status: 'failed', errors: [expect.stringContaining('queued by an earlier FileFn server')],
    });
    expect(seen).toEqual(['processing.failed']);
    expect(await rows('ocr-text')).toEqual([]);

    await legacySource(app.database, source.fileId);
    expect(await host.processJob(earlier, { attempts: 1, finalAttempt: false })).toMatchObject({ status: 'completed', artifactsCreated: 1 });
  });

  it.each(['read', 'write'] as const)('keeps a file that gets its legacy mark during the %s check, and refuses one stored again', async (check) => {
    const { app, openReplacement } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    await legacySource(app.database, source.fileId);
    let during: () => Promise<unknown> = () => openReplacement(source);
    const allow = async () => { await during(); return true; };
    const checked = createProcessingService({
      db: app.database, storage: app.storage, events: createEventEmitter(), namespace: NAMESPACE,
      readChecker: { canReadFile: allow }, writeChecker: { canWriteFile: allow },
    });
    const call = () => check === 'read'
      ? checked.listArtifactsForFile(source.fileId, alice)
      : checked.attachClientArtifact({ ...source, kind: 'thumbnail-small', mimeType: 'image/png', body: new Uint8Array([1]) }, alice);
    await call();

    await legacySource(app.database, source.fileId);
    during = async () => {
      await app.deleteFile(alice, source);
      await app.source(alice, 'src/one.txt');
    };
    await expect(call()).rejects.toMatchObject({ code: 'FILEFN_NOT_FOUND' });
  });

  it('lists the artifacts of a file with many versions within the 100 parameters D1 binds', async () => {
    const { app } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    const generationId = await markOf(app.database, source.versionId);
    const count = 205;
    for (let index = 0; index < count; index += 1) {
      const row = {
        fileId: source.fileId, versionId: `ver-${index}`, generationId, storageKey: `src/${index}`,
        mimeType: 'text/plain', size: 3, createdAt: new Date(index).toISOString(),
      };
      await app.database.create({ model: 'fileVersions', data: row, namespace: NAMESPACE });
      await app.database.create({ model: 'fileArtifacts', data: { ...row, artifactId: `art-${index}`, kind: 'ocr-text' }, namespace: NAMESPACE });
    }
    const findMany = app.database.findMany.bind(app.database);
    const bound: number[] = [];
    app.database.findMany = (async (params: Parameters<typeof findMany>[0]) => {
      // A limit and an offset are bound as well.
      bound.push(2 + (params.where ?? []).flatMap(({ value }) => value).length);
      return findMany(params);
    }) as typeof app.database.findMany;

    const listed = await app.processing.listArtifactsForFile(source.fileId, alice);
    expect(listed.map((row) => row.artifactId)).toEqual(Array.from({ length: count }, (_, index) => `art-${count - 1 - index}`));
    expect(Math.max(...bound)).toBeGreaterThan(50);
    expect(Math.max(...bound)).toBeLessThanOrEqual(100);
  });

  it('starts processing of an upload through the public trigger of a wrapped or host-made service', async () => {
    const { app, host, scheduled } = overtaken();
    const generation = { file: 'gen_example', version: 'gen_example' };
    const input = { fileId: 'file-1', versionId: 'ver-1', storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'source.bin' };
    const calls: unknown[] = [];
    const wrapped = { ...host, triggerProcessing: async (...args: unknown[]) => { calls.push(args); return { enqueued: true }; } };

    expect(await triggerStoredProcessing(wrapped, input, alice, generation)).toEqual({ enqueued: true });
    expect(calls).toEqual([[input, alice]]);
    expect(await triggerStoredProcessing(host, input, alice, generation)).toEqual({ enqueued: false });
    expect(calls).toHaveLength(1);
    // The service's own trigger holds the run to the upload's marks.
    await scheduled[0]();
    expect(app.generated()).toEqual([]);
  });

  it.each([false, true])('serves the process route from a host-made service with the published methods (force: %s)', async (force) => {
    const { app, host } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    const triggerProcessing = vi.fn(async () => ({ enqueued: true, jobId: 'job-example' }));
    const own: ProcessingService = { ...host, triggerProcessing };
    const routes = createProcessingRoutes({ service: own, auth: { resolveSession: async () => alice } });
    const request = new Request('https://files.example.test/process', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force }),
    });
    const response = await routes.triggerProcessing(request, source.fileId);

    expect(await response.json()).toMatchObject({ data: { processing: { enqueued: true, jobId: 'job-example' } } });
    expect(triggerProcessing).toHaveBeenCalledWith(expect.objectContaining({ ...source, force }), expect.objectContaining(alice));
  });

  type Trigger = ProcessingService['triggerProcessing'];
  /** How a host's wrapper may pass a trigger on to the service it wraps. */
  const wrappers: Record<string, (host: ProcessingService) => Trigger> = {
    'passes both arguments on': (host) => (input, ctx) => host.triggerProcessing(input, ctx),
    'rebuilds the input and the context': (host) => ({ fileId, versionId, storageKey, mimeType, size, fileName, force }, { principalId, tenantId }) =>
      host.triggerProcessing({ fileId, versionId, storageKey, mimeType, size, fileName, force }, { principalId, tenantId }),
    'triggers after a timer': (host) => async (input, ctx) => {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      return host.triggerProcessing(input, ctx);
    },
    'runs the processors itself': (host) => async ({ force, owner, ...input }, ctx) => {
      await host.runProcessing(input, ctx, { force, owner });
      return { enqueued: false };
    },
  };

  interface AuthorizedVersion { file: PublicFile; version: PublicVersion }
  type PublicFile = Awaited<ReturnType<ProcessingService['getReadableVersionForFile']>>['file'];
  type PublicVersion = Awaited<ReturnType<ProcessingService['getReadableVersionForFile']>>['version'];
  type Authorize = (fileId: string) => Promise<AuthorizedVersion>;
  interface HostParts {
    files: ReturnType<typeof createFileFn>['services']['files'];
    /** The rows as the host itself reads them, without FileFn. */
    stored: Authorize;
  }
  const published = async (files: HostParts['files'], file: PublicFile): Promise<AuthorizedVersion> =>
    ({ file, version: await files.getVersion(file.fileId, file.currentVersionId, alice) });
  /** How a host's wrapper may authorize the process route with getters of its own. */
  const authorizers: Record<string, (parts: HostParts) => Authorize> = {
    'reads the file and version through the file service': ({ files }) => async (fileId) =>
      published(files, await files.getFile(fileId, alice)),
    'reads one version through the file service': ({ files }) => async (fileId) => {
      const file = await files.getFile(fileId, alice, (await files.getFile(fileId, alice)).currentVersionId);
      return { file, version: { fileId, versionId: file.currentVersionId, storageKey: 'src/one.txt', mimeType: file.mimeType, size: file.size } };
    },
    'reads the file and version from lists of the file service': ({ files }) => async (fileId) => {
      const { files: [file] } = await files.listFiles(alice);
      const { versions: [version] } = await files.listVersions(fileId, alice);
      return { file, version: { ...version, fileId } };
    },
    'asks the file service for read access and reads its own records': ({ files, stored }) => async (fileId) => {
      expect(await files.canReadFile(fileId, alice)).toBe(true);
      return stored(fileId);
    },
    'asks the file service for write access and reads its own records': ({ files, stored }) => async (fileId) => {
      expect(await files.canWriteFile(fileId, alice)).toBe(true);
      return stored(fileId);
    },
    'imports the object when asked for it': ({ files }) => async () => files.importObject({
      ...alice, storageKey: 'src/one.txt', fileName: 'source.bin', mimeType: 'text/plain', size: 3,
    }),
  };

  /** Wraps FileFn's own service; `beforeTrigger` runs between the authorization and the trigger it passes on. */
  function wrappedService(wrapper: string, queued: boolean, authorizer?: (parts: HostParts) => Authorize) {
    const overtakenApp = overtaken();
    const { app, scheduled } = overtakenApp;
    // One kind a client may supply too, and one only a processor makes.
    const preview = proposing('preview', () => ['out/a.png', 'out/a.txt'], (index) => ['thumbnail-small', 'ocr-text'][index]);
    const inner = createProcessingService({
      db: app.database, storage: app.storage, events: createEventEmitter(), namespace: NAMESPACE,
      processors: [{
        ...preview,
        process: async (...args) => {
          const result = await preview.process(...args);
          result.artifacts[0].mimeType = 'image/png';
          return result;
        },
      }],
      background: { schedule: (task) => { scheduled.push(task); }, track: () => {} },
      ...(queued ? { flowFn: { getQueue: () => ({ name: 'filefn.processing', add: async (job: unknown) => ({ jobId: `job-${app.jobs.push(job)}` }) }) } } : {}),
    });
    const hooks = { beforeTrigger: async () => {} };
    const passOn = wrappers[wrapper](inner);
    const { files } = createFileFn({ database: app.database, storage: app.storage, namespace: NAMESPACE }).services;
    const stored: Authorize = async (fileId) => {
      const row = <T,>(model: string) => app.database.findOne<T>({
        model, where: [{ field: 'fileId', operator: 'eq', value: fileId }], namespace: NAMESPACE,
      }) as Promise<T>;
      return { file: withoutFileGeneration(await row<PublicFile>('files')), version: withoutFileGeneration(await row<PublicVersion>('fileVersions')) };
    };
    const authorize = authorizer?.({ files, stored });
    const service: ProcessingService = {
      ...inner,
      ...(authorize && { getReadableVersionForFile: authorize, getWritableVersionForFile: authorize }),
      triggerProcessing: async (...args) => {
        await hooks.beforeTrigger();
        return passOn(...args);
      },
    };
    const routes = createProcessingRoutes({ service, auth: { resolveSession: async () => alice } });
    return {
      ...overtakenApp, hooks, service, inner, files, stored,
      process: (fileId: string, force: boolean) => routes.triggerProcessing(new Request('https://files.example.test/process', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force }),
      }), fileId),
      /** Runs what the trigger queued or deferred. */
      async settle() {
        for (const job of app.jobs) await inner.processJob(job, { attempts: 1, finalAttempt: true });
        while (scheduled.length > 0) await scheduled.shift()!();
      },
    };
  }

  /** Has the wrapped service's file replaced between the authorization and the trigger, and returns the new owner's client artifact. */
  function replaceBeforeTrigger({ app, hooks }: ReturnType<typeof wrappedService>, source: { fileId: string; versionId: string }) {
    const replacement: { own?: FileArtifactRecord } = {};
    hooks.beforeTrigger = async () => {
      await app.deleteFile(alice, source);
      expect(await app.source(bob, 'src/one.txt')).toEqual(source);
      replacement.own = await app.processing.attachClientArtifact({ ...source, kind: 'thumbnail-small', mimeType: 'image/png', body: new Uint8Array([7]) }, bob);
    };
    return replacement;
  }

  async function expectOnlyOwnArtifact({ app, rows }: ReturnType<typeof wrappedService>, { own }: { own?: FileArtifactRecord }) {
    expect((await rows('thumbnail-small')).map((row) => row.storageKey)).toEqual([own!.storageKey]);
    expect(await rows('ocr-text')).toEqual([]);
    expect(app.objects.get(own!.storageKey)).toEqual(new Uint8Array([7]));
    expect(app.generated()).toEqual([]);
  }

  const wrapped = Object.keys(wrappers).flatMap((wrapper) => [false, true].map((queued) => [wrapper, queued] as const));
  const forced = wrapped.flatMap((row) => [false, true].map((force) => [...row, force] as const));

  it.each(forced)('the process route through a wrapper that %s leaves a file imported again after the authorization alone (queue: %s, force: %s)', async (wrapper, queued, force) => {
    const host = wrappedService(wrapper, queued);
    const source = await host.app.source(alice, 'src/one.txt');
    const replacement = replaceBeforeTrigger(host, source);
    expect((await host.process(source.fileId, force)).status).toBe(200);
    await host.settle();
    await expectOnlyOwnArtifact(host, replacement);
  });

  const authorized = Object.keys(authorizers).flatMap((authorizer) => wrapped.map((row) => [authorizer, ...row] as const));

  it.each(authorized)('a wrapper that %s and %s leaves a file imported again after the authorization alone (queue: %s)', async (authorizer, wrapper, queued) => {
    const host = wrappedService(wrapper, queued, authorizers[authorizer]);
    const source = await host.app.source(alice, 'src/one.txt');
    const replacement = replaceBeforeTrigger(host, source);
    expect((await host.process(source.fileId, true)).status).toBe(200);
    await host.settle();
    await expectOnlyOwnArtifact(host, replacement);
  });

  it.each(authorized)('a wrapper that %s and %s processes a file that stays (queue: %s)', async (authorizer, wrapper, queued) => {
    const { app, process, settle, rows } = wrappedService(wrapper, queued, authorizers[authorizer]);
    const source = await app.source(alice, 'src/one.txt');
    expect((await process(source.fileId, true)).status).toBe(200);
    await settle();
    expect(await rows('ocr-text')).toEqual([expect.objectContaining(source)]);
  });

  it.each(wrapped)('a wrapper that authorizes without FileFn and %s runs nothing for a stored file (queue: %s)', async (wrapper, queued) => {
    const { app, process, settle } = wrappedService(wrapper, queued, ({ stored }) => stored);
    const source = await app.source(alice, 'src/one.txt');
    const response = await process(source.fileId, true);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' } });
    await settle();
    expect(app.generated()).toEqual([]);
  });

  it('runs a second file that a wrapper triggers only when its getters asked FileFn for that file', async () => {
    const host = wrappedService('passes both arguments on', false);
    const { app, files, inner, service, process, settle, rows } = host;
    const source = await app.source(alice, 'src/one.txt');
    const second = await app.source(alice, 'src/two.txt');
    const passOn = service.triggerProcessing;
    service.triggerProcessing = async (input, ctx) => {
      await inner.triggerProcessing({ ...input, ...second, storageKey: 'src/two.txt' }, ctx);
      return passOn(input, ctx);
    };
    const refused = await process(source.fileId, true);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: { code: 'FILEFN_PROCESSING_NOT_AUTHORIZED', message: expect.stringContaining('canReadFile, canWriteFile or getFile') },
    });
    await settle();
    expect(app.generated()).toEqual([]);

    const authorize = service.getWritableVersionForFile;
    service.getWritableVersionForFile = async (...args) => {
      expect(await files.canWriteFile(second.fileId, alice)).toBe(true);
      return authorize(...args);
    };
    expect((await process(source.fileId, true)).status).toBe(200);
    await settle();
    expect((await rows('ocr-text')).map((row) => row.fileId).sort()).toEqual([source.fileId, second.fileId].sort());
  });

  it('runs a direct call to the public trigger for the file as it is stored at that moment', async () => {
    const { app, inner, settle, rows } = wrappedService('passes both arguments on', false);
    const source = await app.source(alice, 'src/one.txt');
    await app.deleteFile(alice, source);
    expect(await app.source(bob, 'src/one.txt')).toEqual(source);
    await inner.triggerProcessing({ ...source, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'source.bin' }, alice);
    await settle();
    expect(await rows('ocr-text')).toEqual([expect.objectContaining({ ...source, generationId: await markOf(app.database, source.versionId) })]);
  });

  describe('a trigger kept for later with deferProcessing', () => {
    /** A wrapper that keeps the trigger, rebuilt, in a queue of its own and runs it after the request. */
    function keeping(queued: boolean) {
      const host = wrappedService('passes both arguments on', queued);
      const kept: ReturnType<typeof deferProcessing>[] = [];
      host.service.triggerProcessing = async (input, ctx) => {
        kept.push(deferProcessing(host.inner, { ...input }, { ...ctx }));
        return { enqueued: false };
      };
      return { ...host, kept };
    }

    it.each([false, true])('leaves a file imported after the request, and its own preview, alone (queue: %s)', async (queued) => {
      const host = keeping(queued);
      const source = await host.app.source(alice, 'src/one.txt');
      expect((await host.process(source.fileId, true)).status).toBe(200);
      const replacement = replaceBeforeTrigger(host, source);
      await host.hooks.beforeTrigger();
      await expect(host.kept[0]()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED', status: 409 });
      expect(await host.kept[0]()).toEqual({ enqueued: false });
      await host.settle();
      await expectOnlyOwnArtifact(host, replacement);
    });

    it.each([false, true])('starts the run once for a file that stays (queue: %s)', async (queued) => {
      const { app, process, kept, scheduled, settle, rows } = keeping(queued);
      const source = await app.source(alice, 'src/one.txt');
      await process(source.fileId, true);
      expect([...app.jobs, ...scheduled]).toEqual([]);
      expect(await kept[0]()).toMatchObject({ enqueued: queued });
      expect(await kept[0]()).toEqual({ enqueued: false });
      expect([...app.jobs, ...scheduled]).toHaveLength(1);
      await settle();
      expect(await rows('ocr-text')).toEqual([expect.objectContaining(source)]);
    });

    it('keeps the run, the caller and the file it was given, whatever the wrapper changes afterwards', async () => {
      const { app, inner, files } = wrappedService('passes both arguments on', true);
      const [source, other] = [await app.source(alice, 'src/one.txt'), await app.source(alice, 'src/two.txt')];
      const calls: unknown[][] = [];
      const recording = { triggerProcessing: async (...args: Parameters<Trigger>) => { calls.push(args); return inner.triggerProcessing(...args); } };
      const input = { ...source, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'source.bin', force: true };
      const ctx = { ...alice };
      const expected = [{ ...input }, { ...ctx }];
      const start = await withHandoff({ files: new Map() }, async () => {
        await files.getFile(source.fileId, alice);
        return deferProcessing(recording, input, ctx);
      });
      Object.assign(input, other);
      Object.assign(ctx, bob);
      await start();
      expect(calls).toEqual([expected]);
      expect(app.jobs).toEqual([expect.objectContaining(source)]);
    });

    it('is refused outside a request, where a direct call still runs', async () => {
      const { app, inner, settle, rows } = wrappedService('passes both arguments on', false);
      const source = await app.source(alice, 'src/one.txt');
      const input = { ...source, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'source.bin' };
      expect(() => deferProcessing(inner, input, alice)).toThrow(expect.objectContaining({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' }));
      await inner.triggerProcessing(input, alice);
      await settle();
      expect(await rows('ocr-text')).toHaveLength(1);
    });
  });

  describe('a hand-off and what other work does meanwhile', () => {
    const input = (ids: { fileId: string; versionId: string }, storageKey = 'src/one.txt') =>
      ({ ...ids, storageKey, mimeType: 'text/plain', size: 3, fileName: 'source.bin' });

    it('does not take a file another job checks while the trigger is under way', async () => {
      const { app, files, process, hooks, settle } = wrappedService('passes both arguments on', false, ({ stored }) => stored);
      const source = await app.source(alice, 'src/one.txt');
      hooks.beforeTrigger = async () => { await files.canReadFile(source.fileId, alice); };
      expect((await process(source.fileId, true)).status).toBe(409);
      await settle();
      expect(app.generated()).toEqual([]);
    });

    it.each(['stays', 'is replaced', 'is deleted'] as const)('starts nothing for a second file deferred during an upload that FileFn was not asked for (the file %s)', async (change) => {
      const { app, inner, settle } = wrappedService('passes both arguments on', false);
      const [one, two] = [await app.source(alice, 'src/one.txt'), await app.source(alice, 'src/two.txt')];
      const mark = await markOf(app.database, one.versionId);
      let start: ReturnType<typeof deferProcessing> | undefined;
      const wrapper = { triggerProcessing: async (_input: unknown, ctx: Caller) => {
        start = deferProcessing(inner, input(two, 'src/two.txt'), ctx);
        return { enqueued: false };
      } };
      await triggerStoredProcessing(wrapper as unknown as ProcessingService, input(one), alice, { file: mark, version: mark });
      if (change !== 'stays') await app.deleteFile(alice, two);
      if (change === 'is replaced') await app.source(bob, 'src/two.txt');
      await expect(start!()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' });
      await settle();
      expect(app.generated()).toEqual([]);
    });

    it.each(['as it is', 'later with deferProcessing'])('covers only the version of an upload when a wrapper passes the trigger on %s for another version', async (how) => {
      const { app, inner, settle } = wrappedService('passes both arguments on', false);
      const source = await app.source(alice, 'src/one.txt');
      const mark = await markOf(app.database, source.versionId);
      const newer = { fileId: source.fileId, versionId: 'ver_newer' };
      await app.database.create({ model: 'fileVersions', data: {
        ...newer, storageKey: 'src/two.txt', mimeType: 'text/plain', size: 3, generationId: mark,
      }, namespace: NAMESPACE });
      let start: ReturnType<typeof deferProcessing> | undefined;
      const wrapper = { triggerProcessing: async (given: Parameters<Trigger>[0], ctx: Caller) => {
        const changed = { ...given, versionId: newer.versionId };
        if (how === 'as it is') return inner.triggerProcessing(changed, ctx);
        start = deferProcessing(inner, changed, ctx);
        return { enqueued: false };
      } };
      await triggerStoredProcessing(wrapper as unknown as ProcessingService, input(source), alice, { file: mark, version: mark });
      if (start) await expect(start()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' });
      await settle();
      expect(app.generated()).toEqual([]);
    });

    it.each(['triggerProcessing', 'runProcessing'] as const)('runs %s with the input as it was given, whatever the wrapper changes in it afterwards', async (method) => {
      const { app, inner, settle, rows } = wrappedService('passes both arguments on', false);
      const source = await app.source(alice, 'src/one.txt');
      const mark = await markOf(app.database, source.versionId);
      await app.database.create({ model: 'fileVersions', data: {
        fileId: source.fileId, versionId: 'ver_newer', storageKey: 'src/two.txt', mimeType: 'text/plain', size: 3, generationId: mark,
      }, namespace: NAMESPACE });
      const wrapper = { triggerProcessing: async (given: Parameters<Trigger>[0], ctx: Caller) => {
        const run = inner[method](given, ctx);
        if (method === 'triggerProcessing') await run;
        given.versionId = 'ver_newer';
        await run;
        return { enqueued: false };
      } };
      await triggerStoredProcessing(wrapper as unknown as ProcessingService, input(source), alice, { file: mark, version: mark });
      await settle();
      expect((await rows('ocr-text')).map((row) => row.versionId)).toEqual([source.versionId]);
    });

    it.each(['triggerProcessing', 'triggerProcessing with a queue', 'deferProcessing', 'runProcessing'])('takes an input that answers through getters of a class in %s', async (through) => {
      const queued = through === 'triggerProcessing with a queue';
      const { app, inner, settle, rows } = wrappedService('passes both arguments on', queued);
      const source = await app.source(alice, 'src/one.txt');
      const values = input(source);
      class HostInput {
        get fileId() { return values.fileId; }
        get versionId() { return values.versionId; }
        get storageKey() { return values.storageKey; }
        get mimeType() { return values.mimeType; }
        get size() { return values.size; }
        get fileName() { return values.fileName; }
      }
      const given = new HostInput();
      if (through === 'runProcessing') await inner.runProcessing(given, alice);
      else if (through === 'deferProcessing') {
        const mark = await markOf(app.database, source.versionId);
        let start: ReturnType<typeof deferProcessing> | undefined;
        const wrapper = { triggerProcessing: async (_input: unknown, ctx: Caller) => {
          start = deferProcessing(inner, given, ctx);
          return { enqueued: false };
        } };
        await triggerStoredProcessing(wrapper as unknown as ProcessingService, values, alice, { file: mark, version: mark });
        await start!();
      } else await inner.triggerProcessing(given, alice);
      if (queued) expect(app.jobs).toEqual([expect.objectContaining({ ...values, idempotencyKey: expect.stringContaining(source.versionId) })]);
      await settle();
      expect(await rows('ocr-text')).toEqual([expect.objectContaining(source)]);
    });

    it.each(['triggerProcessing', 'runProcessing'] as const)('checks and runs %s for one reading of the input', async (method) => {
      const { app, inner, settle, rows } = wrappedService('passes both arguments on', false);
      const source = await app.source(alice, 'src/one.txt');
      const mark = await markOf(app.database, source.versionId);
      await app.database.create({ model: 'fileVersions', data: {
        fileId: source.fileId, versionId: 'ver_newer', storageKey: 'src/two.txt', mimeType: 'text/plain', size: 3, generationId: mark,
      }, namespace: NAMESPACE });
      const wrapper = { triggerProcessing: async (given: Parameters<Trigger>[0], ctx: Caller) => {
        const answers = ['ver_newer'];
        Object.defineProperty(given, 'versionId', { enumerable: true, get: () => answers.shift() ?? source.versionId });
        await inner[method](given, ctx);
        return { enqueued: false };
      } };
      await triggerStoredProcessing(wrapper as unknown as ProcessingService, input(source), alice, { file: mark, version: mark });
      await settle();
      expect(await rows('ocr-text')).toEqual([]);
    });

    it('runs runProcessing with the options as they were given, whatever the host changes in them afterwards', async () => {
      const { app, inner, rows } = wrappedService('passes both arguments on', false);
      const source = await app.source(alice, 'src/one.txt');
      const own = await app.processing.attachClientArtifact({ ...source, kind: 'thumbnail-small', mimeType: 'image/png', body: new Uint8Array([7]) }, alice);
      const options = { force: false };
      const run = inner.runProcessing(input(source), alice, options);
      options.force = true;
      await run;
      expect((await rows('thumbnail-small')).map((row) => row.storageKey)).toEqual([own.storageKey]);

      // Without stored rows the named owner is part of the generated key.
      const hosted = input({ fileId: 'file_host', versionId: 'ver_host' });
      const generatedBy = async (call: () => Promise<unknown>) => {
        const before = new Set(app.generated());
        await call();
        return app.generated().filter((key) => !before.has(key));
      };
      const owner = { ownerId: 'alice', tenantId: 'tenant-a' };
      expect(await generatedBy(async () => {
        const changed = inner.runProcessing(hosted, alice, { owner });
        owner.ownerId = 'bob';
        await changed;
      })).toHaveLength(2);
      expect(await generatedBy(() => inner.runProcessing(hosted, alice, { owner: { ownerId: 'alice', tenantId: 'tenant-a' } }))).toEqual([]);
    });

    it('covers only the version of a deferred run of a host that stores no rows in FileFn', async () => {
      const { app, inner, settle } = wrappedService('passes both arguments on', false);
      const outer = { triggerProcessing: async (given: Parameters<Trigger>[0], ctx: Caller) => inner.triggerProcessing({ ...given, versionId: 'ver_other' }, ctx) };
      let start: ReturnType<typeof deferProcessing> | undefined;
      const wrapper = { triggerProcessing: async (given: Parameters<Trigger>[0], ctx: Caller) => {
        start = deferProcessing(outer as unknown as ProcessingService, given, ctx);
        return { enqueued: false };
      } };
      await triggerStoredProcessing(wrapper as unknown as ProcessingService, input({ fileId: 'file_host', versionId: 'ver_host' }), alice, 'unstored');
      await expect(start!()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' });
      await settle();
      expect(app.generated()).toEqual([]);
    });

    it.each(['stays', 'is deleted'] as const)('starts nothing for a file deferred during the process route that FileFn was not asked for (the file %s)', async (change) => {
      const { app, inner, service, process, settle, rows } = wrappedService('passes both arguments on', false, ({ stored }) => stored);
      const source = await app.source(alice, 'src/one.txt');
      let start: ReturnType<typeof deferProcessing> | undefined;
      service.triggerProcessing = async (...args) => {
        start = deferProcessing(inner, ...args);
        return { enqueued: false };
      };
      expect((await process(source.fileId, true)).status).toBe(200);
      if (change === 'is deleted') await app.deleteFile(alice, source);
      await expect(start!()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' });
      await settle();
      expect(await rows('ocr-text')).toEqual([]);
      expect(app.generated()).toEqual([]);
    });

    it('starts a deferred run of a host that stores no rows in FileFn', async () => {
      const { app, inner, service, process, settle } = wrappedService('passes both arguments on', false, () => async () => ({
        file: { fileId: 'file_host', ownerId: 'alice', tenantId: 'tenant-a', name: 'one.txt' } as PublicFile,
        version: { versionId: 'ver_host', fileId: 'file_host', storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3 } as PublicVersion,
      }));
      let start: ReturnType<typeof deferProcessing> | undefined;
      service.triggerProcessing = async (...args) => {
        start = deferProcessing(inner, ...args);
        return { enqueued: false };
      };
      expect((await process('file_host', false)).status).toBe(200);
      await start!();
      await settle();
      expect(app.generated()).toHaveLength(2);
    });

    it.each([false, true])('keeps a deferred trigger bound when the service hands it to a worker of its own (queue: %s)', async (queued) => {
      const host = wrappedService('passes both arguments on', queued);
      const { app, inner, service, process, settle } = host;
      const source = await app.source(alice, 'src/one.txt');
      let wake: (call: () => Promise<unknown>) => void = () => {};
      const worker = new Promise<() => Promise<unknown>>((resolve) => { wake = resolve; }).then((call) => call());
      const outer: Pick<ProcessingService, 'triggerProcessing'> = { triggerProcessing: async (...args) => {
        wake(() => inner.triggerProcessing(...args));
        return await worker as Awaited<ReturnType<Trigger>>;
      } };
      let start: ReturnType<typeof deferProcessing> | undefined;
      service.triggerProcessing = async (...args) => {
        start = deferProcessing(outer, ...args);
        return { enqueued: false };
      };
      await process(source.fileId, true);
      const replacement = replaceBeforeTrigger(host, source);
      await host.hooks.beforeTrigger();
      await expect(start!()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' });
      await settle();
      await expectOnlyOwnArtifact(host, replacement);
    });

    it.each([true, false])('binds a queued backfill whose replaced trigger goes through triggerProcessingForFile (replaced: %s)', async (replaced) => {
      const host = wrappedService('passes both arguments on', true);
      const { app, inner, hooks, settle } = host;
      const source = await app.source(alice, 'src/one.txt');
      const replacement = replaced ? replaceBeforeTrigger(host, source) : undefined;
      const jobs = app.jobs.length;
      inner.triggerProcessing = async ({ fileId, versionId }, ctx) => {
        await hooks.beforeTrigger();
        return app.processing.triggerProcessingForFile(fileId, ctx, versionId);
      };
      expect(await inner.backfillMissingRenders({ mimeTypes: ['text/plain'] }, replaced ? bob : alice)).toMatchObject({ failed: 0 });
      expect(app.jobs).toHaveLength(jobs + (replaced ? 0 : 1));
      await settle();
      if (replacement) await expectOnlyOwnArtifact(host, replacement);
      else expect(app.generated()).toHaveLength(2);
    });

    it.each(['as it is', 'later with deferProcessing'])('refuses a trigger a wrapper passes on %s under its own alias of a stored file', async (how) => {
      const { app, inner, service, process, settle } = wrappedService('passes both arguments on', false, ({ files }) => async (_id, ctx) => {
        const { files: [file] } = await files.listFiles(ctx);
        return { file: file as PublicFile, version: { ...source, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3 } as PublicVersion };
      });
      const source = await app.source(alice, 'src/one.txt');
      let start: ReturnType<typeof deferProcessing> | undefined;
      if (how !== 'as it is') {
        service.triggerProcessing = async (...args) => {
          start = deferProcessing(inner, ...args);
          return { enqueued: false };
        };
      }
      expect((await process('latest-report', false)).status).toBe(start ? 200 : 409);
      if (start) await expect(start()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' });
      await settle();
      expect(app.generated()).toEqual([]);
    });

    it('gives a host-written service the ID of the request, also when its getter resolves an alias', async () => {
      const { app, stored } = wrappedService('passes both arguments on', false);
      const source = await app.source(alice, 'src/one.txt');
      const resolve = async () => stored(source.fileId, alice);
      const triggerProcessing = vi.fn(async (..._args: Parameters<Trigger>) => ({ enqueued: false }));
      const routes = createProcessingRoutes({
        service: { getReadableVersionForFile: resolve, getWritableVersionForFile: resolve, triggerProcessing } as unknown as ProcessingService,
        auth: { resolveSession: async () => alice },
      });
      await routes.triggerProcessing(new Request('https://files.example.test/process', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      }), 'latest-report');
      expect(triggerProcessing.mock.calls.map(([input]) => [input.fileId, input.versionId])).toEqual([['latest-report', source.versionId]]);
    });

    it.each([false, true])('binds the input it gives a replaced method that passes it to a worker (queue: %s)', async (queued) => {
      const { app, inner, scheduled, settle } = wrappedService('passes both arguments on', queued);
      const source = await app.source(alice, 'src/one.txt');
      let wake: (call: () => Promise<unknown>) => void = () => {};
      const worker = new Promise<() => Promise<unknown>>((resolve) => { wake = resolve; }).then((call) => call());
      const replace = async () => {
        await app.deleteFile(alice, source);
        await app.source(bob, 'src/one.txt');
      };
      if (queued) {
        const trigger = inner.triggerProcessing;
        inner.triggerProcessing = async (...args) => {
          await replace();
          wake(() => trigger.apply(inner, args));
          return await worker as Awaited<ReturnType<Trigger>>;
        };
        await inner.backfillMissingRenders({ mimeTypes: ['text/plain'] }, alice);
      } else {
        const run = inner.runProcessing;
        inner.runProcessing = async (...args) => {
          await replace();
          wake(() => run.apply(inner, args));
          return await worker as Awaited<ReturnType<ProcessingService['runProcessing']>>;
        };
        await inner.triggerProcessing(input(source), alice);
        for (const task of scheduled.splice(0)) await task();
      }
      await settle();
      expect(app.generated()).toEqual([]);
    });

    it('counts a dropped run as skipped in a backfill whose replaced runProcessing passes on to the original', async () => {
      const { app, inner } = wrappedService('passes both arguments on', false);
      const source = await app.source(alice, 'src/one.txt');
      const run = inner.runProcessing;
      inner.runProcessing = async (...args) => {
        await app.deleteFile(alice, source);
        return run.apply(inner, args);
      };
      expect(await inner.backfillMissingRenders({ mimeTypes: ['text/plain'] }, alice)).toMatchObject({ triggered: 0, skipped: 1, failed: 0 });
    });

    it.each(['the process route', 'deferProcessing'])('runs nothing through %s for an unmarked file deleted after the authorization', async (through) => {
      const host = wrappedService('passes both arguments on', false);
      const { app, inner, service, hooks, process, settle, rows } = host;
      const source = await app.source(alice, 'src/one.txt');
      await legacySource(app.database, source.fileId);
      const remove = async () => { await app.deleteFile(alice, source); };
      hooks.beforeTrigger = remove;
      let start: ReturnType<typeof deferProcessing> | undefined;
      if (through === 'deferProcessing') {
        service.triggerProcessing = async (...args) => {
          start = deferProcessing(inner, ...args);
          return { enqueued: false };
        };
      }
      await process(source.fileId, true);
      if (start) {
        await remove();
        await expect(start()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' });
      }
      await settle();
      expect(await rows('ocr-text')).toEqual([]);
      expect(app.generated()).toEqual([]);
    });

    it('runs for an unmarked file of a host that stores no version rows', async () => {
      const { app, files, inner, settle } = wrappedService('passes both arguments on', false);
      const ids = { fileId: 'file_host', versionId: 'ver_host' };
      await app.database.create({ model: 'files', data: {
        fileId: ids.fileId, currentVersionId: ids.versionId, ownerId: 'alice', tenantId: 'tenant-a', visibility: 'private', policy: '', name: 'one.txt', mimeType: 'text/plain', size: 3,
      }, namespace: NAMESPACE });
      const { storageKey, ...rest } = input(ids);
      const start = await withHandoff({ files: new Map() }, async () => {
        const file = await files.getFile(ids.fileId, alice);
        expect(file.fileId).toBe(ids.fileId);
        return deferProcessing(inner, { ...rest, storageKey }, alice);
      });
      await start();
      await settle();
      expect(app.generated()).toHaveLength(2);
    });

    it('reports nothing for a run without a queue whose first read of the version fails', async () => {
      const { app, seen, scheduled, trigger } = overtaken();
      const source = await app.source(alice, 'src/one.txt');
      await trigger(source);
      const findOne = app.database.findOne.bind(app.database);
      app.database.findOne = (async (params: Parameters<typeof findOne>[0]) => {
        if (params.model === 'fileVersions') throw new Error('database unavailable');
        return findOne(params);
      }) as typeof app.database.findOne;
      await scheduled[0]();
      expect(seen).toEqual([]);
    });
  });

  describe('a worker a wrapper starts during its first request', () => {
    /** Runs every trigger in one loop, which keeps the first request as its context. */
    function lazyWorker(rebuild = false) {
      const host = wrappedService('passes both arguments on', false);
      const waiting: (() => Promise<void>)[] = [];
      const wakeUp: (() => void)[] = [];
      let loop: Promise<void> | undefined;
      const work = async () => {
        for (;;) {
          const next = waiting.shift();
          if (next) await next();
          else await new Promise<void>((resolve) => { wakeUp.push(resolve); });
        }
      };
      const passOn = host.service.triggerProcessing;
      const post = <T,>(call: () => Promise<T>) => {
        const result = new Promise<T>((resolve, reject) => { waiting.push(() => call().then(resolve, reject)); });
        loop ??= work();
        wakeUp.splice(0).forEach((wake) => wake());
        return result;
      };
      host.service.triggerProcessing = (input, ctx) => post(() => passOn(rebuild ? { ...input } : input, ctx));
      return { ...host, post };
    }

    it.each([false, true])('runs the triggers of later requests, also for the same file imported again (at the same time: %s)', async (together) => {
      const { app, process, settle, rows } = lazyWorker();
      const [one, two] = [await app.source(alice, 'src/one.txt'), await app.source(alice, 'src/two.txt')];
      const responses = together
        ? await Promise.all([process(one.fileId, true), process(two.fileId, true)])
        : [await process(one.fileId, true), await process(two.fileId, true)];
      expect(responses.map(({ status }) => status)).toEqual([200, 200]);
      await settle();
      expect((await rows('ocr-text')).map((row) => row.fileId).sort()).toEqual([one.fileId, two.fileId].sort());

      await app.deleteFile(alice, one);
      expect(await app.source(alice, 'src/one.txt')).toEqual(one);
      expect((await process(one.fileId, true)).status).toBe(200);
      await settle();
      const mark = await markOf(app.database, one.versionId);
      expect(await rows('ocr-text')).toContainEqual(expect.objectContaining({ ...one, generationId: mark }));
    });

    it('runs its own later triggers for other files, and never for the first file once it was imported again', async () => {
      const { app, files, inner, post, process, settle } = lazyWorker(true);
      const [one, two] = [await app.source(alice, 'src/one.txt'), await app.source(alice, 'src/two.txt')];
      await process(one.fileId, true);
      await settle();
      const before = app.generated().length;
      const input = (ids: typeof one, storageKey: string) => ({ ...ids, storageKey, mimeType: 'text/plain', size: 3, fileName: 'source.bin' });
      await post(() => inner.triggerProcessing(input(two, 'src/two.txt'), alice));
      await settle();
      expect(app.generated()).toHaveLength(before + 2);

      await app.deleteFile(alice, one);
      await app.source(alice, 'src/one.txt');
      const again = () => post(() => inner.triggerProcessing(input(one, 'src/one.txt'), alice));
      await expect(again()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' });
      expect(await post(() => files.canReadFile(one.fileId, alice))).toBe(true);
      await expect(again()).rejects.toMatchObject({ code: 'FILEFN_PROCESSING_NOT_AUTHORIZED' });
    });

    it.each(['triggerProcessingForFile', 'the process route'])('runs for the file imported again when FileFn authorizes the caller again through %s', async (through) => {
      const { app, inner, post, process, settle, rows } = lazyWorker(true);
      const source = await app.source(alice, 'src/one.txt');
      await process(source.fileId, true);
      await settle();
      await app.deleteFile(alice, source);
      await app.source(alice, 'src/one.txt');
      const mark = await markOf(app.database, source.versionId);

      const wrapper = { ...inner, triggerProcessing: async (...args: Parameters<Trigger>) => inner.triggerProcessing(...args) };
      const routes = createProcessingRoutes({ service: wrapper, auth: { resolveSession: async () => alice } });
      await post(async () => {
        if (through === 'triggerProcessingForFile') await app.processing.triggerProcessingForFile(source.fileId, alice);
        else await routes.triggerProcessing(new Request('https://files.example.test/process', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }), source.fileId);
      });
      await settle();
      expect(await rows('ocr-text')).toEqual([expect.objectContaining({ ...source, generationId: mark })]);
    });
  });

  describe('methods a host replaces on the service itself', () => {
    const input = (ids: { fileId: string; versionId: string }) => ({ ...ids, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'source.bin' });

    it.each([false, true])('calls a replaced getter and trigger on the process route, also after a first request (force: %s)', async (force) => {
      const { app, inner } = wrappedService('passes both arguments on', true);
      const source = await app.source(alice, 'src/one.txt');
      const process = () => createProcessingRoutes({ service: inner, auth: { resolveSession: async () => alice } })
        .triggerProcessing(new Request('https://files.example.test/process', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force }),
        }), source.fileId);
      expect((await process()).status).toBe(200);
      expect(app.jobs).toHaveLength(1);

      const trigger = vi.spyOn(inner, 'triggerProcessing');
      expect((await process()).status).toBe(200);
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(app.jobs).toHaveLength(2);

      const getter = vi.spyOn(inner, force ? 'getWritableVersionForFile' : 'getReadableVersionForFile');
      trigger.mockRestore();
      getter.mockRejectedValue(forbidden());
      expect((await process()).status).toBe(403);
      expect(getter).toHaveBeenCalledTimes(1);
      expect(app.jobs).toHaveLength(2);
    });

    it('calls a replaced trigger for an upload', async () => {
      const { app, inner } = wrappedService('passes both arguments on', true);
      const source = await app.source(alice, 'src/one.txt');
      const mark = await markOf(app.database, source.versionId);
      const trigger = vi.spyOn(inner, 'triggerProcessing');
      await triggerStoredProcessing(inner, input(source), alice, { file: mark, version: mark });
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(app.jobs).toHaveLength(1);
    });

    it('calls a replaced runProcessing for a trigger, an upload and a backfill without a queue, bound to the file', async () => {
      const { app, inner, scheduled } = wrappedService('passes both arguments on', false);
      const source = await app.source(alice, 'src/one.txt');
      const mark = await markOf(app.database, source.versionId);
      const run = vi.spyOn(inner, 'runProcessing');
      await inner.triggerProcessing(input(source), alice);
      await triggerStoredProcessing(inner, input(source), alice, { file: mark, version: mark });
      for (const task of scheduled.splice(0)) await task();
      expect(run).toHaveBeenCalledTimes(2);
      expect(await inner.backfillMissingRenders({ mimeTypes: ['text/plain'] }, alice)).toMatchObject({ triggered: 1 });
      expect(run).toHaveBeenCalledTimes(3);

      await inner.triggerProcessing(input(source), alice);
      await app.deleteFile(alice, source);
      await app.source(bob, 'src/one.txt');
      for (const task of scheduled.splice(0)) await task();
      expect(run).toHaveBeenCalledTimes(4);
      expect(app.generated()).toEqual([]);
      expect(await app.processing.listArtifactsForFile(source.fileId, bob)).toEqual([]);
    });

    it('calls a replaced trigger for a backfill with a queue', async () => {
      const { app, inner } = wrappedService('passes both arguments on', true);
      await app.source(alice, 'src/one.txt');
      const trigger = vi.spyOn(inner, 'triggerProcessing');
      expect(await inner.backfillMissingRenders({ mimeTypes: ['text/plain'] }, alice)).toMatchObject({ triggered: 1 });
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(app.jobs).toHaveLength(1);
    });
  });

  it.each(['without a queue', 'from a queue'] as const)('reports nothing for a run %s when the read after its processor fails', async (mode) => {
    let failing = false;
    const { app, host, seen, scheduled, trigger } = overtaken(proposing('broken', () => { failing = true; return ['out/b.txt']; }));
    const source = await app.source(alice, 'src/one.txt');
    const job = mode === 'from a queue' ? await app.enqueue(alice, source) : undefined;
    failing = false;
    if (!job) await trigger(source);
    const findOne = app.database.findOne.bind(app.database);
    app.database.findOne = (async (params: Parameters<typeof findOne>[0]) => {
      if (failing && params.model === 'fileVersions') throw new Error('database unavailable');
      return findOne(params);
    }) as typeof app.database.findOne;
    if (job) expect(await host.processJob(job, { attempts: 1, finalAttempt: true })).toEqual({ status: 'failed', errors: ['database unavailable'] });
    else await scheduled[0]();
    expect(failing).toBe(true);
    expect(seen).toEqual([]);
  });

  it('serves the artifacts of an unmarked file without version rows when a read check is configured', async () => {
    const { app } = overtaken();
    const file = { fileId: 'file_host', currentVersionId: 'ver_host', ownerId: 'alice', tenantId: 'tenant-a', visibility: 'private', policy: '', name: 'one.txt', mimeType: 'text/plain', size: 3 };
    await app.database.create({ model: 'files', data: file, namespace: NAMESPACE });
    const service = createProcessingService({
      db: app.database, storage: app.storage, events: createEventEmitter(), namespace: NAMESPACE,
      processors: [proposing('stamp', () => ['out/a.txt'])], readChecker: { canReadFile: async () => true },
    });
    const ids = { fileId: 'file_host', versionId: 'ver_host' };
    expect(await service.runProcessing({ ...ids, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'one.txt' }, alice))
      .toEqual({ artifactsCreated: 1, errors: [] });
    const [artifact] = await service.listArtifactsForFile('file_host', alice);
    expect(artifact).toMatchObject(ids);
    await expect(service.getArtifactDownloadUrlForFile('file_host', artifact.artifactId, alice)).resolves.toBeDefined();
    await expect(service.getArtifactDownloadUrl(artifact.artifactId, alice)).resolves.toBeDefined();

    await app.database.updateMany({ model: 'files', where: [{ field: 'fileId', operator: 'eq', value: 'file_host' }], data: { generationId: 'gen_example' }, namespace: NAMESPACE });
    expect(await service.listArtifactsForFile('file_host', alice)).toEqual([]);
  });

  it('runs for a version FileFn stores no rows for when the wrapper authorizes it', async () => {
    const { app, process, settle } = wrappedService('passes both arguments on', false, () => async (fileId) => ({
      file: { fileId, currentVersionId: 'ver_host', ownerId: 'alice', tenantId: 'tenant-a', visibility: 'private', policy: '', name: 'one.txt', mimeType: 'text/plain', size: 3 },
      version: { versionId: 'ver_host', fileId, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3 },
    }));
    expect((await process('file_host', false)).status).toBe(200);
    await settle();
    expect(app.generated()).toHaveLength(2);
  });

  it.each([true, false])('a wrapper that triggers from its own worker runs only for the authorized file (replaced: %s)', async (replaced) => {
    // Started before the request, so the worker is no part of it.
    let wake: (call: () => Promise<unknown>) => void = () => {};
    const worker = new Promise<() => Promise<unknown>>((resolve) => { wake = resolve; }).then((call) => call());
    const host = wrappedService('passes both arguments on', false);
    const source = await host.app.source(alice, 'src/one.txt');
    const { triggerProcessing } = host.service;
    host.service.triggerProcessing = async (...args) => {
      wake(() => triggerProcessing(...args));
      await worker;
      return { enqueued: false };
    };
    const replacement = replaced ? replaceBeforeTrigger(host, source) : undefined;
    expect((await host.process(source.fileId, true)).status).toBe(200);
    await host.settle();
    if (replacement) await expectOnlyOwnArtifact(host, replacement);
    else expect(host.app.generated()).toHaveLength(2);
  });

  it.each([true, false])('a wrapper that passes on through triggerProcessingForFile runs only for the authorized file (replaced: %s)', async (replaced) => {
    const host = wrappedService('passes both arguments on', false);
    const { app, inner, service, hooks } = host;
    const source = await app.source(alice, 'src/one.txt');
    const jobs = app.jobs.length;
    service.triggerProcessing = async ({ fileId, versionId }) => {
      await hooks.beforeTrigger();
      return app.processing.triggerProcessingForFile(fileId, replaced ? bob : alice, versionId);
    };
    const replacement = replaced ? replaceBeforeTrigger(host, source) : undefined;
    expect((await host.process(source.fileId, true)).status).toBe(200);
    expect(app.jobs).toHaveLength(jobs + (replaced ? 0 : 1));
    for (const job of app.jobs) await inner.processJob(job, { attempts: 1, finalAttempt: true });
    if (replacement) await expectOnlyOwnArtifact(host, replacement);
  });

  it.each(forced)('the process route through a wrapper that %s processes a file that stays (queue: %s, force: %s)', async (wrapper, queued, force) => {
    const { app, process, settle, rows } = wrappedService(wrapper, queued);
    const source = await app.source(alice, 'src/one.txt');
    expect((await process(source.fileId, force)).status).toBe(200);
    await settle();

    expect(await rows('ocr-text')).toEqual([expect.objectContaining(source)]);
    expect(app.generated()).toHaveLength(2);
  });

  it('keeps the first authorization when a wrapper asks for the version again after the file was replaced', async () => {
    const { app, hooks, service, process, settle } = wrappedService('passes both arguments on', false);
    const source = await app.source(alice, 'src/one.txt');
    hooks.beforeTrigger = async () => {
      await app.deleteFile(alice, source);
      await app.source(bob, 'src/one.txt');
      await service.getReadableVersionForFile(source.fileId, bob);
    };
    await process(source.fileId, true);
    await settle();
    expect(app.generated()).toEqual([]);
  });

  it.each(wrapped)('an upload whose wrapped service %s runs only for the stored version it published (queue: %s)', async (wrapper, queued) => {
    const { app, service, settle } = wrappedService(wrapper, queued);
    const source = await app.source(alice, 'src/one.txt');
    const mark = await markOf(app.database, source.versionId);
    const input = { ...source, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'source.bin' };

    await triggerStoredProcessing(service, input, alice, { file: 'gen_earlier', version: 'gen_earlier' });
    await triggerStoredProcessing(service, input, alice, null);
    await settle();
    expect(app.generated()).toEqual([]);

    await triggerStoredProcessing(service, input, alice, { file: mark, version: mark });
    await settle();
    expect(app.generated()).toHaveLength(2);
  });

  it('binds only the handed-off trigger, not one a processor or listener makes from its run', async () => {
    const { app, service, scheduled } = wrappedService('passes both arguments on', false);
    const source = await app.source(alice, 'src/one.txt');
    const input = { ...source, storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'source.bin' };
    const later: Promise<unknown>[] = [];
    const events = createEventEmitter();
    events.on('processing.started', () => {
      if (later.length === 0) later.push(service.triggerProcessing(input, alice));
    });
    const outer = createProcessingService({
      db: app.database, storage: app.storage, events, namespace: NAMESPACE, processors: [proposing('stamp', () => ['out/a.txt'])],
      background: { schedule: () => {}, track: () => {} },
    });
    await triggerStoredProcessing({ ...outer }, input, alice, { file: 'gen_earlier', version: 'gen_earlier' });
    await Promise.all(later);
    for (const run of scheduled) await run();
    expect(app.generated()).toHaveLength(2);
  });

  it('processes the current version when the version ID is empty', async () => {
    const { app } = overtaken();
    const source = await app.source(alice, 'src/one.txt');
    await app.processing.triggerProcessingForFile(source.fileId, alice, '');
    expect(app.jobs).toEqual([expect.objectContaining(source)]);
  });
});

describe('standalone processing without file rows', () => {
  const input: ProcessorInput = {
    fileId: 'file_1', versionId: 'ver_1', storageKey: 'src/one.txt', mimeType: 'text/plain', size: 3, fileName: 'one.txt',
  };
  const ownedBy = (ownerId: string, tenantId: string | null = 'tenant-a'): { owner: ArtifactOwner } => ({ owner: { ownerId, tenantId } });

  /** A host with its own database on `shared` storage. */
  function hostOn({ storage }: ReturnType<typeof createInspectableMemoryStorage>) {
    return createProcessingService({
      db: memoryAdapter(), storage, events: createEventEmitter(), namespace: NAMESPACE, processors: [proposing('stamp', () => ['out/a.txt'])],
    });
  }

  type Run = Parameters<ReturnType<typeof hostOn>['runProcessing']>;
  const worker = { principalId: 'worker' };

  it.each<[string, Run, Run]>([
    ['named owners', [input, worker, ownedBy('alice')], [input, worker, ownedBy('bob')]],
    ['tenants of one named owner', [input, worker, ownedBy('alice')], [input, worker, ownedBy('alice', 'tenant-b')]],
    ['callers', [input, alice], [input, { ...alice, principalId: 'bob' }]],
    ['tenants of one caller', [input, alice], [input, { ...alice, tenantId: 'tenant-b' }]],
    ['input tenants matching the caller', [{ ...input, tenantId: 'tenant-a' }, alice], [{ ...input, tenantId: 'tenant-b' }, { ...alice, tenantId: 'tenant-b' }]],
    ['a named owner in another tenant than the input', [{ ...input, tenantId: 'tenant-b' }, bob, ownedBy('alice')], [{ ...input, tenantId: 'tenant-b' }, bob]],
  ])('keeps the same file and version IDs of two hosts apart: %s', async (_case, first, second) => {
    const shared = createInspectableMemoryStorage();
    const hosts = [hostOn(shared), hostOn(shared)];
    const stored = () => shared.objects.keys().filter(isGeneratedArtifactKey).sort();

    expect(await hosts[0].runProcessing(...first)).toEqual({ artifactsCreated: 1, errors: [] });
    expect(await hosts[1].runProcessing(...second)).toEqual({ artifactsCreated: 1, errors: [] });
    const keys = stored();
    expect(keys).toHaveLength(2);

    await hosts[0].runProcessing(...first);
    expect(stored()).toEqual(keys);
  });

  const noOwner = 'no owner is known for this file version';
  const otherTenant = 'the input names a tenant that is not the caller\'s; name the owner to store for another tenant';

  it.each<[string, Run, string]>([
    ['no caller', [input, {}], noOwner],
    ['an anonymous caller', [input, { principalId: 'anonymous', tenantId: 'tenant-a' }], noOwner],
    ['an empty owner', [input, alice, ownedBy('')], noOwner],
    ['an input tenant other than the caller\'s', [{ ...input, tenantId: 'tenant-b' }, alice], otherTenant],
    ['an input tenant and a caller without one', [{ ...input, tenantId: 'tenant-b' }, worker], otherTenant],
  ])('refuses to store an artifact before any write with %s', async (_case, run, reason) => {
    const shared = createInspectableMemoryStorage();
    const host = hostOn(shared);

    expect(await host.runProcessing(...run)).toEqual({
      artifactsCreated: 0, errors: [`stamp: artifacts not stored: ${reason}`],
    });
    expect(shared.objects.keys()).toEqual([]);
    expect(await host.listArtifacts(input.fileId, {})).toEqual([]);
  });

  it('binds keys to the owner named before the run, whatever a processor changes', async () => {
    const shared = createInspectableMemoryStorage();
    const { owner } = ownedBy('alice');
    const host = createProcessingService({
      db: memoryAdapter(), storage: shared.storage, events: createEventEmitter(), namespace: NAMESPACE,
      processors: [proposing('stamp', () => {
        Object.assign(owner, { ownerId: 'bob', tenantId: 'tenant-b' });
        return ['out/a.txt'];
      })],
    });
    await host.runProcessing(input, worker, { owner });

    expect(shared.objects.keys()).toEqual([versionBoundArtifactKey(scope, 'text-0', 'out/a.txt')]);
  });

  it('passes the named owner on from a trigger without a queue, but not to the processor', async () => {
    const seen: ProcessorInput[] = [];
    const shared = createInspectableMemoryStorage();
    const scheduled: (() => Promise<unknown>)[] = [];
    const host = createProcessingService({
      db: memoryAdapter(), storage: shared.storage, events: createEventEmitter(), namespace: NAMESPACE,
      processors: [proposing('stamp', (given) => {
        seen.push(given);
        return ['out/a.txt'];
      })],
      background: { schedule: (task) => { scheduled.push(task); }, track: () => {} },
    });
    await host.triggerProcessing({ ...input, ...ownedBy('alice') }, worker);
    await scheduled[0]();

    expect(seen).toEqual([input]);
    expect(shared.objects.keys()).toEqual([versionBoundArtifactKey(scope, 'text-0', 'out/a.txt')]);
  });

  it('uses the owner on the file row over the one a host names', async () => {
    const shared = createInspectableMemoryStorage();
    const db = memoryAdapter();
    await db.create({ model: 'files', data: { fileId: input.fileId, ownerId: 'alice', tenantId: 'tenant-a', policy: '' }, namespace: NAMESPACE });
    const host = createProcessingService({
      db, storage: shared.storage, events: createEventEmitter(), namespace: NAMESPACE, processors: [proposing('stamp', () => ['out/a.txt'])],
    });
    await host.runProcessing(input, worker, ownedBy('bob'));

    expect(shared.objects.keys()).toEqual([versionBoundArtifactKey(scope, 'text-0', 'out/a.txt')]);
  });
});
