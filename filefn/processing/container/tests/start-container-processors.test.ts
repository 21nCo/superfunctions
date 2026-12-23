import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createThumbnailProcessor } from '@filefn/processing';
import { createFileFn, type Processor } from '@filefn/server';
import { createR2StorageAdapter } from '@superfunctions/storage-r2';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startContainer, type RunningContainer, type StartContainerOptions } from '../src/main.js';
import { startObjectStorage, type ObjectStorage } from './fixtures/object-storage.js';
import { received, sharedDatabase } from './fixtures/shared-database.js';

const TOKEN = 'test-container-token';
const owner = { principalId: 'owner', tenantId: 'tenant', requestId: 'req_test' };

let objects: ObjectStorage;
let env: Record<string, string>;
let png: Uint8Array;
let imported = 0;
const started: RunningContainer[] = [];

beforeAll(async () => {
  objects = await startObjectStorage();
  env = {
    FILEFN_R2_ENDPOINT: objects.endpoint,
    FILEFN_R2_BUCKET: 'bucket',
    FILEFN_R2_ACCESS_KEY_ID: 'test-access-key',
    FILEFN_R2_SECRET_ACCESS_KEY: 'test-secret-key',
    FILEFN_DATABASE: fileURLToPath(new URL('./fixtures/shared-database.ts', import.meta.url)),
    FILEFN_CONTAINER_TOKEN: TOKEN,
    PORT: '0',
  };
  png = new Uint8Array(await sharp({ create: { width: 64, height: 48, channels: 3, background: '#3366cc' } }).png().toBuffer());
});

afterEach(async () => {
  await Promise.all(started.splice(0).map((container) => container.close()));
  vi.restoreAllMocks();
});

afterAll(() => objects.close());

/** A processor that only records the call and stores a fixed note. */
function inertProcessor(name = 'host-note', gate: Promise<void> = Promise.resolve()) {
  return {
    name,
    supportedMimeTypes: ['image/png'],
    process: vi.fn<Processor['process']>(async (input, getData) => {
      await gate;
      const size = (await getData()).length;
      return {
        success: true,
        artifacts: [{
          kind: name,
          data: new TextEncoder().encode(`${size} bytes`),
          mimeType: 'text/plain',
          storageKey: `${input.storageKey}.${name}`,
        }],
      };
    }),
  };
}

async function start(options?: StartContainerOptions, overrides: Record<string, string> = {}): Promise<RunningContainer> {
  const container = await startContainer({ ...env, ...overrides }, options);
  started.push(container);
  return container;
}

/** Imports a PNG through a producer FileFn on the same database and storage, and returns the job it enqueued. */
async function enqueueImageJob(processors: Processor[]) {
  const jobs: unknown[] = [];
  const storage = createR2StorageAdapter({
    accountId: 'endpoint',
    endpoint: env.FILEFN_R2_ENDPOINT,
    bucket: env.FILEFN_R2_BUCKET,
    accessKeyId: env.FILEFN_R2_ACCESS_KEY_ID,
    secretAccessKey: env.FILEFN_R2_SECRET_ACCESS_KEY,
  });
  const producer = createFileFn({
    database: sharedDatabase,
    storage,
    policies: [{ name: 'media', contentTypes: ['image/png'], visibility: 'shared' }],
    processing: {
      enabled: true,
      processors,
      flowFn: {
        getQueue: () => ({
          name: 'filefn.processing',
          async add(job: unknown) {
            jobs.push(JSON.parse(JSON.stringify(job)));
            return { jobId: `job_${jobs.length}` };
          },
        }),
      },
    },
  });
  const storageKey = `sources/photo-${++imported}.png`;
  const upload = await storage.signUploadUrl!({
    key: storageKey,
    expiresInSeconds: 300,
    constraints: { contentType: 'image/png', contentLength: png.length },
  });
  expect((await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: png as BodyInit })).status).toBe(200);
  const { file } = await producer.services.files.importObject({
    storageKey,
    principalId: owner.principalId,
    tenantId: owner.tenantId,
    fileName: 'photo.png',
    mimeType: 'image/png',
    size: png.length,
    policy: 'media',
  });
  await producer.services.processing.triggerProcessingForFile(file.fileId, owner);
  expect(jobs).toHaveLength(1);
  return {
    job: jobs[0],
    fileId: file.fileId,
    artifactKinds: async () =>
      (await producer.services.processing.listArtifactsForFile(file.fileId, owner)).map((artifact) => artifact.kind),
  };
}

