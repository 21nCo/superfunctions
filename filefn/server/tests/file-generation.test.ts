import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { describe, expect, it, vi } from 'vitest';
import { generateFileGenerationId } from '../src/ids.js';
import { createFileFn, type FileFnConfig } from '../src/index.js';
import { nextProcessingSettled } from './helpers/processing-settled.js';
import { createInspectableMemoryStorage } from './workers/memory-storage.js';

const namespace = 'filefn';
const owner = { principalId: 'owner', tenantId: 'tenant' };
const bytes = Buffer.from('test document');
const importInput = {
  storageKey: 'imported/note.txt',
  principalId: owner.principalId,
  tenantId: owner.tenantId,
  createdAt: '2026-01-01T00:00:00Z',
  policy: 'note',
  fileName: 'note.txt',
  mimeType: 'text/plain',
  size: bytes.length,
};

function setup(options: Partial<FileFnConfig> = {}) {
  const database = memoryAdapter();
  const { storage, objects } = createInspectableMemoryStorage();
  const fileFn = createFileFn({
    database,
    storage,
    namespace,
    policies: [{ name: 'note', contentTypes: ['text/plain'] }],
    auth: { required: true, resolveSession: async () => owner },
    ...options,
  });
  const importNote = (principalId = owner.principalId) => {
    objects.set(importInput.storageKey, bytes);
    return fileFn.services.files.importObject({ ...importInput, principalId });
  };
  return { database, fileFn, importNote };
}

function fileWhere(fileId: string) {
  return [{ field: 'fileId', operator: 'eq' as const, value: fileId }];
}

type Row = Record<string, unknown> & { generationId?: string | null };

function storedFile(database: ReturnType<typeof memoryAdapter>, fileId: string) {
  return database.findOne<Row>({ model: 'files', where: fileWhere(fileId), namespace });
}

function storedVersions(database: ReturnType<typeof memoryAdapter>, fileId: string) {
  return database.findMany<Row>({ model: 'fileVersions', where: fileWhere(fileId), namespace });
}

async function stageUpload(fileFn: ReturnType<typeof createFileFn>, fileId?: string) {
  const { policy, fileName, size, mimeType } = importInput;
  const { uploadSessionId } = await fileFn.createUploadSession({ policy, fileName, size, mimeType, fileId }, owner);
  const part = await fileFn.services.uploads.uploadPartBytes(uploadSessionId, 1, bytes, size, owner);
  await fileFn.completeUploadPart({ uploadSessionId, partNumber: 1, etag: part.etag, size: part.size }, owner);
  return () => fileFn.completeUploadSession({ uploadSessionId }, owner);
}

