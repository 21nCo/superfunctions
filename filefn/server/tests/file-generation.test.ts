import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../client/src/__tests__/helpers/queue-tabs.js';
import { createEventEmitter } from '../src/events.js';
import { generateFileFnId, generateFileGenerationId } from '../src/ids.js';
import { createFileFn, type FileFnConfig } from '../src/index.js';
import { createPolicyRegistry } from '../src/policies.js';
import { createUploadSessionService, type CompletionPublication, type UploadSession } from '../src/upload-sessions/service.js';
import { createProcessingJobHandler } from '../src/processing/job-handler.js';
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

function setup(options: Partial<FileFnConfig> = {}, create = createFileFn) {
  const database = memoryAdapter();
  const { storage, objects } = createInspectableMemoryStorage();
  const fileFn = create({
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
  return { database, fileFn, importNote, objects };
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

function pendingPublication(versionId: string, fields: Partial<CompletionPublication> = {}): CompletionPublication {
  return {
    versionId, storageKey: 'uploads/test-version', checksumSha256Base64: null, baseVersionId: null, unusedKeys: [], ...fields,
  };
}

async function stageUpload(fileFn: ReturnType<typeof createFileFn>, fileId?: string) {
  const { policy, fileName, size, mimeType } = importInput;
  const { uploadSessionId } = await fileFn.createUploadSession({ policy, fileName, size, mimeType, fileId }, owner);
  const part = await fileFn.services.uploads.uploadPartBytes(uploadSessionId, 1, bytes, size, owner);
  await fileFn.completeUploadPart({ uploadSessionId, partNumber: 1, etag: part.etag, size: part.size }, owner);
  return () => fileFn.completeUploadSession({ uploadSessionId }, owner);
}

/** A staged keyed upload whose key is stored where a 0.8 server put it. */
async function stageKeyedUpload(
  database: ReturnType<typeof memoryAdapter>, fileFn: ReturnType<typeof createFileFn>, fileId: string,
) {
  const { policy, fileName, size, mimeType } = importInput;
  const init = () => fileFn.createUploadSession({ policy, fileName, size, mimeType, fileId, idempotencyKey: 'test-replay' }, owner);
  const { uploadSessionId } = await init();
  const part = await fileFn.services.uploads.uploadPartBytes(uploadSessionId, 1, bytes, size, owner);
  await fileFn.completeUploadPart({ uploadSessionId, partNumber: 1, etag: part.etag, size: part.size }, owner);
  const sessionWhere = [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }];
  const session = await database.findOne<UploadSession>({ model: 'uploadSessions', where: sessionWhere, namespace });
  await database.update({
    model: 'uploadSessions', where: sessionWhere, namespace,
    data: { idempotencyKey: session!.scopedIdempotencyKey, scopedIdempotencyKey: null },
  });
  return { init, finish: () => fileFn.completeUploadSession({ uploadSessionId }, owner), sessionWhere };
}

async function reserveUploadBeforeInsert() {
  const { storage, objects } = createInspectableMemoryStorage();
  const { database, fileFn } = setup({ storage });
  const fileId = generateFileFnId('file');
  const finish = await stageUpload(fileFn, fileId);
  const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
  const publication = pendingPublication(session.completionVersionId!, {
    storageKey: session.storageKey, createdGenerationId: generateFileGenerationId(),
  });
  // Model a worker that finalized the object and saved its reservation, then
  // stopped before attempting the files insert.
  objects.set(session.storageKey, bytes);
  await database.update({
    model: 'uploadSessions', where: fileWhere(fileId), namespace,
    data: { status: 'publishing', completionPublication: publication },
  });
  return { database, fileFn, fileId, finish, objects, publication };
}

async function stageLegacyReplacement(
  database: ReturnType<typeof memoryAdapter>,
  fileFn: ReturnType<typeof createFileFn>,
  fileId: string,
  baseVersionId: string,
  baseMark: 'null' | 'missing' = 'null',
) {
  const finish = await stageUpload(fileFn, fileId);
  const session = (await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace }))[0];
  const versionId = session.completionVersionId!;
  const publication = pendingPublication(versionId, { baseVersionId, storageKey: session.storageKey });
  if (baseMark === 'null') publication.baseGenerationId = null;
  await database.update({
    model: 'uploadSessions', where: fileWhere(fileId), namespace,
    data: { status: 'publishing', completionPublication: publication },
  });
  return { finish, versionId, storageKey: session.storageKey };
}

async function clearMarks(database: ReturnType<typeof memoryAdapter>, fileId: string) {
  for (const model of ['files', 'fileVersions']) {
    await database.update({ model, where: fileWhere(fileId), data: { generationId: null }, namespace });
  }
}