async function postJob(container: RunningContainer, job: unknown, token = TOKEN) {
  const response = await fetch(`http://127.0.0.1:${container.port}/jobs`, {
    method: 'POST',
    // Without keep-alive, close() does not wait for an idle connection to time out.
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, connection: 'close' },
    body: JSON.stringify({ job }),
  });
  return { status: response.status, body: (await response.json()) as { outcome?: { status: string } } };
}

describe('startContainer processors', () => {
  it('runs a job through the host processors only and does not read FILEFN_PROCESSORS', async () => {
    const processor = inertProcessor();
    const container = await start({ processors: [processor] }, { FILEFN_PROCESSORS: 'not-a-stock-processor' });
    const { job, fileId, artifactKinds } = await enqueueImageJob([processor]);

    expect((await postJob(container, job, 'wrong-token')).status).toBe(401);
    expect(processor.process).not.toHaveBeenCalled();
    const { status, body } = await postJob(container, job);

    expect(status).toBe(200);
    expect(body.outcome).toMatchObject({ status: 'completed', artifactsCreated: 1 });
    expect(processor.process).toHaveBeenCalledTimes(1);
    expect(processor.process.mock.calls[0][0]).toMatchObject({ fileId, mimeType: 'image/png' });
    expect(await artifactKinds()).toEqual(['host-note']);
    expect(container.config.processors).toEqual(['host-note']);
  });

  it('runs the FILEFN_PROCESSORS selection without the option', async () => {
    const container = await start(undefined, { FILEFN_PROCESSORS: 'thumbnail' });
    const { job, artifactKinds } = await enqueueImageJob([createThumbnailProcessor()]);

    expect((await postJob(container, job)).body.outcome).toMatchObject({ status: 'completed' });

    expect(await artifactKinds()).toContain('thumbnail-small');
    expect(container.config.processors).toEqual(['thumbnail', 'svg-raster']);
  });

  it('keeps the list it checked at startup and accepts processors that share a name', async () => {
    const first = inertProcessor();
    const second = inertProcessor();
    const later = inertProcessor('later');
    const processors = [first, second];
    const container = await start({ processors });
    processors.push(later);
    const { job } = await enqueueImageJob([first, second]);

    expect((await postJob(container, job)).body.outcome).toMatchObject({ status: 'completed' });

    expect(first.process).toHaveBeenCalledTimes(1);
    expect(second.process).toHaveBeenCalledTimes(1);
    expect(later.process).not.toHaveBeenCalled();
    expect(container.config.processors).toEqual(['host-note', 'host-note']);
  });

  it.each<[string, unknown, RegExp]>([
    ['undefined', undefined, /processors must be an array with at least one processor/],
    ['null', null, /processors must be an array/],
    ['an empty list', [], /processors must be an array with at least one processor/],
    ['a single processor', inertProcessor(), /processors must be an array/],
    ['a stock processor name', ['thumbnail'], /processors\[0\] must have a name/],
    ['a gap in the list', new Array(1), /processors\[0\] must have a name/],
    ['a blank name', [inertProcessor(), { ...inertProcessor(), name: ' ' }], /processors\[1\] must have a name/],
    ['no MIME types', [{ ...inertProcessor(), supportedMimeTypes: [] }], /processors\[0\] \("host-note"\) must list at least one supported MIME type/],
    ['a blank MIME type', [{ ...inertProcessor(), supportedMimeTypes: ['image/png', ''] }], /must list at least one supported MIME type/],
    ['no process function', [{ ...inertProcessor(), process: undefined }], /must have a process function/],
  ])('refuses %s before loading the database', async (_label, processors, message) => {
    const before = received.length;

    const starting = start({ processors: processors as Processor[] });

    await expect(starting).rejects.toThrow(message);
    await expect(starting).rejects.toMatchObject({ name: 'ContainerConfigError' });
    expect(received).toHaveLength(before);
  });

  it('finishes a running host job, then closes the database once for concurrent callers', async () => {
    let release!: () => void;
    const processor = inertProcessor('host-note', new Promise<void>((resolve) => { release = resolve; }));
    const close = vi.spyOn(sharedDatabase, 'close');
    const container = await start({ processors: [processor] });
    const { job } = await enqueueImageJob([processor]);
    const response = postJob(container, job);
    await vi.waitFor(() => expect(processor.process).toHaveBeenCalledTimes(1));

    const closing = Promise.all([container.close(), container.close()]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(close).not.toHaveBeenCalled();
    release();
    await closing;

    expect((await response).body.outcome).toMatchObject({ status: 'completed' });
    await container.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the database when startup fails with host processors', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, resolve));
    const close = vi.spyOn(sharedDatabase, 'close');
    try {
      await expect(start({ processors: [inertProcessor()] }, { PORT: String((blocker.address() as AddressInfo).port) }))
        .rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});