describe('stored file generations', () => {
  it.each([owner.principalId, 'another-owner'])('gives a re-import by %s a new mark and preserves its IDs', async (principalId) => {
    const { database, fileFn, importNote } = setup();
    const first = await importNote();
    const { fileId } = first.file;
    const original = await storedFile(database, fileId);
    expect(original?.generationId).toMatch(/^gen_[a-z0-9]+$/);
    expect(await storedVersions(database, fileId)).toMatchObject([{ generationId: original?.generationId }]);

    await fileFn.services.files.deleteFile(fileId, owner);
    const second = await importNote(principalId);
    const replacement = await storedFile(database, fileId);
    expect(second.file).toMatchObject({ fileId, createdAt: first.file.createdAt, ownerId: principalId });
    expect(second.version.versionId).toBe(first.version.versionId);
    expect(replacement?.generationId).toMatch(/^gen_[a-z0-9]+$/);
    expect(replacement?.generationId).not.toBe(original?.generationId);
    expect(await storedVersions(database, fileId)).toMatchObject([{ generationId: replacement?.generationId }]);
  });

  it('keeps the file mark when an interrupted import is resumed', async () => {
    const { database, importNote } = setup();
    const create = database.create.bind(database);
    const insert = vi.spyOn(database, 'create').mockImplementation(async (params) => {
      if (params.model === 'fileVersions') throw new Error('test insert interrupted');
      return create(params);
    });
    await expect(importNote()).rejects.toThrow('test insert interrupted');
    const [unfinished] = await database.findMany<Row>({ model: 'files', where: [], namespace });
    expect(unfinished.generationId).toMatch(/^gen_[a-z0-9]+$/);
    insert.mockRestore();

    const { file: { fileId } } = await importNote();
    expect(await storedFile(database, fileId)).toMatchObject({ generationId: unfinished.generationId });
    expect(await storedVersions(database, fileId)).toMatchObject([{ generationId: unfinished.generationId }]);
  });

  it('publishes successive uploads with the file mark', async () => {
    const { database, fileFn } = setup();
    const { fileId, versionId } = await (await stageUpload(fileFn))();
    const file = await storedFile(database, fileId);
    expect(file?.generationId).toMatch(/^gen_[a-z0-9]+$/);
    const next = await (await stageUpload(fileFn, fileId))();

    expect(await storedFile(database, fileId)).toMatchObject({ currentVersionId: next.versionId, generationId: file?.generationId });
    expect(await storedVersions(database, fileId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ versionId, generationId: file?.generationId }),
      expect.objectContaining({ versionId: next.versionId, generationId: file?.generationId }),
    ]));
  });

  it('does not attach a version that was in flight when the file was replaced under the same IDs', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId }, version: { versionId } } = await importNote();
    const finish = await stageUpload(fileFn, fileId);
    const original = (await storedFile(database, fileId))!;
    const replacement = { ...original, generationId: generateFileGenerationId() };
    const [importedVersion] = await storedVersions(database, fileId);
    const create = database.create.bind(database);
    const insert = vi.spyOn(database, 'create').mockImplementationOnce(async (params) => {
      expect(params.model).toBe('fileVersions');
      expect(params.data.generationId).toBe(original.generationId);
      // Model a separate database writer re-importing while this insert is in flight.
      await database.delete({ model: 'fileVersions', where: fileWhere(fileId), namespace });
      await database.delete({ model: 'files', where: fileWhere(fileId), namespace });
      await create({ model: 'files', data: replacement, namespace });
      await create({ model: 'fileVersions', data: { ...importedVersion, generationId: replacement.generationId }, namespace });
      return create(params);
    });

    await expect(finish()).rejects.toMatchObject({ status: 403 });
    expect(insert).toHaveBeenCalledOnce();
    expect(await storedFile(database, fileId)).toMatchObject({ generationId: replacement.generationId, currentVersionId: versionId });
    expect(await storedVersions(database, fileId)).toMatchObject([{ versionId, generationId: replacement.generationId }]);
  });

  it('reads unstamped rows and marks the file at the next upload', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId }, version: { versionId } } = await importNote();
    for (const model of ['files', 'fileVersions']) {
      await database.update({ model, where: fileWhere(fileId), data: { generationId: null }, namespace });
    }
    expect(await fileFn.getFile({ fileId }, owner)).toMatchObject({ currentVersionId: versionId });

    const next = await (await stageUpload(fileFn, fileId))();
    const legacy = await storedFile(database, fileId);
    expect(legacy?.generationId).toMatch(/^gen_legacy_[a-z0-9]+$/);
    expect(await storedVersions(database, fileId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ versionId, generationId: null }),
      expect.objectContaining({ versionId: next.versionId, generationId: legacy?.generationId }),
    ]));
  });

  it('keeps the mark out of service results, HTTP, events, logs and processor input', async () => {
    const log = vi.fn();
    const process = vi.fn(async () => ({ success: true, artifacts: [] }));
    const { database, fileFn, importNote } = setup({
      observability: { logger: { info: log, warn: log, error: log, debug: log } },
      processing: { enabled: true, processors: [{ name: 'test-reader', supportedMimeTypes: ['text/plain'], process }] },
    });
    const uploaded = vi.fn();
    fileFn.events.on('file:uploaded', uploaded);
    const imported = await importNote();
    const { fileId } = imported.file;
    const settled = nextProcessingSettled(fileFn.events);
    const completed = await (await stageUpload(fileFn, fileId))();
    await settled;

    const response = await fileFn.router.handle(new Request(`https://test.invalid/${fileId}`));
    expect(response?.status).toBe(200);
    const output = [
      imported, completed, await response!.json(),
      await fileFn.services.files.listFiles(owner),
      await fileFn.services.files.getVersion(fileId, completed.versionId, owner),
      await fileFn.services.files.listVersions(fileId, owner),
      await fileFn.services.processing.getReadableVersionForFile(fileId, owner),
      uploaded.mock.calls, log.mock.calls, process.mock.calls,
    ];
    expect(uploaded).toHaveBeenCalledOnce();
    expect(process).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(output)).not.toContain('generationId');
    expect(JSON.stringify(output)).not.toContain((await storedFile(database, fileId))!.generationId);
  });
});
