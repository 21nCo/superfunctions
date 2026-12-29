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
const otherPolicy = 'test-other-policy';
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

async function setup({ defaultTarget = secondTarget, aliasTargets = false } = {}) {
  const database = memoryAdapter();
  const first = multipartBucket();
  const second = multipartBucket();
  const storage = createRoutedStorageAdapter({
    adapters: { [firstTarget]: first.storage, [secondTarget]: aliasTargets ? first.storage : second.storage },
    defaultTarget,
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
  const parts = () => database.findMany({ ...query, model: 'uploadParts' });
  return { app, start, database, first, second, warn, key, uploadSessionId, read, update, move, complete, expire, parts };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

async function failAfterFinalizing({ first, complete }: Fixture) {
  vi.spyOn(first.storage, 'statObject').mockRejectedValueOnce(new Error('test stat unavailable'));
  await expect(complete()).rejects.toMatchObject({ code: 'FILEFN_STORAGE_STAT_UNAVAILABLE' });
}

async function expectSweptFromSavedBucket(fixture: Fixture, app = fixture.app) {
  const { first, second, key, read, parts } = fixture;
  expect(first.objects.get(key)).toEqual(body);
  expect(await parts()).toHaveLength(1);
  const otherBytes = second.objects.get(key);
  expect(otherBytes).toBeDefined();
  expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 0 });
  expect(first.abort).toHaveBeenCalledWith({ key, uploadId });
  expect(first.remove).toHaveBeenCalledWith({ key });
  expect(first.objects.has(key)).toBe(false);
  expect(second.abort).not.toHaveBeenCalled();
  expect(second.remove).not.toHaveBeenCalled();
  expect(second.objects.get(key)).toEqual(otherBytes);
  expect(await read()).toBeNull();
  expect(await parts()).toEqual([]);
}

describe('multipart cleanup across storage targets', () => {
  it.each([
    { failure: 'stat failure', policyRemoved: false, refused: false },
    { failure: 'refusal', policyRemoved: false, refused: true },
    { failure: 'stat failure', policyRemoved: true, refused: false },
  ])('cleans a finalized upload after $failure (policy removed: $policyRemoved)', async ({ policyRemoved, refused }) => {
    const fixture = await setup();
    const { app, start, first, key, read, move, complete, expire } = fixture;
    if (refused) {
      vi.spyOn(first.storage, 'statObject').mockResolvedValueOnce({ key, size: body.length + 1 });
      first.remove.mockRejectedValueOnce(new Error('test cleanup unavailable'));
      await expect(complete()).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_SIZE_MISMATCH' });
      expect(await read()).toMatchObject({ status: 'refused' });
    } else {
      await failAfterFinalizing(fixture);
    }
    const sweeper = policyRemoved ? start() : app;
    if (!policyRemoved) move();
    await expire();
    await expectSweptFromSavedBucket(fixture, sweeper);
  });

  it.each([
    { change: 'its policy moves', name: policyName, from: firstTarget, to: secondTarget },
    { change: 'another policy moves onto its bucket', name: otherPolicy, from: secondTarget, to: firstTarget },
    { change: 'another policy moves off its bucket', name: otherPolicy, from: firstTarget, to: secondTarget },
  ].flatMap((change) => [
    { ...change, during: 'the first read', model: 'uploadSessions' },
    { ...change, during: 'the reference lookup', model: 'fileVersions' },
  ]))('cleans the finalized upload from its saved bucket when $change during $during', async ({ name, from, to, model }) => {
    const fixture = await setup();
    const { app, database, expire } = fixture;
    await failAfterFinalizing(fixture);
    await expire();
    app.definePolicy(name, { ...policy, storageTarget: from });
    const change = vi.fn(() => app.definePolicy(name, { ...policy, storageTarget: to }));
    const findMany = database.findMany.bind(database);
    vi.spyOn(database, 'findMany').mockImplementation((params) => {
      if (params.model === model && !change.mock.calls.length) change();
      return findMany(params);
    });
    await expectSweptFromSavedBucket(fixture);
    expect(change).toHaveBeenCalledOnce();
  });

  it('cleans from the saved bucket when the missing policy is registered during the first read', async () => {
    const fixture = await setup();
    const { database, start, expire } = fixture;
    await failAfterFinalizing(fixture);
    await expire();
    const app = start();
    const register = vi.fn(() => app.definePolicy(policyName, { ...policy, storageTarget: secondTarget }));
    const findMany = database.findMany.bind(database);
    vi.spyOn(database, 'findMany').mockImplementation((params) => {
      if (params.model === 'uploadSessions' && !register.mock.calls.length) register();
      return findMany(params);
    });
    await expectSweptFromSavedBucket(fixture, app);
    expect(register).toHaveBeenCalledOnce();
  });

  it('cleans from the saved bucket when the policy moves between ending the session and deleting the object', async () => {
    const fixture = await setup();
    const { database, move, expire } = fixture;
    await failAfterFinalizing(fixture);
    await expire();
    const change = vi.fn(move);
    const update = database.update.bind(database);
    vi.spyOn(database, 'update').mockImplementation(async (params) => {
      const row = await update(params);
      if (params.model === 'uploadSessions' && (params.data as Partial<UploadSession>).status === 'aborted') change();
      return row;
    });
    await expectSweptFromSavedBucket(fixture);
    expect(change).toHaveBeenCalledOnce();
  });

  it('finishes a partly published upload from its saved bucket with its policy missing', async () => {
    const { start, database, first, second, key, complete, read, update } = await setup();
    const create = database.create.bind(database);
    const interrupted = vi.spyOn(database, 'create').mockImplementation((params) => {
      if (params.model === 'fileVersions') throw new Error('test version write unavailable');
      return create(params);
    });
    await expect(complete()).rejects.toThrow('test version write unavailable');
    interrupted.mockRestore();
    const { fileId, completionVersionId } = (await read())!;
    await update({
      status: 'completing',
      completionClaim: `${new Date(0).toISOString()} test-claim`,
      completionPublication: null,
      expiresAt: new Date(0).toISOString(),
    });
    await start().cleanupExpiredSessions();
    expect(await read()).toMatchObject({
      status: 'completed', fileId, completionVersionId,
      completionPublication: { storageTarget: firstTarget },
    });
    expect(first.objects.get(key)).toEqual(body);
    expect(first.remove).not.toHaveBeenCalled();
    expect(second.remove).not.toHaveBeenCalled();
  });

  it('retries an expired open upload in its saved bucket when the policy is missing', async () => {
    const { start, first, second, warn, key, uploadSessionId, read, expire } = await setup();
    first.abort.mockRejectedValueOnce(new Error('test abort unavailable'));
    await expire();
    const app = start();
    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 0, abortedMultipart: 0 });
    expect(await read()).toMatchObject({ status: 'aborted', storageUploadId: uploadId });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('storage has not confirmed its multipart upload aborted'),
      { uploadSessionId, policyKnown: false, storageTarget: firstTarget },
    );
    expect(first.active.has(key)).toBe(true);
    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 1 });
    expect(first.abort.mock.calls).toEqual([[{ key, uploadId }], [{ key, uploadId }]]);
    expect(first.active.has(key)).toBe(false);
    expect(second.abort).not.toHaveBeenCalled();
    expect(second.remove).not.toHaveBeenCalled();
    expect(await read()).toBeNull();
  });

  it.each([
    { reference: 'the saved target', target: firstTarget, aliasTargets: false },
    { reference: 'an alias of the saved target', target: secondTarget, aliasTargets: true },
  ])('settles the expired session and keeps its object when a version references $reference', async ({ target, aliasTargets }) => {
    const fixture = await setup({ aliasTargets });
    const { app, database, first, second, key, read, move, expire } = fixture;
    await failAfterFinalizing(fixture);
    await database.create({
      model: 'fileVersions', namespace: 'filefn',
      data: { fileId: 'file_test_referrer', versionId: 'test-referencing-version', storageKey: key, storageTarget: target },
    });
    move();
    await expire();
    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 0 });
    expect(await read()).toBeNull();
    expect(first.objects.get(key)).toEqual(body);
    expect(first.remove).not.toHaveBeenCalled();
    expect(second.remove).not.toHaveBeenCalled();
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

  it.each(['expiry', 'owner abort'] as const)('keeps and logs a legacy session with no policy after %s', async (end) => {
    const { start, first, second, warn, key, uploadSessionId, read, update, expire } = await setup({ defaultTarget: firstTarget });
    await update({ uploadtarget: null });
    const app = start();
    if (end === 'owner abort') {
      await app.services.uploads.abortSession(uploadSessionId, owner);
      expect(await read()).toMatchObject({ status: 'aborted', storageUploadId: uploadId });
      warn.mockClear();
    }
    await expire();
    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 0, abortedMultipart: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('storage target could not be confirmed'), { uploadSessionId, policy: policyName });
    expect(first.active.has(key)).toBe(true);
    expect(second.objects.has(key)).toBe(true);
    for (const bucket of [first, second]) {
      expect(bucket.abort).not.toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
    }
    expect(await read()).toMatchObject({ uploadSessionId, storageUploadId: uploadId });
  });

  it('cleans a refused legacy upload on the route its completion used without a policy', async () => {
    const { start, first, second, key, uploadSessionId, read, update } = await setup({ defaultTarget: firstTarget });
    await update({ uploadtarget: null });
    vi.spyOn(first.storage, 'statObject').mockResolvedValueOnce({ key, size: body.length + 1 });
    await expect(start().completeUploadSession({ uploadSessionId }, owner)).rejects.toMatchObject({
      code: 'FILEFN_UPLOAD_SIZE_MISMATCH',
    });
    expect(await read()).toMatchObject({ status: 'refused' });
    expect(first.storage.completeMultipartUpload).toHaveBeenCalledOnce();
    expect(first.remove).toHaveBeenCalledWith({ key });
    expect(first.objects.has(key)).toBe(false);
    expect(second.remove).not.toHaveBeenCalled();
  });

  it('signs a multipart part on the saved target after a policy move', async () => {
    const { app, first, second, key, uploadSessionId, move } = await setup();
    move();
    await expect(app.signUploadPart({ uploadSessionId, partNumber: 1, contentLength: body.length }, owner))
      .resolves.toMatchObject({ url: 'https://uploads.test/part' });
    expect(first.storage.signMultipartUploadPartUrl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      key, uploadId, partNumber: 1, constraints: { contentLength: body.length },
    }));
    expect(second.storage.signMultipartUploadPartUrl).not.toHaveBeenCalled();
  });

  it('continues multipart completion on the saved target after a policy move', async () => {
    const { first, second, key, read, move, complete } = await setup();
    move();
    await expect(complete()).resolves.toMatchObject({ versionId: expect.any(String) });
    expect(await read()).toMatchObject({ uploadtarget: firstTarget, completionPublication: { storageTarget: firstTarget } });
    expect(first.objects.get(key)).toEqual(body);
    expect(second.storage.completeMultipartUpload).not.toHaveBeenCalled();
  });

  it('declares the saved bucket as a nullable column in schema version 3', () => {
    const { version, schemas } = getSchema();
    expect(version).toBe(3);
    expect(schemas.find(({ modelName }) => modelName === 'uploadSessions')?.fields.uploadtarget).toEqual({
      type: 'string', required: false,
    });
  });
});
