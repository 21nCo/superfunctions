import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import type { Adapter } from '@superfunctions/db';
import type { StorageAdapter } from '@superfunctions/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nextProcessingSettled } from '../../tests/helpers/processing-settled.js';
import {
  PROCESSING_RUN_KIND,
  createFileFn,
  type FileArtifactRecord,
  type FlowFnProvider,
  type ProcessingJob,
  type Processor,
  type ProcessorInput,
} from '../index.js';

const BASE = 'http://localhost';
const NAMESPACE = 'svg_render_test';
const OWNER = { principalId: 'owner', tenantId: 't1' };
// Not a real image: the fake processor never reads it, and the browser never sees it.
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="1" height="1"/></svg>';
const RASTER_KINDS = ['thumbnail-small', 'thumbnail-medium', 'thumbnail-large', 'render-full'];

/** The memory adapter with the `fileArtifacts.artifactId` unique constraint a SQL schema enforces. */
function withUniqueArtifactIds(database: Adapter): Adapter {
  const claimed = new Set<string>();
  return new Proxy(database, {
    get(target, property, receiver) {
      if (property !== 'create') return Reflect.get(target, property, receiver);
      return async (params: Parameters<Adapter['create']>[0]) => {
        const artifactId = (params.data as { artifactId?: string }).artifactId;
        if (params.model === 'fileArtifacts' && artifactId) {
          if (claimed.has(artifactId)) throw new Error(`duplicate key value violates unique constraint (artifactId=${artifactId})`);
          claimed.add(artifactId);
        }
        return target.create(params);
      };
    },
  });
}

/** A fake SVG rasterizer that emits the four FILE-116 PNG kinds and records each version it processes. */
function fakeSvgProcessor(seen: ProcessorInput[] = []): Processor {
  return {
    name: 'fake-svg',
    supportedMimeTypes: ['image/svg+xml'],
    artifactKinds: RASTER_KINDS,
    async process(input) {
      seen.push(input);
      return {
        success: true,
        artifacts: RASTER_KINDS.map((kind) => ({
          kind,
          data: PNG_BYTES,
          mimeType: 'image/png',
          storageKey: `${input.storageKey}-${kind}.png`,
        })),
      };
    },
  };
}

