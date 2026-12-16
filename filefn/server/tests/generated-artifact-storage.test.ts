import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { describe, expect, it } from 'vitest';
import { createInspectableMemoryStorage } from './workers/memory-storage.js';
import { generatedArtifactKeyPattern, processAndSettle } from './helpers/processing-settled.js';
import { MAX_MIME_TYPE_LENGTH } from '../src/upload-sessions/input.js';
import { createHash } from 'node:crypto';
import { DEFAULT_STORAGE_TARGET } from '../src/policies.js';
import { createFileFn, type Processor, type ProcessorInput, type ProcessorOutputArtifact } from '../src/index.js';

const owner = { principalId: 'owner', tenantId: 'tenant' };
const PNG_BYTES = new Uint8Array([137, 80, 78, 71]);

function build(processors: Processor[]) {
  const { storage, objects } = createInspectableMemoryStorage();
  const database = memoryAdapter();
  const fileFn = createFileFn({
    database,
    storage,
    namespace: 'filefn',
    processing: { enabled: true, processors },
  });
  return { fileFn, objects, database };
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
  await processAndSettle(app.fileFn, imported.file.fileId, owner, imported.version.versionId);
  return app.fileFn.services.processing.listArtifactsForFile(imported.file.fileId, owner);
}

const GENERATED_KEY = generatedArtifactKeyPattern('(\\.[A-Za-z0-9]+)?');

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
    const rerun = await process(app, imported);
    const [secondRun] = rerun;
    expect(rerun).toHaveLength(1);
    expect(secondRun.storageKey).toBe(firstRun.storageKey);
    expect(app.objects.keys().filter((key) => key.startsWith('filefn/'))).toEqual([firstRun.storageKey]);

    const other = await importFile(app, 'src/two.png', 'image/png');
    const [otherRow] = await process(app, other);
    expect(otherRow.storageKey).not.toBe(firstRun.storageKey);
  });

  it('gives two versions of one file their own objects', async () => {
    const app = build([emitting(['image/png'], (input) => [{ kind: 'thumbnail-small', data: new TextEncoder().encode(input.versionId) }])]);
    const imported = await importFile(app, 'src/one.png', 'image/png');
    const firstVersionId = imported.version.versionId;
    // A second version of the same file, as a replacement upload leaves it, over the same source object.
    const versionRow = await app.database.findOne<Record<string, unknown>>({
      model: 'fileVersions', where: [{ field: 'versionId', operator: 'eq', value: firstVersionId }], namespace: 'filefn',
    });
    const secondVersionId = `${firstVersionId}-second`;
    await app.database.create({ model: 'fileVersions', data: { ...versionRow, id: undefined, versionId: secondVersionId }, namespace: 'filefn' });

    await process(app, imported);
    await processAndSettle(app.fileFn, imported.file.fileId, owner, secondVersionId);
    const rows = await app.fileFn.services.processing.listArtifactsForFile(imported.file.fileId, owner);

    expect(rows.map((row) => row.versionId).sort()).toEqual([firstVersionId, secondVersionId].sort());
    expect(new Set(rows.map((row) => row.storageKey)).size).toBe(2);
    for (const row of rows) {
      expect(new TextDecoder().decode(app.objects.get(row.storageKey))).toBe(row.versionId);
    }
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

  it('still resolves a retry of an import made under the namespace before it was reserved', async () => {
    const app = build([]);
    const existing = await importFile(app, 'src/one.png', 'image/png');
    const key = 'filefn/generated-artifacts/art_legacy-thumbnail-small.png';
    // The ID scheme of `importObject`, to place an earlier import's rows under the reserved key.
    const importId = (prefix: string) => {
      const digest = createHash('sha256').update(`filefn-import\u0000${prefix}\u0000${DEFAULT_STORAGE_TARGET}\u0000${key}`).digest();
      const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
      return `${prefix}_${Array.from(digest.subarray(0, 20), (byte) => alphabet[byte & 31]).join('')}`;
    };
    const find = (model: string, field: string, value: string) =>
      app.database.findOne<Record<string, unknown>>({ model, where: [{ field, operator: 'eq', value }], namespace: 'filefn' });
    const version = await find('fileVersions', 'versionId', existing.version.versionId);
    const file = await find('files', 'fileId', existing.file.fileId);
    await app.database.create({ model: 'fileVersions', data: { ...version, id: undefined, versionId: importId('ver'), storageKey: key }, namespace: 'filefn' });

    const retried = await app.fileFn.services.files.importObject({
      storageKey: key, principalId: 'owner', tenantId: 'tenant', fileId: file!.fileId as string, fileName: 'source.bin', mimeType: 'image/png', size: 3,
    });

    expect(retried.created).toBe(false);
  });

  it('stores a long suggested key under a bounded one', async () => {
    const longKey = `${'a'.repeat(250)}/${'b'.repeat(250)}/${'c'.repeat(700)}.png`;
    const app = build([emitting(['image/png'], () => [{ storageKey: longKey }])]);
    const [row] = await process(app, await importFile(app, 'src/one.png', 'image/png'));

    expect(row.storageKey.length).toBeLessThan(100);
    expect(row.storageKey.split('/').every((segment) => segment.length <= 255)).toBe(true);
    expect(app.objects.has(row.storageKey)).toBe(true);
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

  it.each([
    ['another kind keeps its declared parameters', 'notes', 'text/plain; charset=utf-16', 'text/plain; charset=utf-16'],
    ['another kind keeps a quoted Latin-1 parameter', 'notes', 'text/plain; name="caf\u00e9"', 'text/plain; name="caf\u00e9"'],
    ['a raster kind keeps its declared case', 'thumbnail-small', 'IMAGE/PNG', 'IMAGE/PNG'],
    ['a raster kind keeps a quoted Latin-1 parameter', 'thumbnail-small', 'Image/PNG; name="caf\u00e9"', 'Image/PNG; name="caf\u00e9"'],
    ['a raster kind may use the image/jpg alias', 'thumbnail-medium', 'image/jpg', 'image/jpg'],
    ['a raster kind may use another inline image type', 'thumbnail-large', 'image/gif', 'image/gif'],
    ['the whole RFC token alphabet is accepted', 'other', 'application/x-example~v1', 'application/x-example~v1'],
  ])('stores a generated media type: %s', async (_case, kind, declared, stored) => {
    const app = build([emitting(['image/png'], () => [{ kind, mimeType: declared }])]);
    const [row] = await process(app, await importFile(app, 'src/one.png', 'image/png'));
    expect(row.mimeType).toBe(stored);
  });

  it.each([
    'filefn//generated-artifacts/art_x-thumbnail-small.png',
    'filefn\\generated-artifacts\\art_x-thumbnail-small.png',
    'FileFn/Generated-Artifacts/art_x-thumbnail-small.png',
  ])('refuses the alias %s of the generated namespace', async (key) => {
    const app = build([]);
    await expect(importFile(app, key, 'image/png')).rejects.toThrow(/generated artifacts/);
  });

  const longMime = `text/${'x'.repeat(MAX_MIME_TYPE_LENGTH - 'text/'.length)}`;
  it.each<[string, Partial<ProcessorOutputArtifact>[]]>([
    ['a kind over 64 characters', [{ kind: 'thumbnail-small' }, { kind: `k${'x'.repeat(64)}` }]],
    ['a repeated kind', [{ kind: 'other' }, { kind: 'other' }]],
    ['text that is not a media type', [{ kind: 'other', mimeType: 'not a media type' }]],
    ['a broken parameter', [{ kind: 'other', mimeType: 'text/plain; broken' }]],
    ['a header injection', [{ kind: 'other', mimeType: 'text/plain; charset=utf-8\r\nx-evil: 1' }]],
    ['a list of types', [{ kind: 'other', mimeType: 'image/png, text/html' }]],
    ['a type one character over the length limit', [{ kind: 'other', mimeType: `${longMime}x` }]],
    ['thumbnail-large as image/svg+xml', [{ kind: 'thumbnail-large', mimeType: 'image/svg+xml' }]],
    ['render-full as text/html', [{ kind: 'render-full', mimeType: 'text/html' }]],
  ])('refuses a result with %s and stores nothing from it', async (_case, artifacts) => {
    const app = build([emitting(['image/png'], () => artifacts)]);
    expect(await process(app, await importFile(app, 'src/one.png', 'image/png'))).toEqual([]);
    expect(app.objects.keys().filter((key) => key.startsWith('filefn/'))).toEqual([]);
  });

  it.each<[string, Partial<ProcessorOutputArtifact>]>([
    ['a kind of exactly 64 characters', { kind: `k${'x'.repeat(63)}` }],
    ['a media type of exactly the length limit', { kind: 'other', mimeType: longMime }],
  ])('accepts %s', async (_case, artifact) => {
    const app = build([emitting(['image/png'], () => [artifact])]);
    const [row] = await process(app, await importFile(app, 'src/one.png', 'image/png'));
    expect(app.objects.has(row.storageKey)).toBe(true);
  });
});
