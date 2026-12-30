import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter } from '@superfunctions/storage';
import { describe, expect, it, vi } from 'vitest';
import { DOCS_POLICY } from '../../tests/local-storage-harness.js';
import { createInspectableMemoryStorage } from '../../tests/workers/memory-storage.js';
import { createEventEmitter } from '../events.js';
import { createFileService } from '../files/service.js';
import { createFileFn, type UploadSession } from '../index.js';

const uploadId = 'test-leftover-upload';
const owner = { principalId: 'test-owner' };
const namespace = 'filefn';
const policyName = DOCS_POLICY.name;
const NO_POLICY = 'storage target could not be confirmed';

/** A bucket that answers `NoSuchUpload` for every upload it does not hold. */
function makeBucket(name: string, multipart: boolean, answer: Record<string, unknown> = {}) {
  const { storage, objects } = createInspectableMemoryStorage();
  const uploads = new Set<string>();
  storage.name = name;
  if (multipart) storage.capabilities = { ...storage.capabilities, multipart: true, signedUploadUrls: true };
  storage.createMultipartUpload = async () => {
    uploads.add(uploadId);
    return { uploadId };
  };
  storage.signMultipartUploadPartUrl = async () => ({ url: 'https://uploads.test/part' });
  const abort = vi.fn(async (input: { key: string; uploadId: string }) => {
    if (uploads.delete(input.uploadId)) return;
    throw Object.assign(new Error('test upload not found'), { name: 'NoSuchUpload', UploadId: input.uploadId, ...answer });
  });
  storage.abortMultipartUpload = abort;
  return { storage, objects, uploads, abort };
}

/** A file with an open upload in the `temporary` bucket; `durable` is the default. */
async function setup({ multipart = true, answer = {} as Record<string, unknown> } = {}) {
  const database = memoryAdapter();
  const durable = makeBucket('durable', multipart);
  const temporary = makeBucket('temporary', multipart, answer);
  const storage = createRoutedStorageAdapter({ adapters: { durable: durable.storage, temporary: temporary.storage } });
  const warn = vi.fn();
  const policy = { ...DOCS_POLICY, storageTarget: 'temporary' };
  const start = (registered: boolean) => createFileFn({
    database, storage, policies: registered ? [policy] : [], observability: { logger: { warn } },
  });
  const app = start(true);
  const { uploadSessionId } = await app.createUploadSession({
    policy: policyName, fileName: 'leftover.txt', mimeType: 'text/plain', size: 10,
  }, owner);
  const fileId = 'file_test_leftover';
  await database.create({ model: 'files', namespace, data: { fileId, ownerId: owner.principalId, policy: policyName } });
  const query = {
    model: 'uploadSessions', namespace,
    where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }],
  };
  const read = () => database.findOne<UploadSession>(query);
  const update = (data: Partial<UploadSession>) => database.update({ ...query, data });
  await update({ fileId });
  return {
    database, durable, temporary, warn, uploadSessionId, fileId, read, update,
    parts: () => database.findMany({ ...query, model: 'uploadParts' }),
    files: () => database.findMany({ model: 'files', namespace, where: [] }),
    withRegistry: start,
    withoutRegistry: () => createFileService({ db: database, storage, events: createEventEmitter(), namespace }),
    expire: () => update({ expiresAt: new Date(0).toISOString() }),
  };
}

/** A session started before FileFn saved the bucket or gave uploads their own version ID. */
const olderSession = { uploadtarget: null, completionVersionId: null };