describe('SVG render descriptors and backfill (FILE-117)', () => {
  let rootDir: string;
  let database: Adapter;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'filefn-svg-render-'));
    database = withUniqueArtifactIds(memoryAdapter());
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  function makeFileFn(options: {
    processing?: boolean;
    processors?: Processor[];
    storage?: StorageAdapter;
    flowFn?: FlowFnProvider;
  } = {}) {
    return createFileFn({
      database,
      storage: options.storage ?? createLocalStorageAdapter({ rootDir }),
      namespace: NAMESPACE,
      policies: [
        { name: 'svg', contentTypes: ['image/svg+xml'], visibility: 'private' },
        { name: 'public-svg', contentTypes: ['image/svg+xml'], visibility: 'public' },
        { name: 'images', contentTypes: ['image/png'], visibility: 'private' },
      ],
      auth: {
        resolveSession: async (request) => {
          const user = request.headers.get('x-test-user');
          return user ? { principalId: user, tenantId: 't1' } : null;
        },
      },
      processing: {
        enabled: options.processing ?? true,
        processors: options.processors ?? [fakeSvgProcessor()],
        ...(options.flowFn ? { flowFn: options.flowFn } : {}),
      },
    });
  }
  type App = ReturnType<typeof makeFileFn>;

  /** Uploads one file through the proxy; with processing on, waits for its upload-triggered run. */
  async function upload(app: App, options: { policy?: string; fileName?: string; mimeType?: string; text?: string; settle?: boolean } = {}) {
    const body = Buffer.from(options.text ?? SVG_TEXT);
    const session = await app.createUploadSession({
      policy: options.policy ?? 'svg',
      fileName: options.fileName ?? 'logo.svg',
      size: body.length,
      mimeType: options.mimeType ?? 'image/svg+xml',
    }, OWNER);
    const part = await app.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body, body.length, OWNER);
    await app.completeUploadPart({ uploadSessionId: session.uploadSessionId, partNumber: 1, etag: part.etag, size: part.size }, OWNER);
    const settled = options.settle ? nextProcessingSettled(app.events) : undefined;
    const file = await app.completeUploadSession({ uploadSessionId: session.uploadSessionId }, OWNER);
    await settled;
    return { ...file, body };
  }

  function request(app: App, path: string, user?: string) {
    const headers: Record<string, string> = {};
    if (user) headers['x-test-user'] = user;
    return app.router.handle(new Request(`${BASE}${path}`, { method: 'GET', headers }));
  }

  async function descriptors(app: App, fileId: string, ctx: { principalId?: string; tenantId?: string } = OWNER) {
    const intents = ['thumbnail', 'preview', 'full', 'download'] as const;
    const entries = await Promise.all(intents.map(async (intent) =>
      [intent, await app.services.files.getRenderDescriptor(fileId, { intent }, ctx)] as const));
    return Object.fromEntries(entries) as Record<(typeof intents)[number], Awaited<ReturnType<App['services']['files']['getRenderDescriptor']>>>;
  }

  async function artifactRows(fileId: string): Promise<FileArtifactRecord[]> {
    const rows = await database.findMany<FileArtifactRecord>({
      model: 'fileArtifacts',
      where: [{ field: 'fileId', operator: 'eq', value: fileId }],
      namespace: NAMESPACE,
    });
    return rows.filter((row) => row.kind !== PROCESSING_RUN_KIND);
  }

  /** The download answer for the original, through the proxy route. */
  async function proxyDownload(app: App, fileId: string, path = `/proxy/files/${fileId}/download`) {
    const response = await request(app, path, OWNER.principalId);
    return {
      status: response.status,
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get('content-type'),
      disposition: response.headers.get('content-disposition'),
      csp: response.headers.get('content-security-policy'),
      nosniff: response.headers.get('x-content-type-options'),
    };
  }

  it('svg-render-uses-raster-artifacts: thumbnail, preview and full name inline-safe PNG artifacts', async () => {
    const app = makeFileFn();
    const file = await upload(app, { settle: true });

    const view = await descriptors(app, file.fileId);
    for (const [intent, kind] of [['thumbnail', 'thumbnail-small'], ['preview', 'thumbnail-large'], ['full', 'render-full']] as const) {
      const descriptor = view[intent];
      expect(descriptor.state).toBe('ready');
      expect(descriptor.mimeType).toBe('image/png');
      expect(descriptor.source).toMatchObject({ mode: 'artifact', artifactKind: kind });
      const url = (descriptor.source as { url: string }).url;
      const served = await request(app, url, OWNER.principalId);
      expect(served.status).toBe(200);
      expect(served.headers.get('content-type')).toBe('image/png');
      expect(served.headers.get('content-disposition')).toMatch(/^inline/);
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(PNG_BYTES);
    }
  });

  it('falls back to the next D2 kind when the first is missing', async () => {
    const onlyLarge: Processor = {
      ...fakeSvgProcessor(),
      artifactKinds: ['thumbnail-medium', 'thumbnail-large'],
      async process(input) {
        return {
          success: true,
          artifacts: ['thumbnail-medium', 'thumbnail-large'].map((kind) => ({
            kind, data: PNG_BYTES, mimeType: 'image/png', storageKey: `${input.storageKey}-${kind}.png`,
          })),
        };
      },
    };
    const app = makeFileFn({ processors: [onlyLarge] });
    const file = await upload(app, { settle: true });
    const view = await descriptors(app, file.fileId);
    expect(view.thumbnail.source).toMatchObject({ mode: 'artifact', artifactKind: 'thumbnail-medium' });
    expect(view.preview.source).toMatchObject({ mode: 'artifact', artifactKind: 'thumbnail-large' });
    expect(view.full.source).toMatchObject({ mode: 'artifact', artifactKind: 'thumbnail-large' });
  });

  it('svg-download-stays-attachment: download names the original, served as an octet-stream attachment', async () => {
    const app = makeFileFn();
    const file = await upload(app, { settle: true });
    const view = await descriptors(app, file.fileId);
    expect(view.download.source).toMatchObject({ mode: 'original', url: `/proxy/files/${file.fileId}/versions/${file.versionId}/download` });
    expect(view.download.mimeType).toBe('image/svg+xml');

    const proxied = await proxyDownload(app, file.fileId);
    expect(proxied.status).toBe(200);
    expect(proxied.bytes).toEqual(new Uint8Array(file.body));
    expect(proxied.contentType).toBe('application/octet-stream');
    expect(proxied.disposition).toMatch(/^attachment; filename="logo.svg"/);
    expect(proxied.csp).toMatch(/^sandbox; default-src 'none'/);
    expect(proxied.nosniff).toBe('nosniff');
    // The descriptor's own versioned URL answers the same way.
    expect(await proxyDownload(app, file.fileId, (view.download.source as { url: string }).url)).toEqual(proxied);

    // Signed downloads keep their octet-stream constraint.
    const signed: Array<Record<string, unknown>> = [];
    const local = createLocalStorageAdapter({ rootDir });
    const signing: StorageAdapter = {
      ...local,
      capabilities: { ...local.capabilities, signedDownloadUrls: true },
      async signDownloadUrl(input) {
        signed.push(input as unknown as Record<string, unknown>);
        return { url: 'https://signed.example.test/object' };
      },
    };
    const signingApp = makeFileFn({ storage: signing });
    const download = await signingApp.services.files.getRenderDescriptor(file.fileId, { intent: 'download' }, OWNER);
    expect(download.source).toMatchObject({ mode: 'original', url: 'https://signed.example.test/object' });
    expect(signed).toHaveLength(1);
    expect(signed[0]).toMatchObject({ constraints: { responseContentType: 'application/octet-stream' } });
  });

  it('svg-without-artifacts-unchanged: placeholders for thumbnail and preview, the original for full', async () => {
    const app = makeFileFn({ processing: false });
    const file = await upload(app);
    const view = await descriptors(app, file.fileId);
    expect(view.thumbnail).toMatchObject({ state: 'unsupported', source: { mode: 'placeholder', placeholderKind: 'generic-file' } });
    expect(view.preview).toMatchObject({ state: 'unsupported', source: { mode: 'placeholder', placeholderKind: 'unsupported-preview' } });
    expect(view.full).toMatchObject({ state: 'ready', mimeType: 'image/svg+xml', source: { mode: 'original' } });
    expect(view.download).toMatchObject({ state: 'ready', source: { mode: 'original' } });
  });

  it('never renders an SVG from an artifact that is not an inline-safe raster', async () => {
    const svgArtifact: Processor = {
      ...fakeSvgProcessor(),
      async process(input) {
        // A non-raster type under a raster kind is rejected by the server; an unknown kind is stored but never rendered.
        return { success: true, artifacts: [{ kind: 'svg-copy', data: new TextEncoder().encode(SVG_TEXT), mimeType: 'image/svg+xml', storageKey: `${input.storageKey}-copy.svg` }] };
      },
    };
    const app = makeFileFn({ processors: [svgArtifact] });
    const file = await upload(app, { settle: true });
    const view = await descriptors(app, file.fileId);
    expect(view.thumbnail.source).toMatchObject({ mode: 'placeholder' });
    expect(view.preview.source).toMatchObject({ mode: 'placeholder' });
    expect(view.full.source).toMatchObject({ mode: 'original' });
  });

  it('guest-private-svg-gets-no-artifact: a guest on a private SVG gets no artifact descriptor', async () => {
    const app = createFileFn({
      database,
      storage: createLocalStorageAdapter({ rootDir }),
      namespace: NAMESPACE,
      policies: [{ name: 'svg', contentTypes: ['image/svg+xml'], visibility: 'private' }],
      // A host authorizer that lets anyone read, so only the guest rule withholds artifacts.
      listCursorKey: 'test-list-cursor-key-not-a-real-secret',
      authorizer: { async canRead() { return true; }, async canWrite() { return true; }, async canDelete() { return true; } },
      processing: { enabled: true, processors: [fakeSvgProcessor()] },
    });
    const file = await upload(app as App, { settle: true });
    expect(await artifactRows(file.fileId)).toHaveLength(4);

    for (const guest of [{}, { principalId: 'anonymous' }]) {
      const view = await descriptors(app as App, file.fileId, guest);
      for (const intent of ['thumbnail', 'preview', 'full', 'download'] as const) {
        expect(view[intent].source.mode).not.toBe('artifact');
      }
      expect(view.thumbnail.state).toBe('unsupported');
      expect(view.preview.state).toBe('unsupported');
    }
    // A public SVG's artifacts are a guest's to see, as for any image.
    const publicApp = makeFileFn();
    const publicFile = await upload(publicApp, { policy: 'public-svg', settle: true });
    const guestView = await descriptors(publicApp, publicFile.fileId, {});
    expect(guestView.preview.source).toMatchObject({ mode: 'artifact', artifactKind: 'thumbnail-large' });
  });

  it('non-svg-render-unchanged: a PNG still previews from its original and full stays the original', async () => {
    const app = makeFileFn();
    const file = await upload(app, { policy: 'images', fileName: 'a.png', mimeType: 'image/png', text: 'png-bytes' });
    const view = await descriptors(app, file.fileId);
    expect(view.thumbnail.source).toMatchObject({ mode: 'original' });
    expect(view.preview.source).toMatchObject({ mode: 'original' });
    expect(view.full.source).toMatchObject({ mode: 'original' });
  });

  it('dispatches an accepted SVG with a mixed-case MIME type to the SVG processor', async () => {
    const seen: ProcessorInput[] = [];
    const app = makeFileFn({ processors: [fakeSvgProcessor(seen)] });
    const file = await upload(app, { mimeType: 'Image/SVG+XML', settle: true });
    expect(seen.map((input) => input.versionId)).toEqual([file.versionId]);
    expect((await artifactRows(file.fileId)).map((row) => row.kind).sort()).toEqual([...RASTER_KINDS].sort());
    const view = await descriptors(app, file.fileId);
    expect(view.full.source).toMatchObject({ mode: 'artifact', artifactKind: 'render-full' });
    expect((await proxyDownload(app, file.fileId)).contentType).toBe('application/octet-stream');
  });

  it('existing-svg-renders-after-backfill: an SVG stored without processing renders after the backfill', async () => {
    const before = makeFileFn({ processing: false });
    const file = await upload(before);
    const mixed = await upload(before, { mimeType: 'IMAGE/svg+XML', fileName: 'mixed.svg' });
    expect(await artifactRows(file.fileId)).toEqual([]);
    const downloadBefore = await proxyDownload(before, file.fileId);

    const seen: ProcessorInput[] = [];
    const after = makeFileFn({ processors: [fakeSvgProcessor(seen)] });
    const result = await after.services.processing.backfillMissingRenders();
    expect(result).toEqual({ triggered: 2, skipped: 0, failed: 0, next: null });
    expect(seen.map((input) => input.versionId).sort()).toEqual([file.versionId, mixed.versionId].sort());

    for (const id of [file.fileId, mixed.fileId]) {
      const view = await descriptors(after, id);
      expect(view.thumbnail.source).toMatchObject({ mode: 'artifact', artifactKind: 'thumbnail-small' });
      expect(view.preview.source).toMatchObject({ mode: 'artifact', artifactKind: 'thumbnail-large' });
      expect(view.full.source).toMatchObject({ mode: 'artifact', artifactKind: 'render-full' });
      expect(view.download.source).toMatchObject({ mode: 'original' });
    }
    expect(await proxyDownload(after, file.fileId)).toEqual(downloadBefore);
  });

  it('backfill-is-idempotent: a re-run triggers nothing, a resumed run processes each version once, racing runs leave one set', async () => {
    const before = makeFileFn({ processing: false });
    const files = [await upload(before), await upload(before), await upload(before)];

    const seen: ProcessorInput[] = [];
    const app = makeFileFn({ processors: [fakeSvgProcessor(seen)] });
    // Interrupted after each page, then resumed from its cursor.
    let cursor: string | undefined;
    let triggered = 0;
    for (let pages = 0; pages < 10; pages += 1) {
      const page = await app.services.processing.backfillMissingRenders({ limit: 1, after: cursor });
      triggered += page.triggered;
      if (page.next === null) break;
      cursor = page.next;
    }
    expect(triggered).toBe(3);
    expect(seen.map((input) => input.versionId).sort()).toEqual(files.map((file) => file.versionId).sort());

    expect(await app.services.processing.backfillMissingRenders()).toEqual({ triggered: 0, skipped: 3, failed: 0, next: null });
    expect(seen).toHaveLength(3);

    // Two runs racing over fresh versions.
    const more = [await upload(before), await upload(before)];
    await Promise.all([
      app.services.processing.backfillMissingRenders(),
      app.services.processing.backfillMissingRenders(),
    ]);
    for (const file of [...files, ...more]) {
      const kinds = (await artifactRows(file.fileId)).map((row) => row.kind).sort();
      expect(kinds).toEqual([...RASTER_KINDS].sort());
    }
  });

  it('backfill-pages-and-bounds: pages with a cursor, never triggers other types, does nothing when disabled', async () => {
    const before = makeFileFn({ processing: false });
    const svgs = [await upload(before), await upload(before), await upload(before)];
    const png = await upload(before, { policy: 'images', fileName: 'a.png', mimeType: 'image/png', text: 'png-bytes' });

    const disabled = makeFileFn({ processing: false });
    expect(await disabled.services.processing.backfillMissingRenders()).toEqual({ triggered: 0, skipped: 0, failed: 0, next: null });

    const seen: ProcessorInput[] = [];
    const everything: Processor = { ...fakeSvgProcessor(seen), supportedMimeTypes: ['*/*'] };
    const app = makeFileFn({ processors: [everything] });
    const first = await app.services.processing.backfillMissingRenders({ limit: 2 });
    expect(first.triggered).toBe(2);
    expect(first.next).toEqual(expect.any(String));
    const second = await app.services.processing.backfillMissingRenders({ limit: 2, after: first.next! });
    expect(second).toEqual({ triggered: 1, skipped: 0, failed: 0, next: null });
    expect(seen.map((input) => input.versionId).sort()).toEqual(svgs.map((file) => file.versionId).sort());
    expect(seen.some((input) => input.versionId === png.versionId)).toBe(false);

    await expect(app.services.processing.backfillMissingRenders({ limit: 0 })).rejects.toMatchObject({ code: 'FILEFN_INVALID_REQUEST' });
    await expect(app.services.processing.backfillMissingRenders({ limit: 1.5 })).rejects.toMatchObject({ code: 'FILEFN_INVALID_REQUEST' });
    // A limit over the cap is capped, not refused.
    expect((await app.services.processing.backfillMissingRenders({ limit: 5000 })).next).toBeNull();
  });

  it('counts a version whose processing reports errors as failed, and retries it on the next run', async () => {
    const before = makeFileFn({ processing: false });
    await upload(before);
    let fail = true;
    const flaky: Processor = {
      ...fakeSvgProcessor(),
      async process(input, getData) {
        if (fail) return { success: false, error: 'rasterizer unavailable' };
        return fakeSvgProcessor().process(input, getData);
      },
    };
    const app = makeFileFn({ processors: [flaky] });
    expect(await app.services.processing.backfillMissingRenders()).toEqual({ triggered: 0, skipped: 0, failed: 1, next: null });
    fail = false;
    expect(await app.services.processing.backfillMissingRenders()).toEqual({ triggered: 1, skipped: 0, failed: 0, next: null });
  });

  it('throws instead of finishing when the database ignores the cursor', async () => {
    const before = makeFileFn({ processing: false });
    await upload(before);
    await upload(before);
    const inner = database;
    database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== 'findMany') return Reflect.get(target, property, receiver);
        return (params: Parameters<Adapter['findMany']>[0]) =>
          target.findMany(params.model === 'files' ? { ...params, where: [] } : params);
      },
    });
    const app = makeFileFn();
    const first = await app.services.processing.backfillMissingRenders({ limit: 1 });
    expect(first.triggered).toBe(1);
    await expect(app.services.processing.backfillMissingRenders({ limit: 1, after: first.next! })).rejects.toThrow(/cursor/);
  });

  it('re-renders a version whose render-full artifact is not an inline-safe raster', async () => {
    const before = makeFileFn({ processing: false });
    const file = await upload(before);
    await database.create({
      model: 'fileArtifacts',
      data: {
        artifactId: 'art_legacy_render', fileId: file.fileId, versionId: file.versionId, kind: 'render-full',
        storageKey: 'legacy/render.svg', mimeType: 'image/svg+xml', size: 1, metadata: {}, createdAt: new Date().toISOString(),
      },
      namespace: NAMESPACE,
    });
    const seen: ProcessorInput[] = [];
    const app = makeFileFn({ processors: [fakeSvgProcessor(seen)] });
    expect((await descriptors(app, file.fileId)).full.source).toMatchObject({ mode: 'original' });
    expect(await app.services.processing.backfillMissingRenders()).toEqual({ triggered: 1, skipped: 0, failed: 0, next: null });
    expect(seen).toHaveLength(1);
    expect((await descriptors(app, file.fileId)).full.source).toMatchObject({ mode: 'artifact', artifactKind: 'render-full' });
    expect(await app.services.processing.backfillMissingRenders()).toEqual({ triggered: 0, skipped: 1, failed: 0, next: null });
  });

  it('ends a started inline run with processing.failed when it throws', async () => {
    const before = makeFileFn({ processing: false });
    const file = await upload(before);
    const events: string[] = [];
    const inner = database;
    database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== 'findOne') return Reflect.get(target, property, receiver);
        return (params: Parameters<Adapter['findOne']>[0]) => {
          if (params.model === 'files' && params.where.length === 1) return Promise.reject(new Error('database unavailable'));
          return target.findOne(params);
        };
      },
    });
    const broken = makeFileFn();
    for (const name of ['processing.started', 'processing.failed', 'processing.completed'] as const) {
      broken.events.on(name, () => events.push(name.slice('processing.'.length)));
    }
    expect(await broken.services.processing.backfillMissingRenders()).toEqual({ triggered: 0, skipped: 0, failed: 1, next: null });
    expect(events).toEqual(['started', 'failed']);
    expect(await artifactRows(file.fileId)).toEqual([]);
  });

  it('counts a failed version lookup against that file and carries on', async () => {
    const before = makeFileFn({ processing: false });
    const broken = await upload(before);
    const healthy = await upload(before);
    const inner = database;
    database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== 'findOne') return Reflect.get(target, property, receiver);
        return (params: Parameters<Adapter['findOne']>[0]) => {
          const fileId = params.where.find((clause) => clause.field === 'fileId')?.value;
          if (params.model === 'fileVersions' && fileId === broken.fileId) return Promise.reject(new Error('database unavailable'));
          return target.findOne(params);
        };
      },
    });
    const seen: ProcessorInput[] = [];
    const app = makeFileFn({ processors: [fakeSvgProcessor(seen)] });
    expect(await app.services.processing.backfillMissingRenders()).toEqual({ triggered: 1, skipped: 0, failed: 1, next: null });
    expect(seen.map((input) => input.versionId)).toEqual([healthy.versionId]);
  });

  it('enqueues backfill jobs with the usual idempotency key when a queue is configured', async () => {
    const before = makeFileFn({ processing: false });
    const file = await upload(before, { mimeType: 'Image/Svg+Xml' });
    const jobs: ProcessingJob[] = [];
    const flowFn: FlowFnProvider = {
      getQueue: () => ({
        async add(job: unknown) {
          jobs.push(job as ProcessingJob);
          return { jobId: `job-${jobs.length}` };
        },
      }),
    };
    const app = makeFileFn({ flowFn });
    expect(await app.services.processing.backfillMissingRenders()).toEqual({ triggered: 1, skipped: 0, failed: 0, next: null });
    expect(await app.services.processing.backfillMissingRenders()).toEqual({ triggered: 1, skipped: 0, failed: 0, next: null });
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({ fileId: file.fileId, versionId: file.versionId });
    expect(jobs[0].force).toBeUndefined();
    // The same key both times: the consumer runs the version once.
    expect(jobs[1].idempotencyKey).toBe(jobs[0].idempotencyKey);
    await app.services.processing.triggerProcessingForFile(file.fileId, OWNER, file.versionId);
    expect(jobs[2].idempotencyKey).toBe(jobs[0].idempotencyKey);
  });
});
