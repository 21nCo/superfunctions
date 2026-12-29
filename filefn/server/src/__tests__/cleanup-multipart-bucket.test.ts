import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter } from '@superfunctions/storage';
import { describe, expect, it, vi } from 'vitest';
import { DOCS_POLICY } from '../../tests/local-storage-harness.js';
import { createInspectableMemoryStorage } from '../../tests/workers/memory-storage.js';
import { createFileFn, type UploadSession } from '../index.js';
import { getSchema } from '../schema.js';

const firstTarget = 'test-first-bucket';
const secondTarget = 'test-second-bucket';
const uploadId = 'test-multipart-upload';
const owner = { principalId: 'test-owner' };
const body = new TextEncoder().encode('test bytes');
const { name: policyName, ...policy } = DOCS_POLICY;

function multipartBucket() {
  const { storage, objects } = createInspectableMemoryStorage();
  const active = new Set<string>();
  const release = ({ key }: { key: string }) => {
    if (!active.delete(key)) throw Object.assign(new Error('test multipart upload already gone'), { code: 'NoSuchUpload', UploadId: uploadId });
  };
  storage.capabilities = { ...storage.capabilities, multipart: true, signedUploadUrls: true };
  storage.createMultipartUpload = vi.fn(async ({ key }) => {
    active.add(key);
    return { uploadId };
  });
  storage.signMultipartUploadPartUrl = vi.fn(async () => ({ url: 'https://uploads.test/part' }));
  storage.completeMultipartUpload = vi.fn(async (input) => {
    release(input);
    objects.set(input.key, body);
  });
  const abort = vi.fn(async ({ key }) => release({ key }));
  const remove = vi.fn(storage.deleteObject!);
  storage.abortMultipartUpload = abort;
  storage.deleteObject = remove;
  return { storage, objects, active, abort, remove };
}

async function setup() {
  const database = memoryAdapter();
  const first = multipartBucket();
  const second = multipartBucket();
  const storage = createRoutedStorageAdapter({
    adapters: { [firstTarget]: first.storage, [secondTarget]: second.storage },
    defaultTarget: secondTarget,
  });
  const warn = vi.fn();
  const start = (target?: string) => createFileFn({
    database, storage, policies: target ? [{ ...DOCS_POLICY, storageTarget: target }] : [],
    observability: { logger: { warn } },
  });
  const app = start(firstTarget);
  const { uploadSessionId } = await app.createUploadSession({
    policy: policyName, fileName: 'upload.txt', mimeType: 'text/plain', size: body.length,
  }, owner);
  const query = {
    model: 'uploadSessions', namespace: 'filefn',
    where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }],
  };
  const read = () => database.findOne<UploadSession>(query);
  const update = (data: Partial<UploadSession>) => database.update({ ...query, data });
  const { storageKey: key } = (await read())!;
  const move = () => app.definePolicy(policyName, { ...policy, storageTarget: secondTarget });
  const complete = () => app.completeUploadSession({ uploadSessionId }, owner);
  const expire = () => update({ expiresAt: new Date(0).toISOString() });
  await app.completeUploadPart({ uploadSessionId, partNumber: 1, etag: 'test-etag', size: body.length }, owner);
  second.objects.set(key, new TextEncoder().encode('other bucket bytes'));
  return { app, start, first, second, warn, key, uploadSessionId, read, update, move, complete, expire };
}

describe('multipart cleanup across storage targets', () => {
  it.each([
    { failure: 'stat failure', policyRemoved: false, refused: false },
    { failure: 'refusal', policyRemoved: false, refused: true },
    { failure: 'stat failure', policyRemoved: true, refused: false },
  ])('cleans a finalized upload after $failure (policy removed: $policyRemoved)', async ({ policyRemoved, refused }) => {
    const { app, start, first, second, key, read, move, complete, expire } = await setup();
    const stat = vi.spyOn(first.storage, 'statObject');
    if (refused) {
      stat.mockResolvedValueOnce({ key, size: body.length + 1 });
      first.remove.mockRejectedValueOnce(new Error('test cleanup unavailable'));
    } else {
      stat.mockRejectedValueOnce(new Error('test stat unavailable'));
    }
    await expect(complete()).rejects.toMatchObject({
      code: refused ? 'FILEFN_UPLOAD_SIZE_MISMATCH' : 'FILEFN_STORAGE_STAT_UNAVAILABLE',
    });
    if (refused) expect(await read()).toMatchObject({ status: 'refused' });
    expect(first.objects.get(key)).toEqual(body);
    const otherBytes = second.objects.get(key);
    const sweeper = policyRemoved ? start() : app;
    if (!policyRemoved) move();
    await expire();

    expect(await sweeper.cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 0 });
    expect(first.abort).toHaveBeenCalledWith({ key, uploadId });
    expect(first.objects.has(key)).toBe(false);
    expect(second.abort).not.toHaveBeenCalled();
    expect(second.remove).not.toHaveBeenCalled();
    expect(second.objects.get(key)).toEqual(otherBytes);
    expect(await read()).toBeNull();
  });

  it('aborts an open multipart upload after removing its policy', async () => {
    const { start, first, second, key, uploadSessionId, read } = await setup();
    await start().services.uploads.abortSession(uploadSessionId, owner);
    expect(first.active.has(key)).toBe(false);
    expect(first.abort).toHaveBeenCalledWith({ key, uploadId });
    expect(second.abort).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ status: 'aborted', storageUploadId: null });
  });

  it('aborts a pending replacement in its saved bucket when deleting the file', async () => {
    const { app, start, first, second, complete } = await setup();
    const { fileId } = await complete();
    await app.createUploadSession({
      fileId, policy: policyName, fileName: 'replacement.txt', mimeType: 'text/plain', size: body.length,
    }, owner);
    const [replacementKey] = first.active;
    expect(replacementKey).toBeDefined();
    await start().services.files.deleteFile(fileId, owner);
    expect(first.abort).toHaveBeenCalledWith({ key: replacementKey, uploadId });
    expect(first.active.size).toBe(0);
    expect(second.abort).not.toHaveBeenCalled();
  });

  it('keeps and logs a legacy session when its policy is gone', async () => {
    const { start, first, second, warn, key, uploadSessionId, read, update, expire } = await setup();
    await update({ uploadtarget: null });
    await expire();
    expect(await start().cleanupExpiredSessions()).toEqual({ deletedSessions: 0, abortedMultipart: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('storage target could not be confirmed'), { uploadSessionId, policy: policyName });
    expect(first.active.has(key)).toBe(true);
    expect(second.objects.has(key)).toBe(true);
    for (const bucket of [first, second]) {
      expect(bucket.abort).not.toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
    }
    expect(await read()).toMatchObject({ uploadSessionId, storageUploadId: uploadId });
  });

  it('continues multipart completion on the saved target after a policy move', async () => {
    const { first, second, key, read, move, complete } = await setup();
    move();
    await expect(complete()).resolves.toMatchObject({ versionId: expect.any(String) });
    expect(await read()).toMatchObject({ uploadtarget: firstTarget, completionPublication: { storageTarget: firstTarget } });
    expect(first.objects.get(key)).toEqual(body);
    expect(second.storage.completeMultipartUpload).not.toHaveBeenCalled();
  });

  it('declares the saved bucket as a nullable column in schema version 4', () => {
    const { version, schemas } = getSchema();
    expect(version).toBe(4);
    expect(schemas.find(({ modelName }) => modelName === 'uploadSessions')?.fields.uploadtarget).toEqual({
      type: 'string', required: false,
    });
  });
});
