import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import type { StorageAdapter } from '@superfunctions/storage';
import { describe, expect, it } from 'vitest';
import { createFileFn, type Processor, type ProcessorInput, type ProcessorOutputArtifact } from '../src/index.js';

const owner = { principalId: 'owner', tenantId: 'tenant' };
const PNG_BYTES = new Uint8Array([137, 80, 78, 71]);

/** In-memory storage that keeps each object's bytes and knows which keys exist. */
function createStorage() {
  const objects = new Map<string, Uint8Array>();
  const storage: StorageAdapter = {
    name: 'memory-test',
    capabilities: {
      signedUploadUrls: false, signedDownloadUrls: false, multipart: false, proxyStreamingUpload: true, proxyStreamingDownload: true,
    },
    async statObject(input) {
      const bytes = objects.get(input.key);
      if (!bytes) throw Object.assign(new Error('Object not found'), { code: 'STORAGE_NOT_FOUND' });
      return { key: input.key, size: bytes.byteLength };
    },
    async deleteObject(input) {
      objects.delete(input.key);
    },
    async openUploadStream(input) {
      const chunks: Uint8Array[] = [];
      return new WritableStream<Uint8Array>({
        write(chunk) { chunks.push(chunk); },
        close() { objects.set(input.key, Buffer.concat(chunks)); },
      });
    },
    async openDownloadStream(input) {
      const bytes = objects.get(input.key) ?? new Uint8Array();
      return new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    },
  };
  return { storage, objects };
}

function build(processors: Processor[]) {
  const { storage, objects } = createStorage();
  const fileFn = createFileFn({
    database: memoryAdapter(),
    storage,
    namespace: 'filefn',
    processing: { enabled: true, processors },
  });
  return { fileFn, objects };
}

/** A processor that emits the artifacts `emit` returns for each version it sees. */
function emitting(
  supportedMimeTypes: string[],
  emit: (input: ProcessorInput) => Partial<ProcessorOutputArtifact>[],
  seen: ProcessorInput[] = [],
): Processor {
  return {
    name: 'synthetic',
    supportedMimeTypes,
    async process(input) {
      seen.push(input);
      return {
        success: true,
        artifacts: emit(input).map((artifact) => ({
          kind: 'thumbnail-small', data: PNG_BYTES, mimeType: 'image/png', storageKey: `${input.storageKey}-thumb.png`, ...artifact,
        })),
      };
    },
  };
}

async function importFile(
  { fileFn, objects }: ReturnType<typeof build>,
  storageKey: string,
  mimeType: string,
  bytes: Uint8Array = new Uint8Array([1, 2, 3]),
) {
  objects.set(storageKey, bytes);
  return fileFn.services.files.importObject({
    storageKey, principalId: 'owner', tenantId: 'tenant', fileName: 'source.bin', mimeType, size: bytes.byteLength,
  });
}

async function process(app: ReturnType<typeof build>, imported: Awaited<ReturnType<typeof importFile>>) {
  const settled = Promise.race(['processing.completed', 'processing.failed'].map((name) =>
    new Promise<void>((resolve) => app.fileFn.events.once(name, () => resolve()))));
  await app.fileFn.services.processing.triggerProcessingForFile(imported.file.fileId, owner, imported.version.versionId);
  await settled;
  return app.fileFn.services.processing.listArtifactsForFile(imported.file.fileId, owner);
}

const GENERATED_KEY = /^filefn\/generated-artifacts\/art_[a-z0-9]+-[A-Za-z0-9_-]+(\.[A-Za-z0-9]+)?$/;

