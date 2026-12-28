import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter, type StorageAdapter } from '@superfunctions/storage';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { beforeEach, onTestFinished, describe, expect, it, vi } from 'vitest';
import { DOCS_POLICY, listObjects } from '../../tests/local-storage-harness.js';
import { createFileFn, type UploadSession } from '../index.js';
import { stitchKey } from '../ids.js';

const firstBucket = 'first bucket, archive';
const retryBucket = 'second bucket';
const currentBucket = 'current';
const owner = { principalId: 'test-owner' };
const body = Buffer.from('test upload');
const { name, ...policy } = DOCS_POLICY;

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'filefn-stitch-bucket-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const targets = [firstBucket, retryBucket, currentBucket];
  await Promise.all(targets.map((target) => mkdir(join(root, target))));
  const database = memoryAdapter();
  const storage = createRoutedStorageAdapter({
    adapters: Object.fromEntries(targets.map((target) => [target, createLocalStorageAdapter({ rootDir: join(root, target) })])),
  });
  const warn = vi.fn();
  const start = (storageTarget?: string, adapter: StorageAdapter = storage) => createFileFn({
    database,
    storage: adapter,
    policies: storageTarget ? [{ ...DOCS_POLICY, storageTarget }] : [],
    observability: { logger: { warn } },
  });
  const app = start(firstBucket);
  const { uploadSessionId } = await app.createUploadSession({
    policy: name, fileName: 'upload.txt', size: body.length, mimeType: 'text/plain',
  }, owner);
  const part = await app.services.uploads.uploadPartBytes(uploadSessionId, 1, body, body.length, owner);
  await app.completeUploadPart({ uploadSessionId, partNumber: 1, ...part }, owner);
  const sessionQuery = {
    model: 'uploadSessions', namespace: 'filefn',
    where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }],
  };
  const readSession = () => database.findOne<UploadSession>(sessionQuery);
  const { storageKey: key } = (await readSession())!;
  const updateSession = (data: Partial<UploadSession>) => database.update({ ...sessionQuery, data });
  const expire = () => updateSession({ expiresAt: new Date(0).toISOString() });
  const move = (storageTarget: string) => app.definePolicy(name, { ...policy, storageTarget });
  const complete = () => app.completeUploadSession({ uploadSessionId }, owner);
  const put = async (target: string, key: string) => {
    const writer = (await storage.openUploadStream!({ target, key, contentType: 'text/plain' })).getWriter();
    await writer.write(body);
    await writer.close();
  };
  const objects = (target: string) => listObjects(join(root, target));
  return { database, storage, warn, start, app, uploadSessionId, key, readSession, updateSession, expire, move, complete, put, objects };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function failStitchStats({ storage, key }: Fixture, onStitch: (key: string) => void | Promise<void>) {
  const stat = storage.statObject.bind(storage);
  return vi.spyOn(storage, 'statObject').mockImplementation(async (input) => {
    const object = await stat(input);
    if (input.key === key || input.key.startsWith(stitchKey(key, ''))) {
      await onStitch(input.key);
      throw new Error('test completed object stat failed');
    }
    return object;
  });
}

// The previous server treats only a literal "retake" as a suffix on the
// current key, then appends the suffixes named by the fourth token.
function previousStitchKeys(key: string, claim: string): string[] {
  const [, nonce, kind, history = ''] = claim.split(' ');
  return [
    kind === 'retake' && nonce ? stitchKey(key, nonce) : key,
    ...history.split(',').filter(Boolean).map((earlier) => stitchKey(key, earlier)),
  ];
}