describe('deleteFile with a leftover upload', () => {
  it('keeps the session without a registry until the sweep aborts the upload in its policy bucket', async () => {
    const { durable, temporary, fileId, read, update, files, expire, withRegistry, withoutRegistry } = await setup();
    await update({ uploadtarget: null });

    await withoutRegistry().deleteFile(fileId, owner);

    expect(await files()).toEqual([]);
    expect(durable.abort).toHaveBeenCalledOnce();
    expect(await read()).toMatchObject({ status: 'aborted', fileId: null, storageUploadId: uploadId });
    await expire();
    expect(await withRegistry(true).cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 1 });
    expect(temporary.uploads.size).toBe(0);
    expect(durable.abort).toHaveBeenCalledOnce();
    expect(await read()).toBeNull();
  });

  it('aborts in the saved bucket without a registry', async () => {
    const { durable, temporary, fileId, files, read, update, withoutRegistry } = await setup();
    await update({ completionVersionId: null });
    await withoutRegistry().deleteFile(fileId, owner);
    expect(await files()).toEqual([]);
    expect(temporary.uploads.size).toBe(0);
    expect(durable.abort).not.toHaveBeenCalled();
    expect(await read()).toBeNull();
  });

  it('finishes a kept session through its saved bucket when its policy no longer exists', async () => {
    const { durable, temporary, fileId, read, expire, withRegistry, withoutRegistry } = await setup();
    temporary.abort.mockRejectedValueOnce(new Error('test abort unavailable'));
    await withoutRegistry().deleteFile(fileId, owner);
    expect(await read()).toMatchObject({ status: 'aborted', fileId: null, storageUploadId: uploadId });
    await expire();
    expect(await withRegistry(false).cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 1 });
    expect(temporary.uploads.size).toBe(0);
    expect(durable.abort).not.toHaveBeenCalled();
    expect(await read()).toBeNull();
  });

  it('keeps and logs an older session once per sweep until its policy is registered again', async () => {
    const { durable, temporary, warn, uploadSessionId, fileId, read, update, expire, withRegistry, withoutRegistry } = await setup();
    await update(olderSession);
    await withoutRegistry().deleteFile(fileId, owner);
    durable.abort.mockClear();
    await expire();
    const app = withRegistry(false);
    for (let sweep = 1; sweep <= 2; sweep++) {
      expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 0, abortedMultipart: 0 });
      expect(warn).toHaveBeenCalledTimes(sweep);
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining(NO_POLICY), { uploadSessionId, policy: policyName });
    }
    expect(await read()).toMatchObject({ status: 'aborted', storageUploadId: uploadId });
    expect(durable.abort).not.toHaveBeenCalled();
    expect(temporary.abort).not.toHaveBeenCalled();

    expect(await withRegistry(true).cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 1 });
    expect(temporary.uploads.size).toBe(0);
    expect(await read()).toBeNull();
  });

  it.each([
    { answer: 'the upload ID and a prefixed key', details: { Key: 'test-prefix/leftover.txt' }, gone: true },
    { answer: 'another upload ID', details: { UploadId: 'test-other-upload' }, gone: false },
  ])('decides that the upload is gone by its ID when storage names $answer', async ({ details, gone }) => {
    const { temporary, fileId, read, update, expire, withRegistry, withoutRegistry } = await setup({ answer: details });
    await update({ completionVersionId: null });
    temporary.uploads.clear();
    await withoutRegistry().deleteFile(fileId, owner);
    if (gone) {
      expect(await read()).toBeNull();
      return;
    }
    await expire();
    expect(await withRegistry(true).cleanupExpiredSessions()).toEqual({ deletedSessions: 0, abortedMultipart: 0 });
    expect(await read()).toMatchObject({ status: 'aborted', fileId: null, storageUploadId: uploadId });
  });

  it('keeps the parts of a proxy upload whose policy is missing until the policy returns', async () => {
    const { durable, temporary, database, uploadSessionId, fileId, read, parts, expire, withRegistry } = await setup({ multipart: false });
    const partKey = `${(await read())!.storageKey}.part1`;
    await database.create({ model: 'uploadParts', namespace, data: { uploadSessionId, partNumber: 1, etag: 'test-etag', size: 10 } });
    for (const { objects } of [durable, temporary]) objects.set(partKey, new Uint8Array(10));

    const app = withRegistry(false);
    await app.services.files.deleteFile(fileId, owner);
    await expire();
    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 0, abortedMultipart: 0 });
    expect(await read()).toMatchObject({ status: 'aborted', fileId: null });
    expect(await parts()).toHaveLength(1);
    expect(durable.objects.has(partKey)).toBe(true);
    expect(temporary.objects.has(partKey)).toBe(true);

    expect(await withRegistry(true).cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 0 });
    expect(temporary.objects.has(partKey)).toBe(false);
    expect(durable.objects.has(partKey)).toBe(true);
    expect(await read()).toBeNull();
    expect(await parts()).toEqual([]);
  });
});
