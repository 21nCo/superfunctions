import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { describe, expect, it } from 'vitest';
import {
  isGeneratedArtifactKey,
  refusedProcessorKeyReason,
  versionBoundArtifactKey,
  type ArtifactKeyScope,
} from '../src/processing/artifact-keys.js';
import {
  createEventEmitter,
  createFileFn,
  createProcessingJobHandler,
  createProcessingService,
  type ArtifactOwner,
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
    objects,
    jobs,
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
    const stored = versionBoundArtifactKey(scope, 'text', 'dir.v1/custom name.txt');
    expect(stored).toBe('filefn/generated-artifacts/art_v2rpgs58yw1d05x2p7y1kzgxxpg33cw9ph-text.txt');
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