describe('cleanup of proxy stitches across buckets', () => {
  let fixture: Fixture;
  beforeEach(async () => { fixture = await setup(); });

  it.each([false, true])('deletes a failed stitch in its written bucket after policy drift (retry: %s)', async (retry) => {
    const { app, storage, key, move, complete, put, expire, readSession, objects } = fixture;
    let failures = retry ? 2 : 0;
    const remove = storage.deleteObject.bind(storage);
    const deleted = vi.spyOn(storage, 'deleteObject').mockImplementation(async (input) => {
      if (input.key === key && failures > 0) {
        failures--;
        throw new Error('test delete failure');
      }
      return remove(input);
    });
    failStitchStats(fixture, async () => {
      // This is the same key in a different bucket. Its bytes must survive.
      await put(currentBucket, key);
      move(currentBucket);
    });

    await expect(complete()).rejects.toThrow();
    if (retry) expect(await objects(firstBucket)).toContain(key);
    else expect(await objects(firstBucket)).not.toContain(key);
    await expire();
    if (retry) {
      expect(await app.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
      expect(await readSession()).toMatchObject({ status: 'aborted' });
      expect(await objects(firstBucket)).toContain(key);
    }
    expect(await app.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(await readSession()).toBeNull();
    expect(await objects(firstBucket)).not.toContain(key);
    expect(await objects(currentBucket)).toContain(key);
    expect(deleted).toHaveBeenCalledWith({ key, target: firstBucket });
    expect(deleted).not.toHaveBeenCalledWith({ key, target: currentBucket });
  });

  it.each(['abort', 'publish', 'refuse'] as const)('carries earlier attempts through claim retakes and %s', async (finish) => {
    const { app, uploadSessionId, storage, key, move, complete, put, readSession, objects } = fixture;
    const keys: string[] = [];
    const failedStats = failStitchStats(fixture, (key) => { keys.push(key); });
    const remove = storage.deleteObject.bind(storage);
    let blocked = true;
    const deleted = vi.spyOn(storage, 'deleteObject').mockImplementation(async (input) => {
      if (blocked && keys.includes(input.key)) throw new Error('test delete failure');
      await remove(input);
    });

    await expect(complete()).rejects.toThrow();
    move(retryBucket);
    await put(retryBucket, `${key}.part1`);
    await expect(complete()).rejects.toThrow();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(key);
    expect(previousStitchKeys(key, (await readSession())!.completionClaim!)).toEqual(expect.arrayContaining(keys));
    move(currentBucket);

    failedStats.mockRestore();
    if (finish === 'abort') {
      blocked = false;
      deleted.mockClear();
      await app.services.uploads.abortSession(uploadSessionId, owner);
    } else {
      await put(currentBucket, `${key}.part1`);
      if (finish === 'refuse') {
        const stat = storage.statObject.bind(storage);
        vi.spyOn(storage, 'statObject').mockImplementation(async (input) => {
          const object = await stat(input);
          return input.key.startsWith(stitchKey(key, '')) ? { ...object, size: object.size + 1 } : object;
        });
        blocked = false;
        deleted.mockClear();
        await expect(complete()).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_SIZE_MISMATCH' });
        expect(await readSession()).toMatchObject({ status: 'refused' });
        expect(await objects(currentBucket)).toEqual([]);
      } else {
        await complete();
        const session = (await readSession())!;
        expect(session.completionPublication).toMatchObject({
          unusedKeys: keys,
          unusedKeyTargets: { [keys[0]]: firstBucket, [keys[1]]: retryBucket },
        });
        expect(previousStitchKeys(key, session.completionClaim!)).toEqual(expect.arrayContaining([...keys, session.completionPublication!.storageKey]));
        blocked = false;
        deleted.mockClear();
        await app.cleanupExpiredSessions();
        expect(await objects(currentBucket)).toContain(session.completionPublication!.storageKey);
      }
    }

    expect(await objects(firstBucket)).not.toContain(keys[0]);
    expect(await objects(retryBucket)).not.toContain(keys[1]);
    expect(deleted).toHaveBeenCalledWith({ key: keys[0], target: firstBucket });
    expect(deleted).toHaveBeenCalledWith({ key: keys[1], target: retryBucket });
    for (const key of keys) expect(deleted).not.toHaveBeenCalledWith({ key, target: currentBucket });
  });

  it.each(['publish', 'refuse'] as const)('uses the independently resolved policy for legacy stitches on %s', async (finish) => {
    const { database, storage, key, put, move, updateSession, complete, objects } = fixture;
    const legacyNonce = 'test-legacy';
    const legacyKey = stitchKey(key, legacyNonce);
    await put(retryBucket, legacyKey);
    await put(firstBucket, legacyKey);
    await updateSession({ completionClaim: `${new Date(0).toISOString()} ${legacyNonce} retake` });
    const update = database.update.bind(database);
    vi.spyOn(database, 'update').mockImplementation(async (input) => {
      const updated = await update(input);
      if (input.model === 'uploadSessions' && input.data.status === 'completing') move(retryBucket);
      return updated;
    });
    const deleted = vi.spyOn(storage, 'deleteObject');
    if (finish === 'refuse') {
      const stat = storage.statObject.bind(storage);
      vi.spyOn(storage, 'statObject').mockImplementation(async (input) => {
        const object = await stat(input);
        return input.key.startsWith(stitchKey(key, '')) ? { ...object, size: object.size + 1 } : object;
      });
      await expect(complete()).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_SIZE_MISMATCH' });
    } else {
      await complete();
    }
    expect(await objects(retryBucket)).not.toContain(legacyKey);
    expect(await objects(firstBucket)).toContain(legacyKey);
    expect(deleted).toHaveBeenCalledWith({ key: legacyKey, target: retryBucket });
    expect(deleted).not.toHaveBeenCalledWith({ key: legacyKey, target: firstBucket });
  });

  it.each(['pending', 'published', 'deleted'] as const)('keeps saved stitch buckets through a previous server retake (%s)', async (state) => {
    const { app, storage, key, move, complete, put, expire, readSession, updateSession, objects } = fixture;
    const stitchedKeys: string[] = [];
    failStitchStats(fixture, (key) => { stitchedKeys.push(key); });
    const deleted = vi.spyOn(storage, 'deleteObject').mockRejectedValue(new Error('test delete failure'));
    await expect(complete()).rejects.toThrow();
    move(retryBucket);
    await put(retryBucket, `${key}.part1`);
    await expect(complete()).rejects.toThrow();
    expect(stitchedKeys).toHaveLength(2);

    // The old writer copies history and the prior retake nonce, and drops any following tokens.
    const [, priorNonce, kind, history = ''] = (await readSession())!.completionClaim!.split(' ');
    const carried = [...(history ? history.split(',') : []), ...(kind === 'retake' && priorNonce ? [priorNonce] : [])];
    const oldNonce = 'test-old-retry';
    const claim = `${new Date(0).toISOString()} ${oldNonce} retake ${carried.join(',')}`;
    const oldStitch = stitchKey(key, oldNonce);
    await updateSession(state === 'pending' ? { completionClaim: claim } : {
      status: state === 'deleted' ? 'publishing' : 'completed',
      completionClaim: claim,
      completionPublication: {
        versionId: (await readSession())!.completionVersionId!,
        storageKey: oldStitch,
        checksumSha256Base64: null,
        baseVersionId: null,
        unusedKeys: previousStitchKeys(key, claim).filter((key) => key !== oldStitch),
      },
    });
    move(currentBucket);
    for (const key of [...stitchedKeys, oldStitch]) await put(currentBucket, key);
    if (state === 'deleted') {
      const { fileId } = await complete();
      for (const [index, target] of [firstBucket, retryBucket].entries()) {
        expect(await objects(target)).toContain(stitchedKeys[index]);
      }
      deleted.mockRestore();
      await app.deleteFile({ fileId }, owner);
      expect(await readSession()).toMatchObject({ completionClaim: 'file-deleted' });
    } else {
      deleted.mockRestore();
    }
    await expire();

    expect(await app.cleanupExpiredSessions()).toMatchObject({ deletedSessions: state === 'pending' ? 1 : 0 });
    expect(await objects(firstBucket)).not.toContain(stitchedKeys[0]);
    expect(await objects(retryBucket)).not.toContain(stitchedKeys[1]);
    expect(await objects(currentBucket)).toEqual(expect.arrayContaining(stitchedKeys));
    if (state === 'published') expect(await objects(currentBucket)).toContain(oldStitch);
    else expect(await objects(currentBucket)).not.toContain(oldStitch);
  });

  it('cleans its own failed stitch in the router default when the policy is absent at completion', async () => {
    const { storage, start, uploadSessionId, key, objects } = fixture;
    failStitchStats(fixture, () => undefined);
    const written = vi.spyOn(storage, 'openUploadStream');
    const deleted = vi.spyOn(storage, 'deleteObject');

    await expect(start().completeUploadSession({ uploadSessionId }, owner))
      .rejects.toMatchObject({ code: 'FILEFN_STORAGE_STAT_UNAVAILABLE' });
    expect(written).toHaveBeenCalledWith(expect.objectContaining({ key, target: undefined }));
    expect(await objects(firstBucket)).not.toContain(key);
    expect(deleted).toHaveBeenCalledWith({ key, target: undefined });
  });

  it.each([false, true])('keeps a failed stitch when the implicit route changes (lists physical buckets: %s)', async (listsBuckets) => {
    const { storage, start, uploadSessionId, key, put, expire, readSession, objects, warn } = fixture;
    const route = (implicitBucket: string, target?: string) => {
      if (target === undefined) return implicitBucket;
      if (target === 'docs-alias') return firstBucket;
      throw new Error('unknown test storage target');
    };
    const adapter = (implicitBucket: string): StorageAdapter & { defaultTarget: string; targets?: string[] } => ({
      name: 'test-implicit-default',
      capabilities: storage.capabilities,
      defaultTarget: implicitBucket,
      ...(listsBuckets ? { targets: [firstBucket, currentBucket] } : {}),
      statObject: (input) => storage.statObject({ ...input, target: route(implicitBucket, input.target) }),
      deleteObject: (input) => storage.deleteObject({ ...input, target: route(implicitBucket, input.target) }),
      openUploadStream: (input) => storage.openUploadStream!({ ...input, target: route(implicitBucket, input.target) }),
      openDownloadStream: (input) => storage.openDownloadStream!({ ...input, target: route(implicitBucket, input.target) }),
    });
    failStitchStats(fixture, () => undefined);
    const deleted = vi.spyOn(storage, 'deleteObject').mockRejectedValueOnce(new Error('test delete failure'));
    await expect(start(undefined, adapter(firstBucket)).completeUploadSession({ uploadSessionId }, owner))
      .rejects.toMatchObject({ code: 'FILEFN_STORAGE_STAT_UNAVAILABLE' });
    expect(await objects(firstBucket)).toContain(key);
    const claim = (await readSession())!.completionClaim;
    expect(claim).toBeTruthy();
    await put(currentBucket, key);
    await expire();

    deleted.mockClear();
    expect(await start('docs-alias', adapter(currentBucket)).cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
    expect(await readSession()).toMatchObject({ status: 'aborted', completionClaim: claim });
    expect(await objects(firstBucket)).toContain(key);
    expect(await objects(currentBucket)).toContain(key);
    expect(deleted).not.toHaveBeenCalledWith(expect.objectContaining({ key }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('storage target'), expect.objectContaining({ uploadSessionId }));
  });

  it('deletes a recorded stitch even when its policy is gone after a restart', async () => {
    const { storage, start, key, complete, expire, readSession, objects, warn } = fixture;
    failStitchStats(fixture, () => undefined);
    const deleted = vi.spyOn(storage, 'deleteObject').mockRejectedValueOnce(new Error('test delete failure'));
    await expect(complete()).rejects.toThrow();
    expect(await objects(firstBucket)).toContain(key);
    await expire();

    expect(await start().cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
    expect(await objects(firstBucket)).not.toContain(key);
    expect(deleted).toHaveBeenCalledWith({ key, target: firstBucket });
    expect(await readSession()).toMatchObject({ status: 'aborted' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('storage target'), expect.objectContaining({ policy: name }));
  });

  it('revalidates the policy after a conditional abort of a claim saved without a bucket', async () => {
    const { app, database, storage, key, put, move, updateSession, expire, readSession, objects, warn } = fixture;
    const nonce = 'testnonce001';
    const claim = `${new Date(0).toISOString()} ${nonce} retake`;
    const stitched = stitchKey(key, nonce);
    await put(firstBucket, stitched);
    await updateSession({ status: 'completing', completionClaim: claim });
    await expire();
    const update = database.update.bind(database);
    const moved = vi.spyOn(database, 'update').mockImplementation(async (params) => {
      const result = await update(params);
      if (params.model === 'uploadSessions' && params.data.status === 'aborted') move(currentBucket);
      return result;
    });
    const deleted = vi.spyOn(storage, 'deleteObject');

    expect(await app.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
    expect(await readSession()).toMatchObject({ status: 'aborted', completionClaim: claim });
    expect(await objects(firstBucket)).toContain(stitched);
    expect(deleted).not.toHaveBeenCalledWith(expect.objectContaining({ key: stitched }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('storage target'), expect.objectContaining({ policy: name }));

    moved.mockRestore();
    move(firstBucket);
    expect(await app.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(await objects(firstBucket)).not.toContain(stitched);
  });
});