describe('generated artifact storage', () => {
  it('gives each file, version and kind its own object even when a processor suggests one key for all', async () => {
    const app = build([emitting(['image/png'], () => [
      { kind: 'thumbnail-small', storageKey: 'shared/artifact.png' },
      { kind: 'thumbnail-medium', storageKey: 'shared/artifact.png' },
    ])]);
    const first = await importFile(app, 'src/one.png', 'image/png');
    const second = await importFile(app, 'src/two.png', 'image/png');

    const rows = [...await process(app, first), ...await process(app, second)];

    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((row) => row.storageKey)).size).toBe(4);
    for (const row of rows) {
      expect(row.storageKey).toMatch(GENERATED_KEY);
      expect(row.storageKey.endsWith('.png')).toBe(true);
      expect(app.objects.has(row.storageKey)).toBe(true);
    }
    expect(app.objects.has('shared/artifact.png')).toBe(false);
  });

  it('keeps a version identity in the key: processing again replaces the same object, and another version gets another', async () => {
    const app = build([emitting(['image/png'], () => [{}])]);
    const imported = await importFile(app, 'src/one.png', 'image/png');
    const [firstRun] = await process(app, imported);
    const [secondRun] = await process(app, imported);
    expect(secondRun.storageKey).toBe(firstRun.storageKey);

    const other = await importFile(app, 'src/two.png', 'image/png');
    const [otherRow] = await process(app, other);
    expect(otherRow.storageKey).not.toBe(firstRun.storageKey);
  });

  it('never overwrites an imported object a processor names', async () => {
    const importedBytes = new Uint8Array([9, 9, 9]);
    const app = build([emitting(['image/png'], (input) => [{ storageKey: 'legacy/existing-object.png' }, { kind: 'render-full', storageKey: `${input.storageKey}-render-full.png` }])]);
    await importFile(app, 'legacy/existing-object.png', 'application/octet-stream', importedBytes);
    await importFile(app, 'src/one.png-render-full.png', 'application/octet-stream', importedBytes);
    const source = await importFile(app, 'src/one.png', 'image/png');

    const rows = await process(app, source);

    expect(rows).toHaveLength(2);
    expect(app.objects.get('legacy/existing-object.png')).toEqual(importedBytes);
    expect(app.objects.get('src/one.png-render-full.png')).toEqual(importedBytes);
  });

  it('refuses an import of a key in the generated artifact namespace', async () => {
    const app = build([]);
    await expect(importFile(app, 'filefn/generated-artifacts/art_x-thumbnail-small.png', 'image/png'))
      .rejects.toThrow(/generated artifacts/);
  });

  it('stores a long suggested key under a bounded one', async () => {
    const longKey = `${'a'.repeat(250)}/${'b'.repeat(250)}/${'c'.repeat(700)}.png`;
    const app = build([emitting(['image/png'], () => [{ storageKey: longKey }])]);
    const [row] = await process(app, await importFile(app, 'src/one.png', 'image/png'));

    expect(row.storageKey.length).toBeLessThan(100);
    expect(row.storageKey.split('/').every((segment) => segment.length <= 255)).toBe(true);
    expect(app.objects.has(row.storageKey)).toBe(true);
  });

  it('refuses an artifact kind longer than the limit and stores nothing from that result', async () => {
    const app = build([emitting(['image/png'], () => [{ kind: 'thumbnail-small' }, { kind: `k${'x'.repeat(64)}` }])]);
    const rows = await process(app, await importFile(app, 'src/one.png', 'image/png'));

    expect(rows).toEqual([]);
    expect([...app.objects.keys()].filter((key) => key.startsWith('filefn/'))).toEqual([]);
  });

  it('routes an SVG declared with other case or parameters to an SVG processor, and keeps other routing exact', async () => {
    const seen: ProcessorInput[] = [];
    const exact = { ...emitting(['text/plain; charset=utf-16'], () => [{ kind: 'utf16', mimeType: 'text/plain' }]), name: 'utf16' };
    const png = { ...emitting(['image/png'], () => [{ kind: 'png' }]), name: 'png' };
    const bare = { ...emitting(['image/svg+xml'], () => [{ kind: 'svg', mimeType: 'image/png' }], seen), name: 'svg' };
    const app = build([exact, bare, png]);

    expect((await process(app, await importFile(app, 'src/one.svg', 'IMAGE/SVG+XML; charset=utf-8'))).map((row) => row.kind)).toEqual(['svg']);
    // An exact declaration still reaches the PNG processor.
    expect((await process(app, await importFile(app, 'src/four.png', 'image/png'))).map((row) => row.kind)).toEqual(['png']);
    expect((await process(app, await importFile(app, 'src/three.txt', 'text/plain; charset=utf-16'))).map((row) => row.kind)).toEqual(['utf16']);
    expect(seen.map((input) => input.mimeType)).toEqual(['image/svg+xml']);
  });

  it('stores a valid generated media type as declared, including parameters', async () => {
    const app = build([emitting(['image/png'], () => [{ kind: 'notes', mimeType: 'text/plain; charset=utf-16' }])]);
    const [row] = await process(app, await importFile(app, 'src/one.png', 'image/png'));
    expect(row.mimeType).toBe('text/plain; charset=utf-16');
  });

  it.each([
    'filefn//generated-artifacts/art_x-thumbnail-small.png',
    'filefn\\generated-artifacts\\art_x-thumbnail-small.png',
    'FileFn/Generated-Artifacts/art_x-thumbnail-small.png',
  ])('refuses the alias %s of the generated namespace', async (key) => {
    const app = build([]);
    await expect(importFile(app, key, 'image/png')).rejects.toThrow(/generated artifacts/);
  });

  it('refuses a result that repeats a kind', async () => {
    const app = build([emitting(['image/png'], () => [{ kind: 'other' }, { kind: 'other' }])]);
    expect(await process(app, await importFile(app, 'src/one.png', 'image/png'))).toEqual([]);
  });

  it('accepts a raster kind declared with other case or parameters', async () => {
    const app = build([emitting(['image/png'], () => [{ kind: 'thumbnail-small', mimeType: 'IMAGE/PNG' }])]);
    expect(await process(app, await importFile(app, 'src/one.png', 'image/png'))).toHaveLength(1);
  });

  it('accepts the whole RFC token alphabet in a generated media type', async () => {
    const app = build([emitting(['image/png'], () => [{ kind: 'other', mimeType: 'application/x-example~v1' }])]);
    expect(await process(app, await importFile(app, 'src/one.png', 'image/png'))).toHaveLength(1);
  });

  it.each([
    ['not a media type'],
    ['text/plain; broken'],
    ['text/plain; charset=utf-8\r\nx-evil: 1'],
    ['image/png, text/html'],
    // Upload validation accepts a quoted Latin-1 parameter, but the download parser refuses it.
    ['text/plain; name="caf\u00e9"'],
    [`image/${'x'.repeat(1100)}`],
  ])('refuses an invalid generated media type (%#)', async (mimeType) => {
    const app = build([emitting(['image/png'], () => [{ kind: 'other', mimeType }])]);
    expect(await process(app, await importFile(app, 'src/one.png', 'image/png'))).toEqual([]);
  });

  it.each([
    ['thumbnail-large', 'image/svg+xml'],
    ['render-full', 'text/html'],
  ])('refuses %s as %s: an image the render resolver reads is raster', async (kind, mimeType) => {
    const app = build([emitting(['image/png'], () => [{ kind, mimeType }])]);
    expect(await process(app, await importFile(app, 'src/one.png', 'image/png'))).toEqual([]);
  });
});