async function expectListed(fileFn: ReturnType<typeof createFileFn>, fileId: string, versionIds: string[]) {
  const { versions } = await fileFn.services.files.listVersions(fileId, owner);
  expect(versions.map((version) => version.versionId)).toEqual(versionIds);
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

  it('returns the existing import if an older worker finished its current version without a mark', async () => {
    const { database, importNote } = setup();
    const first = await importNote();
    await database.update({
      model: 'fileVersions', where: fileWhere(first.file.fileId), data: { generationId: null }, namespace,
    });

    await expect(importNote()).resolves.toMatchObject({ file: first.file, version: first.version, created: false });
    await expect(importNote('another-owner')).rejects.toMatchObject({ status: 409 });
  });

  it.each(['insert', 'lost response', 'rerun'])('keeps a resumed import version readable after a concurrent legacy file stamp (%s)', async (path) => {
    const { database, fileFn, importNote } = setup();
    const create = database.create.bind(database);
    // Stop before the version write, leaving the file as an older worker did.
    const interrupted = vi.spyOn(database, 'create').mockImplementation(async (params) => {
      if (params.model === 'fileVersions') throw new Error('test old import stopped');
      if (params.model === 'files') return create({ ...params, data: { ...params.data, generationId: null } });
      return create(params);
    });
    await expect(importNote()).rejects.toThrow('test old import stopped');
    interrupted.mockRestore();
    const [legacy] = await database.findMany<{ fileId: string }>({ model: 'files', where: [], namespace });
    const generationId = generateFileGenerationId(true);
    const stamp = () => database.update({
      model: 'files', where: fileWhere(legacy.fileId), data: { generationId }, namespace,
    });
    if (path === 'rerun') {
      await importNote();
      await stamp();
    } else {
      vi.spyOn(database, 'create').mockImplementationOnce(async (params) => {
        expect(params.model).toBe('fileVersions');
        await stamp();
        const inserted = await create(params);
        if (path === 'lost response') throw new Error('test lost version insert response');
        return inserted;
      });
    }

    await expect(importNote()).resolves.toMatchObject({ created: path !== 'rerun' });
    const [version] = await storedVersions(database, legacy.fileId);
    expect(version.generationId).toBeNull();
    await expectListed(fileFn, legacy.fileId, [version.versionId as string]);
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
    await clearMarks(database, fileId);
    expect(await fileFn.getFile({ fileId }, owner)).toMatchObject({ currentVersionId: versionId });

    const next = await (await stageUpload(fileFn, fileId))();
    const legacy = await storedFile(database, fileId);
    expect(legacy?.generationId).toMatch(/^gen_legacy_[a-z0-9]+$/);
    expect(await storedVersions(database, fileId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ versionId, generationId: null }),
      expect.objectContaining({ versionId: next.versionId, generationId: legacy?.generationId }),
    ]));
    await expectListed(fileFn, fileId, [next.versionId, versionId]);
  });

  it('binds a replacement at init even if the session insert is still pending when the file is remade', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId } } = await importNote();
    let reachedInsert!: () => void;
    let resumeInsert!: () => void;
    const reached = new Promise<void>((resolve) => { reachedInsert = resolve; });
    const resume = new Promise<void>((resolve) => { resumeInsert = resolve; });
    const create = database.create.bind(database);
    const insert = vi.spyOn(database, 'create').mockImplementationOnce(async (params) => {
      reachedInsert();
      await resume;
      return create(params);
    });

    const staged = stageUpload(fileFn, fileId);
    await reached;
    try {
      await fileFn.services.files.deleteFile(fileId, owner);
      await importNote();
    } finally {
      resumeInsert();
    }
    const finish = await staged;
    expect(insert.mock.calls[0][0].model).toBe('uploadSessions');
    const replacement = await storedFile(database, fileId);
    await expect(finish()).rejects.toMatchObject({ status: 403 });
    expect(await storedFile(database, fileId)).toEqual(replacement);
    expect(await storedVersions(database, fileId)).toHaveLength(1);
  });

  it('refuses to finish a new-file publication when its partially published file was remade', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId } } = await importNote();
    await fileFn.services.files.deleteFile(fileId, owner);
    const finish = await stageUpload(fileFn, fileId);
    const create = database.create.bind(database);
    const insert = vi.spyOn(database, 'create').mockImplementation(async (params) => {
      if (params.model === 'fileVersions') throw new Error('test interrupted publication');
      return create(params);
    });
    await expect(finish()).rejects.toThrow('test interrupted publication');
    const unfinished = (await storedFile(database, fileId))!;
    expect(unfinished.generationId).toMatch(/^gen_/);
    insert.mockRestore();

    // Model a writer outside this service removing the incomplete row.
    await database.delete({ model: 'files', where: fileWhere(fileId), namespace });
    const replacement = await importNote();
    const current = (await storedFile(database, fileId))!;
    expect(current.generationId).not.toBe(unfinished.generationId);
    await expect(finish()).rejects.toMatchObject({ status: 403 });
    expect(await storedFile(database, fileId)).toEqual(current);
    expect(await storedVersions(database, fileId)).toMatchObject([{ versionId: replacement.version.versionId }]);
  });

  it('retries a reservation that never inserted a file and joins the authorized winner', async () => {
    const { database, fileFn, fileId, finish, objects, publication } = await reserveUploadBeforeInsert();
    const winner = await (await stageUpload(fileFn, fileId))();
    const file = await storedFile(database, fileId);
    expect(file?.generationId).not.toBe(publication.createdGenerationId);

    await expect(finish()).resolves.toMatchObject({ fileId, versionId: publication.versionId });
    expect(await storedVersions(database, fileId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ versionId: winner.versionId, generationId: file?.generationId }),
      expect.objectContaining({ versionId: publication.versionId, generationId: file?.generationId }),
    ]));
    expect(Array.from(objects.get(publication.storageKey) ?? [])).toEqual(Array.from(bytes));
  });

  it.each([false, true])('joins the authorized winner after an atomic first insert rolls back (inserted: %s)', async (inserted) => {
    const { database, fileFn, fileId, finish, publication } = await reserveUploadBeforeInsert();
    database.capabilities.schema.constraints = true;
    const transaction = database.transaction.bind(database);
    const interrupt = vi.spyOn(database, 'transaction').mockImplementationOnce((callback) => transaction((tx) => callback({
      ...tx,
      async create(params) {
        if (inserted) await tx.create(params);
        throw new Error('test interrupted atomic file creation');
      },
    })));

    await expect(finish()).rejects.toThrow('test interrupted atomic file creation');
    interrupt.mockRestore();
    expect(await storedFile(database, fileId)).toBeNull();
    const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
    expect(session.completionPublication).toEqual(publication);

    await (await stageUpload(fileFn, fileId))();
    const winner = await storedFile(database, fileId);
    await expect(finish()).resolves.toMatchObject({ fileId, versionId: publication.versionId });
    expect(await storedVersions(database, fileId)).toContainEqual(expect.objectContaining({
      versionId: publication.versionId, generationId: winner?.generationId,
    }));
  });

  it('joins the authorized winner after a definite first insert rejection without a transaction', async () => {
    const { database, fileFn, fileId, finish, publication } = await reserveUploadBeforeInsert();
    const rejection = Object.assign(new Error('test first file insert rejected'), { code: 'ADAPTER_DUPLICATE_KEY' });
    const insert = vi.spyOn(database, 'create').mockRejectedValueOnce(rejection);
    await expect(finish()).rejects.toThrow(rejection.message);
    insert.mockRestore();

    await (await stageUpload(fileFn, fileId))();
    const winner = await storedFile(database, fileId);
    await expect(finish()).resolves.toMatchObject({ fileId, versionId: publication.versionId });
    expect(await storedVersions(database, fileId)).toContainEqual(expect.objectContaining({
      versionId: publication.versionId, generationId: winner?.generationId,
    }));
  });

  it.each([false, true])('creates a file when the driver refuses to start a transaction (retry: %s)', async (retry) => {
    const context = retry ? await reserveUploadBeforeInsert() : setup();
    const { database, fileFn } = context;
    const finish = 'finish' in context ? context.finish : await stageUpload(fileFn);
    database.capabilities.schema.constraints = true;
    expect(database.capabilities.transactions.supported).toBe(true);
    const transaction = vi.spyOn(database, 'transaction').mockRejectedValue(new Error('test driver refused to start'));

    const result = await finish();
    expect(transaction).toHaveBeenCalledOnce();
    const file = await storedFile(database, result.fileId);
    expect(file?.generationId).toMatch(/^gen_/);
    expect(await storedVersions(database, result.fileId)).toMatchObject([{ generationId: file?.generationId }]);
  });

  it('keeps the insert fence when a committed file disappears before the failed insert is read back', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId } } = await importNote();
    await fileFn.services.files.deleteFile(fileId, owner);
    const finish = await stageUpload(fileFn, fileId);
    const create = database.create.bind(database);
    const interrupt = vi.spyOn(database, 'create').mockImplementationOnce(async (params) => {
      expect(params.model).toBe('files');
      await create(params);
      await database.delete({ model: 'files', where: fileWhere(fileId), namespace });
      throw new Error('test lost file insert response');
    });

    await expect(finish()).rejects.toThrow('test lost file insert response');
    interrupt.mockRestore();
    const replacement = await importNote();
    const current = await storedFile(database, fileId);
    await expect(finish()).rejects.toMatchObject({ status: 403 });
    expect(await storedFile(database, fileId)).toEqual(current);
    expect(await storedVersions(database, fileId)).toMatchObject([{ versionId: replacement.version.versionId }]);
  });

  it('refuses a remade file after the first insert landed without a journal confirmation', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId } } = await importNote();
    await fileFn.services.files.deleteFile(fileId, owner);
    const finish = await stageUpload(fileFn, fileId);
    const update = database.update.bind(database);
    const confirmation = vi.spyOn(database, 'update').mockImplementation(async (params) => {
      const publication = params.data.completionPublication as CompletionPublication | undefined;
      if (params.model === 'uploadSessions' && publication?.fileCreationConfirmed) {
        throw new Error('test interrupted insert confirmation');
      }
      return update(params);
    });

    await expect(finish()).rejects.toThrow('test interrupted insert confirmation');
    const unfinished = await storedFile(database, fileId);
    expect(unfinished?.generationId).toMatch(/^gen_/);
    confirmation.mockRestore();

    await database.delete({ model: 'files', where: fileWhere(fileId), namespace });
    const replacement = await importNote();
    const current = await storedFile(database, fileId);
    expect(current?.generationId).not.toBe(unfinished?.generationId);
    await expect(finish()).rejects.toMatchObject({ status: 403 });
    expect(await storedFile(database, fileId)).toEqual(current);
    expect(await storedVersions(database, fileId)).toMatchObject([{ versionId: replacement.version.versionId }]);
  });

  it('uses a fresh mark after an ambiguous insert and sweeps rows from both attempts after deletion', async () => {
    const { database, fileFn, fileId, finish } = await reserveUploadBeforeInsert();
    const create = database.create.bind(database);
    let lateFile: Record<string, unknown> | undefined;
    vi.spyOn(database, 'create').mockImplementationOnce(async (params) => {
      expect(params.model).toBe('files');
      lateFile = params.data;
      await create(params);
      await database.delete({ model: 'files', where: fileWhere(fileId), namespace });
      throw new Error('test lost file insert response');
    });
    await expect(finish()).rejects.toThrow('test lost file insert response');

    const { versionId } = await finish();
    const recreated = await storedFile(database, fileId);
    expect(recreated?.generationId).toMatch(/^gen_/);
    expect(recreated?.generationId).not.toBe(lateFile?.generationId);
    expect(await storedVersions(database, fileId)).toMatchObject([{ versionId, generationId: recreated?.generationId }]);

    await fileFn.services.files.deleteFile(fileId, owner);
    await create({ model: 'files', data: lateFile!, namespace });
    await fileFn.services.uploads.cleanupExpiredSessions();
    expect(await storedFile(database, fileId)).toBeNull();
  });

  it('finishes overlapping completions when the first insert wins after the retry reserves a new mark', async () => {
    const { storage, objects } = createInspectableMemoryStorage();
    const database = memoryAdapter();
    database.capabilities.schema.constraints = true;
    database.capabilities.transactions.supported = false;
    const retryDatabase = { ...database };
    const { fileFn } = setup({ database, storage });
    // A separate worker has its own process-local session serializer.
    vi.resetModules();
    const { createFileFn: createRetryFileFn } = await import('../src/index.js');
    const { fileFn: retryWorker } = setup({ database: retryDatabase, storage }, createRetryFileFn);
    const fileId = generateFileFnId('file');
    const finish = await stageUpload(fileFn, fileId);
    const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
    const { uploadSessionId, completionVersionId: versionId } = session;
    const firstInsert = deferred<string>();
    const retryInsert = deferred<string>();
    const allowFirstInsert = deferred<void>();
    const firstInserted = deferred<void>();
    const create = database.create.bind(database);
    vi.spyOn(database, 'create').mockImplementationOnce(async (params) => {
      expect(params.model).toBe('files');
      firstInsert.resolve(params.data.generationId as string);
      await allowFirstInsert.promise;
      const row = await create(params);
      firstInserted.resolve();
      return row;
    });
    vi.spyOn(retryDatabase, 'create').mockImplementationOnce(async (params) => {
      expect(params.model).toBe('files');
      retryInsert.resolve(params.data.generationId as string);
      await firstInserted.promise;
      throw Object.assign(new Error('test overlapping file insert rejected'), { code: 'ADAPTER_DUPLICATE_KEY' });
    });

    const first = finish();
    const generationId = await Promise.race([firstInsert.promise, first.then(() => { throw new Error('Expected first insert'); })]);
    const retry = retryWorker.completeUploadSession({ uploadSessionId }, owner);
    const completions = Promise.allSettled([first, retry]);
    let retryGenerationId: string;
    try {
      retryGenerationId = await Promise.race([retryInsert.promise, retry.then(() => { throw new Error('Expected retry insert'); })]);
    } finally {
      allowFirstInsert.resolve();
      await completions;
    }

    expect(retryGenerationId).not.toBe(generationId);
    const result = { uploadSessionId, fileId, versionId };
    expect(await completions).toEqual([
      { status: 'fulfilled', value: result },
      { status: 'fulfilled', value: result },
    ]);
    expect(await storedFile(database, fileId)).toMatchObject({ generationId, currentVersionId: versionId });
    const [version] = await storedVersions(database, fileId);
    expect(version).toMatchObject({ versionId, generationId });
    expect(Array.from(objects.get(version.storageKey as string) ?? [])).toEqual(Array.from(bytes));
    const [completed] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
    expect(completed.completionPublication).toMatchObject({ createdGenerationId: generationId });
    expect(completed.completionPublication?.priorCreationGenerationIds).toContain(retryGenerationId);
  });

  it.each([null, 'another-mark'])('sweeps a late file from a deleted publication without touching another generation (%s)', async (generationId) => {
    const { database, fileFn } = setup();
    const { fileId } = await (await stageUpload(fileFn))();
    const { id: _id, ...file } = (await storedFile(database, fileId))!;
    await fileFn.services.files.deleteFile(fileId, owner);
    // An earlier worker's files insert can arrive after the delete.
    await database.create({ model: 'files', namespace, data: { ...file, generationId } });

    await fileFn.services.uploads.cleanupExpiredSessions();

    if (generationId === null) {
      expect(await storedFile(database, fileId)).toBeNull();
    } else {
      expect(await storedFile(database, fileId)).toMatchObject({ generationId });
    }
  });

  it.each([null, 'another-mark'])('sweeps a late first insert from a refused publication (%s)', async (generationId) => {
    const { database, fileFn, fileId, publication } = await reserveUploadBeforeInsert();
    await database.update({
      model: 'uploadSessions', where: fileWhere(fileId), namespace,
      data: { status: 'refused', expiresAt: '2026-01-01T00:00:00Z' },
    });
    await database.create({
      model: 'files', namespace,
      data: { fileId, currentVersionId: publication.versionId, originVersionId: publication.versionId, generationId },
    });

    await fileFn.services.uploads.cleanupExpiredSessions();
    expect(await storedFile(database, fileId)).toEqual(
      generationId === null ? null : expect.objectContaining({ generationId }),
    );
  });

  it.each([
    ['null', 'fresh'], ['missing', 'fresh'], ['null', 'unmarked'], ['missing', 'unmarked'],
  ] as const)('refuses an unfinished replacement with a %s base mark and keeps the original file (%s)', async (baseMark, fileMark) => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId }, version } = await importNote();
    const { finish } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId, baseMark);
    if (fileMark === 'unmarked') await clearMarks(database, fileId);
    const original = await storedFile(database, fileId);

    await expect(finish()).rejects.toMatchObject({ status: 403 });
    expect(await storedFile(database, fileId)).toEqual(original);
    await expectListed(fileFn, fileId, [version.versionId]);
  });

  it('refuses an upload that an older server began for an existing file before publishing it', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId }, version } = await importNote();
    const finish = await stageUpload(fileFn, fileId);
    await database.update({
      model: 'uploadSessions', where: fileWhere(fileId), namespace, data: { completionPublication: null },
    });

    await expect(finish()).rejects.toMatchObject({ status: 403 });
    await expectListed(fileFn, fileId, [version.versionId]);
    await expect((await stageUpload(fileFn, fileId))()).resolves.toMatchObject({ fileId });
  });

  it('replays the keyed session of an older server and still refuses its replacement', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId }, version } = await importNote();
    const { init, finish, sessionWhere } = await stageKeyedUpload(database, fileFn, fileId);
    await database.update({ model: 'uploadSessions', where: sessionWhere, namespace, data: { completionPublication: null } });

    expect(await init()).toMatchObject({ uploadSessionId: sessionWhere[0].value, status: 'in_progress' });
    await expect(finish()).rejects.toMatchObject({ status: 403 });
    expect(await init()).toMatchObject({ status: 'aborted' });
    await expectListed(fileFn, fileId, [version.versionId]);
  });

  it('keeps the publication record when the sweep clears the key of an older server', async () => {
    const { database, fileFn } = setup();
    const { finish, sessionWhere } = await stageKeyedUpload(database, fileFn, generateFileFnId('file'));
    await finish();
    await database.update({ model: 'uploadSessions', where: sessionWhere, namespace, data: { expiresAt: '2026-01-01T00:00:00Z' } });
    const read = () => database.findOne<UploadSession>({ model: 'uploadSessions', where: sessionWhere, namespace });
    const before = await read();
    expect(before?.idempotencyKey).toMatch(/^idem_/);

    await fileFn.services.uploads.cleanupExpiredSessions();
    expect(await read()).toEqual({ ...before, idempotencyKey: null, idempotencyPayloadHash: null });
  });

  it.each(['null', 'missing'] as const)('hides a refused replacement with a %s base mark from a file imported again by another owner', async (baseMark) => {
    const { database, fileFn, importNote } = setup({
      authorizer: { canRead: async () => true, canWrite: async () => true, canDelete: async () => true },
      listCursorKey: 'test-list-cursor-key-for-file-marks',
    });
    const { file: { fileId }, version } = await importNote();
    const { finish, versionId, storageKey } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId, baseMark);
    // The older server's rows go and come back without its journal knowing.
    await database.delete({ model: 'fileVersions', where: fileWhere(fileId), namespace });
    await database.delete({ model: 'files', where: fileWhere(fileId), namespace });
    await importNote('another-owner');
    const recreated = await storedFile(database, fileId);
    await database.create({
      model: 'fileVersions', namespace,
      data: { fileId, versionId, storageKey, mimeType: 'text/plain', size: bytes.length, createdAt: importInput.createdAt, generationId: null },
    });

    await expect(finish()).rejects.toMatchObject({ status: 403 });
    expect(await storedFile(database, fileId)).toEqual(recreated);
    const { files, shares, processing } = fileFn.services;
    await expectListed(fileFn, fileId, [version.versionId]);
    expect((await files.listVersions(fileId, owner, { limit: 1 })).versions).toMatchObject([{ versionId: version.versionId }]);
    for (const read of [
      () => files.getFile(fileId, owner, versionId),
      () => files.getVersion(fileId, versionId, owner),
      () => files.getDownloadUrl(fileId, versionId, owner),
      () => files.getDownloadStream(fileId, versionId, owner),
      () => files.getRenderDescriptor(fileId, { intent: 'download', versionId }, owner),
      () => processing.getReadableVersionForFile(fileId, owner, versionId),
      () => shares.createShareLink({ fileId, versionId }, { ...owner, principalId: 'another-owner' }),
    ]) await expect(read()).rejects.toMatchObject({ status: 404 });
    await expect(files.getDownloadStream(fileId, undefined, owner)).resolves.toMatchObject({ size: bytes.length });
  });

  it.each([
    ['null', 'fresh'], ['missing', 'fresh'], ['null', 'unmarked'], ['missing', 'unmarked'],
  ] as const)('finishes a replacement with a %s base mark when its version is already current (%s)', async (baseMark, fileMark) => {
    const { database, fileFn, importNote, objects } = setup();
    const { file: { fileId }, version } = await importNote();
    const { finish, versionId, storageKey } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId, baseMark);
    if (fileMark === 'unmarked') await clearMarks(database, fileId);
    objects.set(storageKey, bytes);
    await database.create({ model: 'fileVersions', namespace, data: { fileId, versionId, storageKey, generationId: null } });
    await database.update({ model: 'files', where: fileWhere(fileId), namespace, data: { currentVersionId: versionId } });

    await expect(finish()).resolves.toMatchObject({ fileId, versionId });
    const file = await storedFile(database, fileId);
    expect(file).toMatchObject({
      currentVersionId: versionId,
      generationId: expect.stringMatching(fileMark === 'unmarked' ? /^gen_legacy_/ : /^gen_(?!legacy_)/),
    });
    expect(await storedVersions(database, fileId)).toContainEqual(expect.objectContaining({ versionId, generationId: file?.generationId }));
    expect(objects.get(storageKey)).toEqual(bytes);
  });

  it('keeps a version an older server published without a mark in the history of its file', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId }, version } = await importNote();
    const older = await (await stageUpload(fileFn, fileId))();
    await database.update({
      model: 'fileVersions', namespace, data: { generationId: null },
      where: [{ field: 'versionId', operator: 'eq', value: older.versionId }],
    });

    const next = await (await stageUpload(fileFn, fileId))();
    const { versions } = await fileFn.services.files.listVersions(fileId, owner);
    expect(versions.map(({ versionId }) => versionId).sort()).toEqual([version.versionId, older.versionId, next.versionId].sort());
  });

  it('confirms a replayed upload only while its version belongs to the file', async () => {
    const { database, fileFn } = setup();
    const fileId = generateFileFnId('file');
    const { init, finish } = await stageKeyedUpload(database, fileFn, fileId);
    await finish();
    expect(await init()).toMatchObject({ versionConfirmed: true });

    await database.update({
      model: 'fileVersions', where: fileWhere(fileId), namespace, data: { generationId: generateFileGenerationId() },
    });
    expect(await init()).not.toMatchObject({ versionConfirmed: true });
  });

  it('refuses a replacement on a store that takes no plain null in a JSON column', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId } } = await importNote();
    const finish = await stageUpload(fileFn, fileId);
    await database.update({
      model: 'files', where: fileWhere(fileId), namespace, data: { generationId: generateFileGenerationId() },
    });
    const update = database.update.bind(database);
    vi.spyOn(database, 'update').mockImplementation(async (params) => {
      if (params.data.completionPublication === null) throw new Error('test JSON column rejects null');
      return update(params);
    });
    await expect(finish()).rejects.toMatchObject({ status: 403 });
  });

  it.each(['no file id', 'a new file id', 'a file id from an older server'])('finishes a first upload with %s', async (kind) => {
    const { database, fileFn } = setup();
    const requestedFileId = kind === 'no file id' ? undefined : generateFileFnId('file');
    const finish = await stageUpload(fileFn, requestedFileId);
    if (kind === 'a file id from an older server') {
      await database.update({
        model: 'uploadSessions', where: fileWhere(requestedFileId!), namespace, data: { completionPublication: null },
      });
    }
    const { fileId, versionId } = await finish();
    const file = await storedFile(database, fileId);
    expect(file).toMatchObject({ currentVersionId: versionId, generationId: expect.stringMatching(/^gen_(?!legacy_)/) });
    expect(await storedVersions(database, fileId)).toMatchObject([{ versionId, generationId: file?.generationId }]);
  });

  it.each(['no file', 'a new file', 'the new version insert'])('replaces a late import version that landed before %s', async (moment) => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId }, version: { versionId } } = await importNote();
    const [{ id: _id, ...late }] = await storedVersions(database, fileId);
    await fileFn.services.files.deleteFile(fileId, owner);
    const insertLate = () => create({ model: 'fileVersions', data: { ...late, size: 1 }, namespace });
    const create = database.create.bind(database);
    if (moment === 'no file') await insertLate();
    else {
      vi.spyOn(database, 'create').mockImplementation(async (params) => {
        if (moment === 'a new file' && params.model === 'files') {
          const file = await create(params);
          await insertLate();
          return file;
        }
        if (moment === 'the new version insert' && params.model === 'fileVersions') {
          await insertLate();
          throw Object.assign(new Error('test duplicate version'), { code: 'ADAPTER_DUPLICATE_KEY' });
        }
        return create(params);
      });
    }

    const next = await importNote('another-owner');
    expect(next).toMatchObject({ created: true, file: { fileId, ownerId: 'another-owner' }, version: { versionId, size: bytes.length } });
    const file = await storedFile(database, fileId);
    expect(file?.generationId).not.toBe(late.generationId);
    expect(await storedVersions(database, fileId)).toMatchObject([{ versionId, generationId: file?.generationId, size: bytes.length }]);
    const download = await fileFn.services.files.getDownloadStream(fileId, versionId, { ...owner, principalId: 'another-owner' });
    expect(Buffer.from(await new Response(download.stream).arrayBuffer())).toEqual(bytes);
  });

  it('never replaces an import version whose mark fits its file', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId } } = await importNote();
    await (await stageUpload(fileFn, fileId))();
    const versions = await storedVersions(database, fileId);

    await expect(importNote()).resolves.toMatchObject({ created: false });
    await expect(importNote('another-owner')).rejects.toMatchObject({ status: 409 });
    expect(await storedVersions(database, fileId)).toEqual(versions);
  });

  it.each(['retry', 'sweep', 'already refused'])('keeps a superseded older-worker replacement and its bytes (%s)', async (path) => {
    const { database, fileFn, importNote, objects } = setup();
    objects.set(importInput.storageKey, bytes);
    const { file: { fileId }, version } = await importNote();
    const { finish, versionId, storageKey } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId);
    objects.set(storageKey, bytes);
    const fields = { model: 'files', where: fileWhere(fileId), namespace };
    await database.create({
      model: 'fileVersions', namespace, data: { fileId, versionId, storageKey, generationId: null },
    });
    await database.update({ ...fields, data: { currentVersionId: versionId } });
    const later = await (await stageUpload(fileFn, fileId))();
    const pending = await database.findOne<UploadSession>({
      model: 'uploadSessions', namespace,
      where: [{ field: 'completionVersionId', operator: 'eq', value: versionId }],
    });
    await database.update({
      model: 'uploadSessions', namespace,
      where: [{ field: 'uploadSessionId', operator: 'eq', value: pending!.uploadSessionId }],
      data: { expiresAt: '2026-01-01T00:00:00Z', ...(path === 'already refused' ? { status: 'refused' } : {}) },
    });

    if (path === 'retry') {
      await expect(finish()).rejects.toMatchObject({ status: 403 });
      // An older server's sweep deletes the version a refused record names.
      const refused = await database.findOne<UploadSession>({
        model: 'uploadSessions', namespace, where: [{ field: 'completionVersionId', operator: 'eq', value: versionId }],
      });
      expect(refused).toMatchObject({ status: 'refused', completionPublication: { versionId: '', storageKey } });
    }
    await fileFn.services.uploads.cleanupExpiredSessions();
    const file = await storedFile(database, fileId);
    expect(file?.currentVersionId).toBe(later.versionId);
    expect(await storedVersions(database, fileId)).toContainEqual(expect.objectContaining({
      versionId, storageKey, generationId: file?.generationId,
    }));
    expect(objects.get(storageKey)).toEqual(bytes);
  });

  it('stamps a replacement version left by an older worker when the journal binds its generation', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId } } = await importNote();
    const finish = await stageUpload(fileFn, fileId);
    const insert = vi.spyOn(database, 'create').mockRejectedValueOnce(new Error('test version insert interrupted'));
    await expect(finish()).rejects.toThrow('test version insert interrupted');
    insert.mockRestore();

    const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
    const generationId = (await storedFile(database, fileId))!.generationId!;
    const { versionId, storageKey, baseGenerationId } = session.completionPublication!;
    expect(baseGenerationId).toBe(generationId);
    const { id: _id, ...imported } = (await storedVersions(database, fileId))[0];
    await database.create({
      model: 'fileVersions', data: { ...imported, versionId, storageKey, generationId: null }, namespace,
    });

    await expect(finish()).resolves.toMatchObject({ fileId, versionId });
    expect(await storedFile(database, fileId)).toMatchObject({ currentVersionId: versionId, generationId });
    expect(await storedVersions(database, fileId)).toContainEqual(expect.objectContaining({ versionId, generationId }));
  });

  it.each([
    'file only', 'version inserted', 'version moved',
  ])('finishes a reservation when an older worker inserted its unmarked file (%s)', async (phase) => {
    const { database, fileFn, fileId, finish, objects, publication } = await reserveUploadBeforeInsert();
    const { versionId } = publication;
    await database.create({
      model: 'files', namespace,
      data: { fileId, currentVersionId: versionId, originVersionId: versionId, ownerId: owner.principalId, tenantId: owner.tenantId, policy: 'note' },
    });
    if (phase === 'version inserted') {
      await database.create({
        model: 'fileVersions', namespace,
        data: { fileId, versionId, storageKey: publication.storageKey, size: bytes.length },
      });
    }
    const currentVersionId = phase === 'version moved' ? (await (await stageUpload(fileFn, fileId))()).versionId : versionId;

    await expect(finish()).resolves.toMatchObject({ fileId, versionId });
    const file = await storedFile(database, fileId);
    expect(file).toMatchObject({ currentVersionId, generationId: expect.stringMatching(/^gen_legacy_/) });
    expect(await storedVersions(database, fileId)).toContainEqual(expect.objectContaining({ versionId, generationId: file?.generationId }));
    expect(Array.from(objects.get(publication.storageKey) ?? [])).toEqual(Array.from(bytes));
  });

  it('discards a failed replacement stitch even when init recorded its target', async () => {
    const { storage, objects } = createInspectableMemoryStorage();
    const { database, fileFn } = setup({ storage });
    const { fileId } = await (await stageUpload(fileFn))();
    const finish = await stageUpload(fileFn, fileId);
    const sessions = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
    const pending = sessions.find((row) => row.status !== 'completed')!;
    const readStat = storage.statObject.bind(storage);
    let stitched = false;
    const stat = vi.spyOn(storage, 'statObject').mockImplementation(async (input) => {
      if (input.key !== pending.storageKey) return readStat(input);
      stitched = objects.has(input.key);
      throw new Error('test final object stat failed');
    });

    await expect(finish()).rejects.toMatchObject({ code: 'FILEFN_STORAGE_STAT_UNAVAILABLE' });
    expect(stitched).toBe(true);
    expect(objects.has(pending.storageKey)).toBe(false);
    stat.mockRestore();
    await expect(finish()).resolves.toMatchObject({ fileId });
  });

  it('keeps foreground query parameters out of completion errors and allows a retry', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId } } = await importNote();
    const finish = await stageUpload(fileFn, fileId);
    const mark = (await storedFile(database, fileId))!.generationId;
    const queryError = Object.assign(new Error(`test database failure with params: ${mark}`), { params: [mark] });
    vi.spyOn(database, 'create').mockRejectedValueOnce(queryError);

    await expect(finish()).rejects.toEqual(new Error('Upload publication database operation failed'));
    await expect(finish()).resolves.toMatchObject({ fileId });
  });

  it('redacts failed publication errors sent to a standalone upload service logger', async () => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId }, version } = await importNote();
    await stageUpload(fileFn, fileId);
    const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
    const generationId = (await storedFile(database, fileId))!.generationId!;
    await database.update({
      model: 'uploadSessions', where: fileWhere(fileId), namespace,
      data: {
        status: 'publishing',
        expiresAt: '2000-01-01T00:00:00Z',
        completionPublication: pendingPublication(session.completionVersionId!, {
          baseVersionId: version.versionId, baseGenerationId: generationId,
        }),
      },
    });
    const warn = vi.fn();
    const { storage } = createInspectableMemoryStorage();
    const service = createUploadSessionService({
      db: database, storage, policies: createPolicyRegistry([{ name: 'note' }]), events: createEventEmitter(), namespace,
      logger: { warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() },
    });
    vi.spyOn(database, 'create').mockRejectedValueOnce(new Error(`test query error: ${generationId}`));

    await service.cleanupExpiredSessions();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('publication not finished'), expect.objectContaining({
      error: 'test query error: [REDACTED]',
    }));
  });

  it.each(['before', 'after'] as const)('never names the version of a refused replacement that an older server applies %s the file is read', async (applied) => {
    const { database, fileFn, importNote } = setup();
    const { file: { fileId }, version: base } = await importNote();
    const baseGenerationId = (await storedFile(database, fileId))!.generationId;
    const finish = await stageUpload(fileFn, fileId);
    const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
    const versionId = session.completionVersionId!;
    const [{ id: _id, ...baseRow }] = await storedVersions(database, fileId);
    // The file was imported again, and an older server then applied the replacement to it.
    await database.create({ model: 'fileVersions', namespace, data: { ...baseRow, versionId, generationId: null } });
    const update = database.update.bind(database);
    const apply = () => update({ model: 'files', where: fileWhere(fileId), namespace, data: { currentVersionId: versionId } });
    await database.update({ model: 'files', where: fileWhere(fileId), namespace, data: { generationId: 'gen_test_second' } });
    if (applied === 'before') await apply();
    await database.update({
      model: 'uploadSessions', where: fileWhere(fileId), namespace,
      data: { status: 'publishing', completionPublication: pendingPublication(versionId, { baseVersionId: base.versionId, baseGenerationId }) },
    });

    vi.spyOn(database, 'update').mockImplementation(async (input) => {
      if (applied === 'after' && (input.data as Partial<UploadSession>).status === 'refused') await apply();
      return update(input);
    });

    await expect(finish()).rejects.toMatchObject({ status: 403 });
    // An older server's sweep deletes the file whose current version the record names.
    const [refused] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
    expect(refused).toMatchObject({ status: 'refused', completionPublication: { versionId: '' } });
    expect(await storedFile(database, fileId)).toMatchObject({ currentVersionId: versionId });
  });

  describe('storage usage of a refused replacement', () => {
    async function setupUsage() {
      const recordUsage = vi.fn(async (_usage: { principalId?: string; tenantId?: string; bytes: number }) => {});
      const context = setup({ quota: { checkQuota: async () => ({ allowed: true, current: 0, limit: 1000 }), recordUsage } });
      const imported = await context.importNote();
      const usage = () => recordUsage.mock.calls.reduce((total, [{ bytes: change }]) => total + change, 0);
      const { file: { fileId }, version } = imported;
      const storeVersion = async (versionId: string, storageKey: string) => {
        const [{ id: _id, ...row }] = await storedVersions(context.database, fileId);
        context.objects.set(storageKey, bytes);
        await context.database.create({
          model: 'fileVersions', namespace, data: { ...row, versionId, storageKey, size: 5, generationId: null },
        });
      };
      return { ...context, fileId, version, recordUsage, usage, storeVersion };
    }

    it('leaves a kept version of a refused upload uncharged and refunds only charged bytes', async () => {
      const { database, fileFn, fileId, version, recordUsage, usage, storeVersion } = await setupUsage();
      await database.update({ model: 'files', where: fileWhere(fileId), namespace, data: { ownerId: 'another-owner' } });
      vi.spyOn(fileFn.services.files, 'canWriteFile').mockResolvedValue(true);
      const before = usage();
      const { finish, versionId, storageKey } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId);
      await storeVersion(versionId, storageKey);
      recordUsage.mockClear();

      const results = await Promise.allSettled([finish(), finish()]);
      expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
      await expect(finish()).rejects.toThrow();
      expect(recordUsage).not.toHaveBeenCalled();

      await fileFn.services.files.deleteFile(fileId, { ...owner, principalId: 'another-owner' });
      expect(recordUsage).toHaveBeenLastCalledWith({ principalId: 'another-owner', tenantId: owner.tenantId, bytes: -before });
      expect(before + usage()).toBe(0);
    });

    async function recreateAfterRollback(
      context: Awaited<ReturnType<typeof setupUsage>>,
    ) {
      const { database, fileId, importNote, version, recordUsage } = context;
      // Model the delete on the older server without touching the newer session.
      await database.deleteMany({ model: 'fileVersions', where: fileWhere(fileId), namespace });
      await database.delete({ model: 'files', where: fileWhere(fileId), namespace });
      await recordUsage({ ...owner, bytes: -version.size });
      await importNote();
    }

    it('balances both accounts when deletion and re-import interrupt a refusal', async () => {
      const context = await setupUsage();
      const { database, fileFn, fileId, version, storeVersion, recordUsage, objects } = context;
      const { finish, versionId, storageKey } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId);
      await storeVersion(versionId, storageKey);
      const { id: _fileId, ...fileRow } = (await storedFile(database, fileId))!;
      const [{ id: _versionId, ...versionRow }] = await storedVersions(database, fileId);
      const other = { ...owner, principalId: 'another-owner' };
      let moved = false;
      const reimport = async () => {
        moved = true;
        await fileFn.services.files.deleteFile(fileId, owner);
        // Write the imported rows directly so this can run under the refusal's file lock.
        const generationId = generateFileGenerationId();
        objects.set(version.storageKey, bytes);
        await database.create({ model: 'files', namespace, data: { ...fileRow, ownerId: other.principalId, generationId } });
        await recordUsage({ ...other, bytes: version.size });
        await database.create({ model: 'fileVersions', namespace, data: { ...versionRow, generationId } });
      };
      const findOne = database.findOne.bind(database);
      const read = vi.spyOn(database, 'findOne').mockImplementation(async (params) => {
        const row = await findOne(params);
        if (!moved && row && params.model === 'fileVersions' && params.where.length === 2
          && params.where.some((clause) => clause.field === 'versionId' && clause.value === versionId)) {
          await reimport();
        }
        return row;
      });

      await expect(finish()).rejects.toMatchObject({ status: 403 });
      read.mockRestore();
      if (!moved) await reimport();
      await fileFn.services.files.deleteFile(fileId, other);
      const accountUsage = (principalId: string) => recordUsage.mock.calls
        .filter(([entry]) => entry.principalId === principalId && entry.tenantId === owner.tenantId)
        .reduce((total, [{ bytes: change }]) => total + change, 0);
      expect([accountUsage(owner.principalId), accountUsage(other.principalId)]).toEqual([0, 0]);
    });

    it.each(['applied', 'removal failed'] as const)('refunds only the re-import after a marked replacement is refused (%s)', async (rollback) => {
      const context = await setupUsage();
      const { database, fileFn, fileId, version, usage, storeVersion } = context;
      const finish = await stageUpload(fileFn, fileId);
      const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
      const baseGenerationId = session.completionPublication!.baseGenerationId;
      expect(baseGenerationId).toBeTruthy();
      await recreateAfterRollback(context);
      const versionId = session.completionVersionId!;
      await storeVersion(versionId, session.storageKey);
      const sessionWhere = [{ field: 'uploadSessionId', operator: 'eq' as const, value: session.uploadSessionId }];
      await database.update({
        model: 'uploadSessions', where: sessionWhere, namespace,
        data: {
          status: 'publishing',
          completionPublication: pendingPublication(versionId, {
            baseVersionId: version.versionId, baseGenerationId, storageKey: session.storageKey,
          }),
        },
      });

      if (rollback === 'applied') {
        await database.update({ model: 'files', where: fileWhere(fileId), namespace, data: { currentVersionId: versionId } });
        await expect(finish()).rejects.toMatchObject({ status: 403 });
      } else {
        vi.spyOn(database, 'deleteMany').mockRejectedValueOnce(new Error('test version removal failed'));
        await expect(finish()).rejects.toThrow('test version removal failed');
        await database.update({
          model: 'uploadSessions', where: sessionWhere, namespace,
          data: { expiresAt: '2026-01-01T00:00:00Z', completionClaim: null },
        });
        await fileFn.services.uploads.cleanupExpiredSessions();
      }
      expect(await storedVersions(database, fileId)).toContainEqual(expect.objectContaining({ versionId }));
      expect(usage()).toBe(bytes.length);
      await fileFn.services.files.deleteFile(fileId, owner);
      expect(usage()).toBe(0);
    });

    it('refunds only charged bytes when retry of a superseded upload without a publication is refused', async () => {
      const { database, fileFn, fileId, usage, storeVersion } = await setupUsage();
      const finish = await stageUpload(fileFn, fileId);
      const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
      const versionId = session.completionVersionId!;
      await storeVersion(versionId, session.storageKey);
      await database.update({ model: 'files', where: fileWhere(fileId), namespace, data: { currentVersionId: versionId } });
      await database.update({
        model: 'uploadSessions', where: fileWhere(fileId), namespace, data: { completionPublication: null },
      });
      await (await stageUpload(fileFn, fileId))();
      await expect(finish()).rejects.toMatchObject({ status: 403 });
      expect(await storedVersions(database, fileId)).toHaveLength(3);
      expect(usage()).toBe(bytes.length * 2);
      await fileFn.services.files.deleteFile(fileId, owner);
      expect(usage()).toBe(0);
    });

    it('refunds only charged bytes when deletion starts as soon as the refusal is stored', async () => {
      const { database, fileFn, fileId, version, usage, storeVersion } = await setupUsage();
      const { finish, versionId, storageKey } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId);
      await storeVersion(versionId, storageKey);
      const update = database.update.bind(database);
      let deletion: Promise<void> | undefined;
      vi.spyOn(database, 'update').mockImplementation(async (params) => {
        const row = await update(params);
        if (params.model === 'uploadSessions' && params.data.status === 'refused') {
          deletion = fileFn.services.files.deleteFile(fileId, owner);
          await deletion;
        }
        return row;
      });

      expect(usage()).toBe(bytes.length);
      await expect(finish()).rejects.toMatchObject({ status: 403 });
      expect(deletion).toBeDefined();
      await deletion;
      expect(usage()).toBe(0);
    });

    it('refunds only charged bytes when an open session becomes refused before the abort', async () => {
      const { database, fileFn, fileId, usage, storeVersion } = await setupUsage();
      await stageUpload(fileFn, fileId);
      const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
      await storeVersion(session.completionVersionId!, session.storageKey);
      const update = database.update.bind(database);
      vi.spyOn(database, 'update').mockImplementationOnce(async (params) => {
        expect(params).toMatchObject({ model: 'uploadSessions', data: { status: 'aborted' } });
        await update({
          model: params.model, where: fileWhere(fileId), namespace, data: { status: 'refused' },
        });
        return update(params);
      });
      expect(usage()).toBe(bytes.length);
      await fileFn.services.files.deleteFile(fileId, owner);
      expect(usage()).toBe(0);
    });

    it('refunds a charged version sharing the object of a larger refused version', async () => {
      const { database, fileFn, fileId, version, usage, storeVersion } = await setupUsage();
      const { finish, versionId } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId);
      await storeVersion(versionId, version.storageKey);
      await database.update({
        model: 'fileVersions', where: [{ field: 'versionId', operator: 'eq', value: versionId }],
        namespace, data: { size: version.size + 5 },
      });
      await expect(finish()).rejects.toMatchObject({ status: 403 });
      await fileFn.services.files.deleteFile(fileId, owner);
      expect(usage()).toBe(0);
    });

    it('leaves usage balanced when the quota provider would fail a charge after refusal', async () => {
      const { database, fileFn, fileId, version, usage, storeVersion, recordUsage } = await setupUsage();
      const { finish, versionId, storageKey } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId);
      await storeVersion(versionId, storageKey);
      let balance = usage();
      recordUsage.mockImplementation(async ({ bytes: change }) => {
        if (change > 0) throw new Error('test quota unavailable');
        balance += change;
      });

      expect(balance).toBe(bytes.length);
      const refusal = await finish().catch((error: unknown) => error);
      expect(await storedVersions(database, fileId)).toHaveLength(2);
      await fileFn.services.files.deleteFile(fileId, owner);
      expect(balance).toBe(0);
      expect(refusal).toMatchObject({ status: 403 });
    });

    it.each(['no version row', 'a removed version row'])('charges nothing for %s', async (kind) => {
      const { database, fileFn, fileId, version, recordUsage } = await setupUsage();
      const { finish } = kind === 'no version row'
        ? await stageLegacyReplacement(database, fileFn, fileId, version.versionId)
        : { finish: await stageUpload(fileFn, fileId) };
      if (kind === 'a removed version row') {
        const create = database.create.bind(database);
        vi.spyOn(database, 'create').mockImplementationOnce(async (params) => {
          await database.update({ model: 'files', where: fileWhere(fileId), namespace, data: { generationId: 'gen_test_second' } });
          return create(params);
        });
      }
      recordUsage.mockClear();
      await expect(finish()).rejects.toMatchObject({ status: 403 });
      expect(await storedVersions(database, fileId)).toHaveLength(1);
      expect(recordUsage).not.toHaveBeenCalled();
    });

    it('removes the version when its file was deleted, so a later import and delete balance', async () => {
      const { database, fileFn, importNote, objects, fileId, version, recordUsage, usage, storeVersion } = await setupUsage();
      const { finish, versionId, storageKey } = await stageLegacyReplacement(database, fileFn, fileId, version.versionId);
      await storeVersion(versionId, storageKey);
      // A delete that missed the publishing session.
      await database.delete({ model: 'files', where: fileWhere(fileId), namespace });
      await database.delete({ model: 'fileVersions', where: [{ field: 'versionId', operator: 'eq', value: version.versionId }], namespace });
      recordUsage.mockClear();

      await expect(finish()).rejects.toMatchObject({ status: 403 });
      expect(await storedVersions(database, fileId)).toEqual([]);
      expect(objects.has(storageKey)).toBe(false);
      expect(recordUsage).not.toHaveBeenCalled();

      await importNote();
      expect(usage()).toBe(bytes.length);
      await fileFn.services.files.deleteFile(fileId, owner);
      expect(usage()).toBe(0);
    });

    it.each(['the replaced file', 'the new file'])('cleans up a refused version after a failed removal only with the mark of the replaced file (%s)', async (holder) => {
      const { database, fileFn, objects, fileId, usage } = await setupUsage();
      const finish = await stageUpload(fileFn, fileId);
      const [session] = await database.findMany<UploadSession>({ model: 'uploadSessions', where: fileWhere(fileId), namespace });
      const versionWhere = [{ field: 'versionId', operator: 'eq' as const, value: session.completionVersionId! }];
      const leftover = () => database.findOne<Row>({ model: 'fileVersions', where: versionWhere, namespace });
      const create = database.create.bind(database);
      vi.spyOn(database, 'create').mockImplementationOnce(async (params) => {
        const row = await create(params);
        await database.update({ model: 'files', where: fileWhere(fileId), namespace, data: { generationId: 'gen_test_second' } });
        return row;
      });
      const deleteMany = database.deleteMany.bind(database);
      const removal = vi.spyOn(database, 'deleteMany').mockImplementation(async (params) => {
        if (params.model === 'fileVersions') throw new Error('test removal failed');
        return deleteMany(params);
      });
      await expect(finish()).rejects.toThrow('test removal failed');
      removal.mockRestore();
      expect(await leftover()).not.toBeNull();
      expect(objects.has(session.storageKey)).toBe(true);
      expect(usage()).toBe(bytes.length);

      if (holder === 'the new file') await database.update({ model: 'fileVersions', where: versionWhere, namespace, data: { generationId: 'gen_test_second' } });
      const sessionWhere = [{ field: 'uploadSessionId', operator: 'eq' as const, value: session.uploadSessionId }];
      await database.update({
        model: 'uploadSessions', where: sessionWhere, namespace, data: { expiresAt: '2026-01-01T00:00:00Z', completionClaim: null },
      });
      // The first sweep removes the row, the next one the object no row names any more.
      await fileFn.services.uploads.cleanupExpiredSessions();
      await fileFn.services.uploads.cleanupExpiredSessions();
      const kept = holder === 'the new file';
      expect(await leftover() !== null).toBe(kept);
      expect(objects.has(session.storageKey)).toBe(kept);
      expect(usage()).toBe(bytes.length);
      if (kept) return;
      await fileFn.services.files.deleteFile(fileId, owner);
      expect(usage()).toBe(0);
    });

    it('does not charge a version again that its completion charged', async () => {
      const { fileFn, fileId, recordUsage, usage } = await setupUsage();
      const finish = await stageUpload(fileFn, fileId);
      await finish();
      await (await stageUpload(fileFn, fileId))();
      recordUsage.mockClear();
      await finish();
      await fileFn.services.uploads.cleanupExpiredSessions();
      expect(usage()).toBe(0);
    });
  });

  it('keeps the artifacts of a stored version that a processing job cannot match to its file', async () => {
    const { database, fileFn, importNote } = setup({
      processing: { enabled: true, processors: [{ name: 'test-reader', supportedMimeTypes: ['text/plain'], process: async () => ({ success: true, artifacts: [] }) }] },
    });
    const { file: { fileId }, version: { versionId } } = await importNote();
    await (await stageUpload(fileFn, fileId))();
    // As an older server leaves it: published without a mark, then replaced.
    const versionWhere = [{ field: 'versionId', operator: 'eq' as const, value: versionId }];
    await database.update({ model: 'fileVersions', where: versionWhere, data: { generationId: null }, namespace });
    await database.create({
      model: 'fileArtifacts', namespace,
      data: { artifactId: 'test-artifact', fileId, versionId, kind: 'preview', storageKey: 'test/preview', mimeType: 'text/plain', size: 1, metadata: { processing: { source: 'client' } }, createdAt: '2026-01-01T00:00:00Z' },
    });

    await createProcessingJobHandler(fileFn).handle({ fileId, versionId });
    expect(await database.findOne({ model: 'fileArtifacts', where: [{ field: 'artifactId', operator: 'eq', value: 'test-artifact' }], namespace })).not.toBeNull();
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
