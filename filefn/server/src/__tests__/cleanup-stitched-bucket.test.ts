import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wrapWithSchema } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter, type StorageAdapter } from '@superfunctions/storage';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { beforeEach, onTestFinished, describe, expect, it, vi } from 'vitest';
import { DOCS_POLICY, listObjects } from '../../tests/local-storage-harness.js';
import { createEventEmitter, createFileFn, createPolicyRegistry, createUploadSessionService, type UploadSession } from '../index.js';
import { generateFileFnId, stitchKey } from '../ids.js';
import { SERIALIZED_WAIT_TIMEOUT_MS } from '../upload-sessions/file-id.js';

const firstBucket = 'first bucket, archive';
const retryBucket = 'second bucket';
const currentBucket = 'current';
const owner = { principalId: 'test-owner' };
const body = Buffer.from('test upload');
const { name, ...policy } = DOCS_POLICY;
const previousServer = process.env.FILE173_PREVIOUS_SERVER;

async function stage(app: ReturnType<typeof createFileFn>, ctx = owner) {
  const { uploadSessionId } = await app.createUploadSession({
    policy: name, fileName: 'upload.txt', size: body.length, mimeType: 'text/plain',
  }, ctx);
  const part = await app.services.uploads.uploadPartBytes(uploadSessionId, 1, body, body.length, ctx);
  await app.completeUploadPart({ uploadSessionId, partNumber: 1, ...part }, ctx);
  return uploadSessionId;
}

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
  const start = (storageTarget?: string, adapter: StorageAdapter = storage, dedup = false) => createFileFn({
    database,
    storage: adapter,
    dedup: { enabled: dedup },
    policies: storageTarget ? [{ ...DOCS_POLICY, storageTarget }] : [],
    observability: { logger: { warn } },
  });
  const app = start(firstBucket);
  const uploadSessionId = await stage(app);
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
  // An earlier FileFn's dedup pointed the publication at an equal object; the call then stopped.
  const recordDuplicate = async (
    uploadSessionId: string,
    { versionId, storageKey, unusedKey }: { versionId: string; storageKey: string; unusedKey: string },
    data: Partial<UploadSession> = {},
  ) => {
    await put(firstBucket, unusedKey);
    await database.update({
      model: 'uploadSessions', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: {
        ...data,
        status: 'publishing',
        completionClaim: '2020-01-01T00:00:00.000Z testduplicate',
        completionPublication: {
          versionId, storageKey, storageTarget: firstBucket,
          checksumSha256Base64: null, baseVersionId: null,
          unusedKeys: [unusedKey], unusedKeyTargets: { [unusedKey]: firstBucket },
        },
      },
    });
  };
  return { database, storage, warn, start, app, uploadSessionId, key, readSession, updateSession, expire, move, complete, put, objects, recordDuplicate };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function withPersistedBuckets(database: Fixture['database']) {
  return wrapWithSchema(database, {
    uploadSessions: {
      modelName: 'uploadSessions',
      fields: { completionStitchBuckets: { type: 'json', jsonStorageType: 'json-text' } },
    },
  });
}

async function seedLegacyKeyBacklog({ database, readSession }: Fixture) {
  const { id: _id, ...session } = (await readSession())! as UploadSession & { id: string };
  const table = { model: 'uploadSessions', namespace: 'filefn' };
  const expired = { ...session, expiresAt: new Date(0).toISOString(), status: 'completed' };
  const unreadable = Array.from({ length: 900 }, (_, i) => ({
    ...expired,
    uploadSessionId: `test-a-${i}`,
    storageKey: `test-unreadable/${i}`,
    idempotencyKey: `test-key-${i}`,
    idempotencyPayloadHash: 'test-unreadable-payload',
    completionStitchBuckets: '{',
  }));
  const savedRows = await database.createMany<UploadSession>({ ...table, data: unreadable });
  const healthyId = 'test-z-healthy';
  await database.create({ ...table, data: {
    ...expired, uploadSessionId: healthyId,
    idempotencyKey: 'test-healthy-key', idempotencyPayloadHash: 'test-healthy-payload',
  } });
  return { table, unreadable, savedRows, healthyId };
}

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

// Key parser and claim construction from filefn-server-v0.8.4. The fixture
// supplies the time and nonce, and applies the old writer's claim to the row.
function previousStitchKeys(session: Pick<UploadSession, 'uploadMode' | 'storageKey'>, claim: string): string[] {
  const [, nonce, retake, history = ''] = claim.split(' ');
  if (session.uploadMode !== 'proxy') return [session.storageKey];
  return [
    retake === 'retake' && nonce ? stitchKey(session.storageKey, nonce) : session.storageKey,
    ...history.split(',').filter(Boolean).map((nonce) => stitchKey(session.storageKey, nonce)),
  ];
}

function previousClaim(session: Pick<UploadSession, 'completionClaim'>, nonce: string): string {
  let claim = `${new Date(0).toISOString()} ${nonce}`;
  if (session.completionClaim) {
    const [, previousNonce, previousRetake, history] = session.completionClaim.split(' ');
    const nonces = [...(history ? history.split(',') : []), ...(previousRetake === 'retake' && previousNonce ? [previousNonce] : [])];
    claim += nonces.length > 0 ? ` retake ${nonces.join(',')}` : ' retake';
  }
  return claim;
}

function implicitAdapter(storage: StorageAdapter, implicitBucket: string, listsBuckets = false): StorageAdapter {
  const route = (target?: string) => {
    if (target === undefined) return implicitBucket;
    if (target === 'docs-alias') return firstBucket;
    throw new Error('unknown test storage target');
  };
  const adapter = {
    name: 'test-implicit-default',
    capabilities: storage.capabilities,
    defaultTarget: implicitBucket,
    ...(listsBuckets ? { targets: [firstBucket, currentBucket], capabilitiesForTarget: (target: string) => {
      route(target);
      return storage.capabilities;
    } } : {}),
    statObject: (input: Parameters<StorageAdapter['statObject']>[0]) => storage.statObject({ ...input, target: route(input.target) }),
    deleteObject: (input: Parameters<NonNullable<StorageAdapter['deleteObject']>>[0]) => storage.deleteObject!({ ...input, target: route(input.target) }),
    openUploadStream: (input: Parameters<NonNullable<StorageAdapter['openUploadStream']>>[0]) => storage.openUploadStream!({ ...input, target: route(input.target) }),
    openDownloadStream: (input: Parameters<NonNullable<StorageAdapter['openDownloadStream']>>[0]) => storage.openDownloadStream!({ ...input, target: route(input.target) }),
  };
  return adapter;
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

  it.each(['abort', 'publish', 'refuse', ...(previousServer ? ['rollback'] as const : [])] as const)('carries earlier attempts through claim retakes and %s', async (finish) => {
    const { app, database, uploadSessionId, storage, key, move, complete, put, readSession, updateSession, objects } = fixture;
    const keys: string[] = [];
    const failedStats = failStitchStats(fixture, (key) => { keys.push(key); });
    const remove = storage.deleteObject.bind(storage);
    let blocked = true;
    const deleted = vi.spyOn(storage, 'deleteObject').mockImplementation(async (input) => {
      if (blocked && keys.includes(input.key)) throw new Error('test delete failure');
      await remove(input);
    });

    await expect(complete()).rejects.toThrow();
    const first = (await readSession())!;
    expect(previousStitchKeys(first, first.completionClaim!)).toEqual([key]);
    expect(first.completionStitchBuckets).toMatchObject({ plain: { nonce: first.completionClaim!.split(' ')[1], target: firstBucket } });
    const retakeBucket = finish === 'rollback' ? firstBucket : retryBucket;
    if (finish === 'rollback') await updateSession({ completionStitchBuckets: null });
    move(retakeBucket);
    await put(retakeBucket, `${key}.part1`);
    await expect(complete()).rejects.toThrow();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(key);
    const retaken = (await readSession())!;
    expect(previousStitchKeys(retaken, retaken.completionClaim!)).toEqual([keys[1]]);
    expect(retaken.completionStitchBuckets).toMatchObject({
      plain: { nonce: first.completionClaim!.split(' ')[1] }, retakes: { [retaken.completionClaim!.split(' ')[1]]: retakeBucket },
    });
    failedStats.mockRestore();
    if (finish === 'rollback') {
      expect(retaken.completionStitchBuckets!.plain!.target).toBeUndefined();
      const { createFileFn: createPreviousFileFn } = await import(/* @vite-ignore */ previousServer!) as typeof import('../index.js');
      const old = createPreviousFileFn({ database, storage, policies: [{ ...DOCS_POLICY, storageTarget: firstBucket }] });
      const { version } = await old.services.files.importObject({
        ...owner, tenantId: null, policy: name, storageKey: key, fileName: 'imported.txt', mimeType: 'text/plain', size: body.length,
      });
      blocked = false;
      await old.services.uploads.abortSession(uploadSessionId, owner);
      expect(await objects(firstBucket)).toContain(version.storageKey);
      expect(await objects(firstBucket)).not.toContain(keys[1]);
      return;
    }
    expect(retaken.completionStitchBuckets!.plain!.target).toBe(firstBucket);
    move(currentBucket);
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
          unusedKeys: expect.arrayContaining(keys),
          unusedKeyTargets: { [keys[0]]: firstBucket, [keys[1]]: retryBucket },
        });
        expect(session.completionPublication!.unusedKeys).toHaveLength(2);
        expect(previousStitchKeys(session, session.completionClaim!)).toEqual([session.completionPublication!.storageKey, keys[1]]);
        expect(session.completionClaim).toMatch(/^\S+\/\S+ /);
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

  it.each(['publish', 'refuse', 'policy returns'] as const)('uses the independently resolved policy for legacy stitches on %s', async (finish) => {
    const { app, database, storage, key, put, move, updateSession, complete, objects } = fixture;
    const legacyNonce = 'test-legacy';
    const legacyKey = stitchKey(key, legacyNonce);
    await put(retryBucket, legacyKey);
    await put(firstBucket, legacyKey);
    await put(retryBucket, key);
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
    } else if (finish === 'policy returns') {
      const findMany = database.findMany.bind(database);
      const scan = vi.spyOn(database, 'findMany').mockImplementation(async (input) => {
        if (input.model === 'fileVersions' && input.select?.includes('storageKey')) move(firstBucket);
        return findMany(input);
      });
      await complete();
      scan.mockRestore();
      expect(deleted).not.toHaveBeenCalledWith({ key: legacyKey, target: retryBucket });
      expect(await objects(firstBucket)).toContain(legacyKey);
      await app.cleanupExpiredSessions();
      expect(await objects(firstBucket)).not.toContain(legacyKey);
      expect(await objects(retryBucket)).toContain(legacyKey);
      return;
    } else {
      await complete();
    }
    expect(await objects(retryBucket)).not.toContain(key);
    expect(await objects(retryBucket)).not.toContain(legacyKey);
    expect(await objects(firstBucket)).toContain(legacyKey);
    expect(deleted).toHaveBeenCalledWith({ key: legacyKey, target: retryBucket });
    expect(deleted).not.toHaveBeenCalledWith({ key: legacyKey, target: firstBucket });
  });

  it('ends a stale claim without replacing its recorded bucket when admission fails', async () => {
    const { app, database, storage, key, complete, move, expire, readSession, updateSession, objects } = fixture;
    failStitchStats(fixture, () => undefined);
    vi.spyOn(storage, 'deleteObject').mockRejectedValueOnce(new Error('test delete failure'));
    await expect(complete()).rejects.toThrow();
    const session = (await readSession())!;
    const claim = session.completionClaim!.replace(/^\S+/, new Date(0).toISOString());
    await updateSession({ status: 'completing', completionClaim: claim });
    move(currentBucket);
    const findMany = database.findMany.bind(database);
    const parts = vi.spyOn(database, 'findMany').mockImplementation((input) => input.model === 'uploadParts' ? Promise.resolve([]) : findMany(input));
    const release = vi.spyOn(database, 'updateMany').mockRejectedValueOnce(new Error('test release failure'));
    await expect(complete()).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_INCOMPLETE' });
    parts.mockRestore();
    release.mockRestore();
    expect(await readSession()).toMatchObject({ status: 'in_progress', completionClaim: claim, completionStitchBuckets: session.completionStitchBuckets });
    await expire();
    await app.cleanupExpiredSessions();
    expect(await objects(firstBucket)).not.toContain(key);
  });

  it('keeps a failed replacement stitch recorded when its file is deleted', async () => {
    const { app, storage, key, complete, move, expire, readSession, updateSession, objects } = fixture;
    const { fileId } = await app.completeUploadSession({ uploadSessionId: await stage(app) }, owner);
    failStitchStats(fixture, () => undefined);
    vi.spyOn(storage, 'deleteObject').mockRejectedValueOnce(new Error('test delete failure'));
    await expect(complete()).rejects.toThrow();
    const failed = (await readSession())!;
    await updateSession({ fileId });
    move(currentBucket);
    await app.deleteFile({ fileId }, owner);
    expect(await readSession()).toMatchObject({ status: 'aborted', fileId: null, completionStitchBuckets: failed.completionStitchBuckets });
    await expire();
    await app.cleanupExpiredSessions();
    expect(await objects(firstBucket)).not.toContain(key);
  });

  it('keeps a referenced legacy key after a different stitch delays completed cleanup', async () => {
    const { app, database, storage, uploadSessionId, key, move, put, readSession, updateSession, objects } = fixture;
    const legacyKey = stitchKey(key, 'test-legacy');
    const savedKey = stitchKey(key, 'test-recorded');
    const publishedKey = stitchKey(key, 'test-published');
    const parts = () => database.findMany({
      model: 'uploadParts', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
    });
    await put(firstBucket, legacyKey);
    await put(retryBucket, savedKey);
    await put(firstBucket, publishedKey);
    await updateSession({
      status: 'completed',
      completionPublication: {
        versionId: (await readSession())!.completionVersionId!,
        storageKey: publishedKey,
        checksumSha256Base64: null,
        baseVersionId: null,
        unusedKeys: [legacyKey, savedKey],
        unusedKeyTargets: { [savedKey]: retryBucket },
      },
    });

    const remove = storage.deleteObject.bind(storage);
    let failSavedDelete = true;
    const deleted = vi.spyOn(storage, 'deleteObject').mockImplementation(async (input) => {
      if (failSavedDelete && input.key === savedKey && input.target === retryBucket) throw new Error('test delete failure');
      await remove(input);
    });
    expect(await parts()).toHaveLength(1);
    await app.cleanupExpiredSessions();
    expect(deleted).toHaveBeenCalledWith({ key: legacyKey, target: firstBucket });
    expect(deleted).toHaveBeenCalledWith({ key: savedKey, target: retryBucket });
    expect(await objects(firstBucket)).not.toContain(legacyKey);
    expect(await objects(retryBucket)).toContain(savedKey);
    expect(await parts()).toHaveLength(1);

    move(currentBucket);
    const { versionId } = await app.completeUploadSession({ uploadSessionId: await stage(app) }, owner);
    await put(currentBucket, legacyKey);
    await database.update({
      model: 'fileVersions', namespace: 'filefn',
      where: [{ field: 'versionId', operator: 'eq', value: versionId }],
      data: { storageKey: legacyKey },
    });
    failSavedDelete = false;
    await app.cleanupExpiredSessions();
    expect(deleted).not.toHaveBeenCalledWith({ key: legacyKey, target: currentBucket });
    expect(await objects(currentBucket)).toContain(legacyKey);
    expect(await objects(retryBucket)).not.toContain(savedKey);
    expect(await parts()).toHaveLength(0);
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

    const session = (await readSession())!;
    const oldNonce = 'test-old-retry';
    const claim = previousClaim(session, oldNonce);
    const [oldStitch, ...oldHistory] = previousStitchKeys(session, claim);
    expect(oldHistory).toEqual([stitchedKeys[1]]);
    // 0.8.4 includes the predecessor and the plain key in the publication.
    const unusedKeys = [...oldHistory, session.storageKey];
    await updateSession(state === 'pending' ? { completionClaim: claim } : {
      status: state === 'deleted' ? 'publishing' : 'completed',
      completionClaim: claim,
      completionPublication: {
        versionId: (await readSession())!.completionVersionId!,
        storageKey: oldStitch,
        checksumSha256Base64: null,
        baseVersionId: null,
        unusedKeys,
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

  it('saves the named router default for a later sweep and writes with the target omitted', async () => {
    const { storage, start, uploadSessionId, key, objects, expire, readSession } = fixture;
    failStitchStats(fixture, () => undefined);
    const createStream = storage.openUploadStream!.bind(storage);
    const written = vi.spyOn(storage, 'openUploadStream').mockImplementationOnce(async (input) => {
      expect((await readSession())!.completionStitchBuckets).toMatchObject({ plain: { target: firstBucket } });
      return createStream(input);
    });
    const deleted = vi.spyOn(storage, 'deleteObject').mockRejectedValueOnce(new Error('test delete failure'));
    await expect(start().completeUploadSession({ uploadSessionId }, owner))
      .rejects.toMatchObject({ code: 'FILEFN_STORAGE_STAT_UNAVAILABLE' });
    expect(written).toHaveBeenCalledWith(expect.objectContaining({ key, target: undefined }));
    expect(await objects(firstBucket)).toContain(key);
    await expire();
    await start(currentBucket).cleanupExpiredSessions();
    expect(await objects(firstBucket)).not.toContain(key);
    expect(deleted).toHaveBeenCalledWith({ key, target: firstBucket });
    expect(deleted).not.toHaveBeenCalledWith({ key, target: currentBucket });
  });

  it.each(['refuse', 'dedup', 'early refusal'] as const)('cleans up its own unresolved write on %s', async (finish) => {
    const { app, storage, start, uploadSessionId, key, expire, readSession, updateSession, objects } = fixture;
    let existingKey: string | undefined;
    const adapter = implicitAdapter(storage, finish === 'early refusal' ? currentBucket : firstBucket, true);
    const deleted = vi.spyOn(adapter, 'deleteObject');
    const written = vi.spyOn(adapter, 'openUploadStream');
    const fallback = start(undefined, adapter, finish === 'dedup');
    if (finish === 'refuse') {
      const stat = adapter.statObject.bind(adapter);
      vi.spyOn(adapter, 'statObject').mockImplementation(async (input) => {
        const object = await stat(input);
        return input.key === key ? { ...object, size: object.size + 1 } : object;
      });
    } else if (finish === 'dedup') {
      const earlier = start(firstBucket, storage, true);
      const existing = await earlier.completeUploadSession({ uploadSessionId: await stage(earlier) }, owner);
      existingKey = (await earlier.services.files.getVersion(existing.fileId, existing.versionId, owner)).storageKey;
    } else {
      const rival = { principalId: 'test-rival' };
      const { fileId } = await app.completeUploadSession({ uploadSessionId: await stage(app, rival) }, rival);
      await updateSession({ fileId, completionPublication: null });
    }

    const complete = fallback.completeUploadSession({ uploadSessionId }, owner);
    if (finish === 'dedup') {
      await complete;
      // Its target is unknown, so the upload keeps its own object instead of reusing the equal one.
      const publication = (await readSession())!.completionPublication!;
      expect(publication.storageKey).toBe(key);
      expect(publication.unusedKeys).toEqual([]);
      expect(existingKey).not.toBe(key);
      expect(await objects(firstBucket)).toEqual(expect.arrayContaining([existingKey, key]));
      const stored = await storage.openDownloadStream!({ key, target: firstBucket });
      expect(await new Response(stored).text()).toBe(body.toString());
      const deletedKeys = deleted.mock.calls.map(([input]) => input.key);
      expect(deletedKeys).not.toContain(key);
      expect(deletedKeys).not.toContain(existingKey);
      expect(await objects(firstBucket)).not.toContain(`${key}.part1`);
      return;
    }
    else await expect(complete).rejects.toThrow();
    expect(await objects(firstBucket)).not.toContain(key);
    if (finish === 'early refusal') {
      expect(written).not.toHaveBeenCalled();
      expect(deleted).not.toHaveBeenCalledWith({ key, target: undefined });
      expect(await readSession()).toMatchObject({ completionClaim: null, completionStitchBuckets: { nonce: '' } });
      await expire();
      expect(await fallback.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
      expect(await objects(firstBucket)).toContain(`${key}.part1`);
      expect(await app.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
      expect(await objects(firstBucket)).not.toContain(`${key}.part1`);
    } else {
      expect(deleted).toHaveBeenCalledWith({ key, target: undefined });
      expect(await objects(firstBucket)).not.toContain(`${key}.part1`);
    }
  });

  it('does not use a plain-key bucket left behind by another claim', async () => {
    const { storage, app, key, complete, move, put, updateSession, expire, objects } = fixture;
    failStitchStats(fixture, () => undefined);
    const deleted = vi.spyOn(storage, 'deleteObject').mockRejectedValueOnce(new Error('test delete failure'));
    await expect(complete()).rejects.toThrow();
    await updateSession({ completionClaim: `${new Date(0).toISOString()} test-different-claim` });
    move(currentBucket);
    await put(currentBucket, key);
    await expire();
    await app.cleanupExpiredSessions();
    expect(await objects(firstBucket)).toContain(key);
    expect(await objects(currentBucket)).not.toContain(key);
    expect(deleted).toHaveBeenLastCalledWith({ key, target: currentBucket });
  });

  it.each([false, true])('keeps a failed stitch when the implicit route changes (lists physical buckets: %s)', async (listsBuckets) => {
    const { storage, start, uploadSessionId, key, put, expire, readSession, objects, warn } = fixture;
    const adapter = (bucket: string) => implicitAdapter(storage, bucket, listsBuckets);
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

  it.each(['expired', 'completed', 'completed without parts', 'deleted publication'] as const)('isolates unreadable stitch buckets for session state %s', async (state) => {
    const { app, database, storage, key, uploadSessionId, put, expire, updateSession, readSession, objects } = fixture;
    const validId = await stage(app);
    const validQuery = {
      model: 'uploadSessions', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: validId }],
    };
    const expiresAt = new Date(0).toISOString();
    await database.update({ ...validQuery, data: { expiresAt } });
    const { uploadSessionId: validCompletedId } = await app.createUploadSession({
      policy: name, fileName: 'empty.txt', size: 0, mimeType: 'text/plain',
    }, owner);
    const validCompletedQuery = {
      ...validQuery,
      where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: validCompletedId }],
    };
    await database.update({ ...validCompletedQuery, data: {
      expiresAt, status: 'completed', idempotencyKey: 'test-valid-legacy-key', idempotencyPayloadHash: 'test-valid-payload',
    } });
    const claim = `${expiresAt} test-stitch`;
    const corrupt = state === 'completed' ? JSON.stringify({ nonce: 'test-stitch', plain: { nonce: 'test-stitch', target: 42 } }) : '{';
    await put(firstBucket, key);
    await expire();
    await database.update({
      model: 'uploadSessions', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: { completionStitchBuckets: corrupt },
    });
    if (state !== 'expired') {
      await updateSession({
        status: 'completed',
        completionClaim: state === 'deleted publication' ? 'file-deleted' : claim,
        idempotencyKey: 'test-corrupt-legacy-key',
        idempotencyPayloadHash: 'test-corrupt-payload',
      });
    } else {
      await updateSession({ completionClaim: claim });
    }
    if (state === 'completed without parts') {
      await database.deleteMany({
        model: 'uploadParts', namespace: 'filefn',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      });
    }
    const before = await readSession();
    const warn = vi.fn();
    const sweepingApp = createFileFn({
      database: withPersistedBuckets(database),
      storage,
      policies: [{ ...DOCS_POLICY, storageTarget: firstBucket }],
      observability: { logger: { warn } },
    });

    expect(await sweepingApp.cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 0 });
    expect(await database.findOne(validQuery)).toBeNull();
    expect(await database.findOne(validCompletedQuery)).toMatchObject({ idempotencyKey: null, idempotencyPayloadHash: null });
    expect(await readSession()).toEqual(before);
    expect(await objects(firstBucket)).toEqual(expect.arrayContaining([key, `${key}.part1`]));
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('cleanup record could not be read'), expect.objectContaining({ uploadSessionId }),
    );
  });

  it.each([
    { unusedKeys: 'invalid keys' },
    { unusedKeyTargets: { 'test-object': 42 } },
    { versionId: { invalid: true } },
    { baseVersionId: 42 },
    { baseGenerationId: ['test-mark'] },
    { storageKey: { invalid: true } },
  ])('isolates a deleted publication with invalid cleanup data %j', async (invalidFields) => {
    const { app, database, key, uploadSessionId, put, updateSession, readSession, objects, warn } = fixture;
    const healthyId = await stage(app);
    await database.update({
      model: 'uploadSessions', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: healthyId }],
      data: { expiresAt: new Date(0).toISOString() },
    });
    await put(firstBucket, key);
    await updateSession({
      status: 'completed',
      completionClaim: 'file-deleted',
      completionPublication: {
        versionId: 'test-version', storageKey: stitchKey(key, 'test-published'), unusedKeys: [key], ...invalidFields,
      } as unknown as UploadSession['completionPublication'],
    });
    await database.deleteMany({
      model: 'uploadParts', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
    });
    const before = await readSession();

    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 0 });
    expect(await readSession()).toEqual(before);
    expect(await objects(firstBucket)).toContain(key);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('cleanup record could not be read'), expect.objectContaining({ uploadSessionId }),
    );
  });

  it.each<[string, { unusedKeys?: string[] | null }, boolean]>([
    ['keeps', {}, true],
    ['keeps', { unusedKeys: null }, true],
    ['still cleans up', { unusedKeys: [] }, false],
  ])('%s the parts of a deleted publication with unused keys %j', async (_action, unusedKeys, kept) => {
    const { app, database, key, uploadSessionId, put, updateSession, readSession, objects, warn } = fixture;
    const healthyId = await stage(app);
    const session = (id: string) => ({
      namespace: 'filefn', where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: id }],
    });
    await database.update({ ...session(healthyId), model: 'uploadSessions', data: { expiresAt: new Date(0).toISOString() } });
    const retry = stitchKey(key, 'test-retry');
    await put(firstBucket, retry);
    await updateSession({
      status: 'completed',
      completionClaim: 'file-deleted',
      completionStitchBuckets: { nonce: 'test-published', retakes: { 'test-retry': firstBucket, 'test-published': firstBucket } },
      completionPublication: {
        versionId: 'test-version', storageKey: stitchKey(key, 'test-published'),
        checksumSha256Base64: null, baseVersionId: null, ...unusedKeys,
      } as unknown as UploadSession['completionPublication'],
    });
    const before = await readSession();

    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 0 });
    expect(await database.findOne({ ...session(healthyId), model: 'uploadSessions' })).toBeNull();
    expect(await readSession()).toEqual(before);
    expect(await database.findMany({ ...session(uploadSessionId), model: 'uploadParts' })).toHaveLength(kept ? 1 : 0);
    expect((await objects(firstBucket)).sort()).toEqual(kept ? [`${key}.part1`, retry].sort() : [retry]);
    expect(warn.mock.calls).toEqual(kept ? [[
      expect.stringContaining('cleanup record could not be read'), expect.objectContaining({ uploadSessionId }),
    ]] : []);
  });

  it.each([[42], [[42]], ['invalid marks']])('isolates an expired refused publication with invalid prior generation marks %j', async (marks) => {
    const { app, database, key, uploadSessionId, put, updateSession, readSession, objects, warn } = fixture;
    const healthyId = await stage(app);
    const healthyQuery = {
      model: 'uploadSessions', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: healthyId }],
    };
    const expiresAt = new Date(0).toISOString();
    await database.update({ ...healthyQuery, data: { expiresAt } });
    await put(firstBucket, key);
    await updateSession({
      expiresAt,
      status: 'refused',
      completionClaim: `${expiresAt} test-refused`,
      fileId: 'test-refused-file',
      completionPublication: {
        versionId: 'test-refused-version',
        storageKey: key,
        checksumSha256Base64: null,
        baseVersionId: null,
        unusedKeys: [key],
        priorCreationGenerationIds: marks as unknown as string[],
      },
    });
    const before = await readSession();

    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 0 });
    expect(await database.findOne(healthyQuery)).toBeNull();
    expect(await readSession()).toEqual(before);
    expect(await objects(firstBucket)).toEqual(expect.arrayContaining([key, `${key}.part1`]));
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('cleanup record could not be read'), expect.objectContaining({ uploadSessionId }),
    );
  });

  it.each([
    { createdGenerationId: { invalid: true } },
    { storageKey: null },
  ])('skips database and storage cleanup for a refused publication with invalid data %j', async (invalidFields) => {
    const { app, database, storage, key, put, updateSession, readSession, objects, uploadSessionId, warn } = fixture;
    await put(firstBucket, key);
    await updateSession({
      status: 'refused',
      fileId: 'test-refused-file',
      expiresAt: new Date(0).toISOString(),
      completionClaim: `${new Date(0).toISOString()} test-refused`,
      completionPublication: {
        versionId: 'test-refused-version', storageKey: key, checksumSha256Base64: null,
        baseVersionId: null, unusedKeys: [], ...invalidFields,
      } as unknown as UploadSession['completionPublication'],
    });
    const before = await readSession();
    const deleteRows = vi.spyOn(database, 'deleteMany');
    const deleteObject = vi.spyOn(storage, 'deleteObject');
    warn.mockClear();

    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 0, abortedMultipart: 0 });
    expect(deleteRows).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
    expect(await readSession()).toEqual(before);
    expect(await objects(firstBucket)).toEqual(expect.arrayContaining([key, `${key}.part1`]));
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('cleanup record could not be read'), expect.objectContaining({ uploadSessionId }),
    );
  });

  it('keeps both confirmed removals when sweeps retire different stitches concurrently', async () => {
    const { app, start, storage, database, key, uploadSessionId, put, updateSession, readSession, objects } = fixture;
    const retry = stitchKey(key, 'test-retry');
    await put(firstBucket, key);
    await put(firstBucket, retry);
    await updateSession({
      status: 'completed',
      completionClaim: 'file-deleted',
      completionPublication: {
        versionId: 'test-version', storageKey: stitchKey(key, 'test-published'),
        checksumSha256Base64: null, baseVersionId: null, unusedKeys: [key, retry],
        unusedKeyTargets: { [key]: firstBucket, [retry]: firstBucket },
      },
    });
    await database.deleteMany({
      model: 'uploadParts', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
    });

    const reachedUpdate = Promise.withResolvers<boolean>();
    const resumeUpdate = Promise.withResolvers<void>();
    const update = database.updateMany.bind(database);
    vi.spyOn(database, 'updateMany').mockImplementationOnce(async (params) => {
      reachedUpdate.resolve(true);
      await resumeUpdate.promise;
      return update(params);
    });
    const remove = storage.deleteObject!.bind(storage);
    const deleted = vi.spyOn(storage, 'deleteObject').mockImplementation(async (input) => {
      if (input.key === retry) throw new Error('test retry stitch delete failure');
      return remove(input);
    });
    const firstSweep = app.cleanupExpiredSessions();
    try {
      expect(await Promise.race([reachedUpdate.promise, firstSweep.then(() => false)])).toBe(true);
      deleted.mockImplementation(async (input) => {
        if (input.key === key) throw new Error('test plain stitch delete failure');
        return remove(input);
      });
      await start(firstBucket).cleanupExpiredSessions();
      expect(await readSession()).toMatchObject({ completionPublication: { unusedKeys: [key] } });
    } finally {
      resumeUpdate.resolve();
      await firstSweep;
    }

    expect(await readSession()).toMatchObject({ completionClaim: 'file-deleted', completionPublication: { unusedKeys: [] } });
    expect(await objects(firstBucket)).not.toContain(key);
    expect(await objects(firstBucket)).not.toContain(retry);
  });

  it.each<[string, (key: string, otherKey: string) => string, boolean]>([
    ['another running upload’s part', (_key, otherKey) => `${otherKey}.part1`, true],
    ['a key that only begins with the same characters', (key) => `${key}0`, false],
    ['a stitch of a key that only begins with the same characters', (key) => stitchKey(`${key}0`, 'test-retry'), false],
  ])('keeps %s listed by a deleted publication and removes its own stitches', async (_case, foreignKey, hasPart) => {
    const { app, database, storage, key, uploadSessionId, put, updateSession, readSession, objects, warn } = fixture;
    const rows = (model: string, id: string) => ({
      model, namespace: 'filefn', where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: id }],
    });
    const otherId = await stage(app);
    const other = (await database.findOne<UploadSession>(rows('uploadSessions', otherId)))!;
    const foreign = foreignKey(key, other.storageKey);
    const retakes = [stitchKey(key, 'test-first'), stitchKey(key, 'test-second')];
    const own = [key, ...retakes];
    for (const saved of hasPart ? own : [...own, foreign]) await put(firstBucket, saved);
    await updateSession({
      status: 'completed',
      completionClaim: 'file-deleted',
      completionPublication: {
        versionId: 'test-version', storageKey: stitchKey(key, 'test-published'),
        checksumSha256Base64: null, baseVersionId: null, unusedKeys: [foreign, ...own],
        unusedKeyTargets: Object.fromEntries([foreign, ...own].map((saved) => [saved, firstBucket])),
      },
    });
    await database.deleteMany(rows('uploadParts', uploadSessionId));
    const deleted = vi.spyOn(storage, 'deleteObject');
    const lookups = vi.spyOn(database, 'findMany');
    const referenceLookups = () => lookups.mock.calls.filter(([{ model }]) => model === 'fileVersions');
    const updates = vi.spyOn(database, 'updateMany');
    const kept = [[expect.stringContaining('not confirmed as this upload'), { uploadSessionId, keptKeys: 1 }]];
    warn.mockClear();

    await app.cleanupExpiredSessions();
    expect(await objects(firstBucket)).toContain(foreign);
    for (const saved of own) expect(await objects(firstBucket)).not.toContain(saved);
    expect(deleted.mock.calls.map(([input]) => input.key).sort()).toEqual([...own].sort());
    expect(referenceLookups()).toHaveLength(1);
    expect(warn.mock.calls).toEqual(kept);
    expect(await database.findMany(rows('uploadParts', otherId))).toHaveLength(1);
    const after = await readSession();
    expect(after).toMatchObject({ completionClaim: 'file-deleted', completionPublication: { unusedKeys: [foreign] } });

    for (const spy of [deleted, lookups, updates, warn]) spy.mockClear();
    await app.cleanupExpiredSessions();
    expect(await objects(firstBucket)).toContain(foreign);
    expect(deleted).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
    expect(referenceLookups()).toHaveLength(0);
    expect(await readSession()).toEqual(after);
    expect(warn.mock.calls).toEqual(kept);
  });

  it('keeps another upload’s object whose custom key continues this upload’s key like a stitch', async () => {
    const { app, database, key, uploadSessionId, put, updateSession, readSession, objects, warn } = fixture;
    app.definePolicy(name, {
      ...policy, storageTarget: firstBucket, storagePath: ({ versionId }) => stitchKey(key, versionId),
    });
    const otherId = await stage(app);
    const other = (await database.findOne<UploadSession>({
      model: 'uploadSessions', namespace: 'filefn', where: [{ field: 'uploadSessionId', operator: 'eq', value: otherId }],
    }))!;
    expect(other.storageKey.startsWith(stitchKey(key, 'ver_'))).toBe(true);
    const foreign = `${other.storageKey}.part1`;
    const retry = stitchKey(key, 'test-retry');
    await put(firstBucket, retry);
    const unusedKeys = [foreign, retry];
    await updateSession({
      status: 'completed',
      completionClaim: 'file-deleted',
      completionPublication: {
        versionId: 'test-version', storageKey: stitchKey(key, 'test-published'), checksumSha256Base64: null,
        baseVersionId: null, unusedKeys, unusedKeyTargets: { [foreign]: firstBucket, [retry]: firstBucket },
      },
    });
    await database.deleteMany({
      model: 'uploadParts', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
    });

    await app.cleanupExpiredSessions();

    expect(await objects(firstBucket)).toContain(foreign);
    expect(await objects(firstBucket)).not.toContain(retry);
    expect(await readSession()).toMatchObject({ completionPublication: { unusedKeys: [foreign] } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not confirmed as this upload'), { uploadSessionId, keptKeys: 1 });
  });

  it.each(['file-deleted', null])('keeps another upload’s part while it cleans up a completed upload with part rows (claim: %s)', async (completionClaim) => {
    const { app, database, storage, key, uploadSessionId, put, updateSession, readSession, objects, warn } = fixture;
    const partRows = async () => (await database.findMany<{ uploadSessionId: string }>({
      model: 'uploadParts', namespace: 'filefn', where: [],
    })).map((row) => row.uploadSessionId);
    const known = new Set(await objects(firstBucket));
    const otherId = await stage(app);
    const [foreign] = (await objects(firstBucket)).filter((object) => !known.has(object));
    const own = [key, stitchKey(key, 'test-retry')];
    for (const saved of own) await put(firstBucket, saved);
    await updateSession({
      status: 'completed', completionClaim, completionPublication: {
        versionId: 'test-version', storageKey: stitchKey(key, 'test-published'), checksumSha256Base64: null, baseVersionId: null,
        unusedKeys: [...own, foreign], unusedKeyTargets: Object.fromEntries([...own, foreign].map((saved) => [saved, firstBucket])),
      },
    });
    expect((await partRows()).sort()).toEqual([uploadSessionId, otherId].sort());
    const deleted = vi.spyOn(storage, 'deleteObject');
    const updates = vi.spyOn(database, 'updateMany');
    warn.mockClear();

    await app.cleanupExpiredSessions();
    expect(await objects(firstBucket)).toEqual([foreign]);
    expect(await partRows()).toEqual([otherId]);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('not confirmed as this upload'), { uploadSessionId, keptKeys: 1 }]]);

    // A deleted file's record still lists the upload's own keys, which the
    // second sweep retires. Nothing is left to do for the kept key.
    await app.cleanupExpiredSessions();
    expect(deleted.mock.calls.map(([input]) => input.key)).not.toContain(foreign);
    expect(updates).toHaveBeenCalledTimes(completionClaim ? 1 : 0);
    const after = await readSession();
    expect(after!.completionPublication!.unusedKeys).toEqual(completionClaim ? [foreign] : [...own, foreign]);
    for (const spy of [deleted, updates]) spy.mockClear();
    await app.cleanupExpiredSessions();
    expect(deleted).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
    expect(await readSession()).toEqual(after);
    expect(await objects(firstBucket)).toEqual([foreign]);
  });

  it('resumes the bounded legacy key scan past unreadable sessions on the next sweep', async () => {
    const { database, storage, readSession } = fixture;
    const { id: _id, ...session } = (await readSession())! as UploadSession & { id: string };
    const table = { model: 'uploadSessions', namespace: 'filefn' };
    const expired = { ...session, expiresAt: new Date(0).toISOString(), status: 'completed', idempotencyPayloadHash: 'test-payload' };
    // Fill the first sweep's ten batches of 90 with unreadable rows.
    await database.createMany({
      ...table,
      data: Array.from({ length: 900 }, (_, i) => ({
        ...expired,
        uploadSessionId: `test-a-${i}`,
        idempotencyKey: `test-key-${i}`,
        completionStitchBuckets: '{',
      })),
    });
    const healthy = { ...table, where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: 'test-z-healthy' }] };
    await database.create({
      ...table,
      data: { ...expired, uploadSessionId: 'test-z-healthy', idempotencyKey: 'test-healthy-key' },
    });
    const sweep = createFileFn({ database: withPersistedBuckets(database), storage, policies: [DOCS_POLICY] });

    await sweep.cleanupExpiredSessions();
    expect(await database.findOne(healthy)).toMatchObject({ idempotencyKey: 'test-healthy-key' });
    await sweep.cleanupExpiredSessions();
    expect(await database.findOne(healthy)).toMatchObject({ idempotencyKey: null, idempotencyPayloadHash: null });
    expect(await database.findMany({ ...table, where: [{ field: 'idempotencyKey', operator: 'ne', value: null }] })).toHaveLength(900);
  });

  it('advances the bounded legacy key scan when every sweep starts a fresh server', async () => {
    const { database, storage, put, objects } = fixture;
    const { table, unreadable, savedRows, healthyId } = await seedLegacyKeyBacklog(fixture);
    for (const row of unreadable) await put(firstBucket, row.storageKey);
    const scans = vi.spyOn(database, 'findMany');

    for (let sweep = 0; sweep < 2; sweep++) {
      vi.resetModules();
      const { createFileFn: startFreshServer } = await import('../index.js');
      scans.mockClear();
      await startFreshServer({ database: withPersistedBuckets(database), storage, policies: [DOCS_POLICY] })
        .cleanupExpiredSessions();
      const batches = scans.mock.calls.map(([query]) => query).filter((query) =>
        query.model === table.model && query.orderBy?.some(({ field }) => field === 'uploadSessionId'),
      );
      expect(batches.length).toBeGreaterThan(0);
      expect(batches.length).toBeLessThanOrEqual(10);
      for (const { limit } of batches) expect(limit).toBeLessThanOrEqual(90);
    }

    const rows = await database.findMany<UploadSession>(table);
    expect(rows).toHaveLength(unreadable.length + 2);
    expect(rows.find(({ uploadSessionId }) => uploadSessionId === healthyId))
      .toMatchObject({ idempotencyKey: null, idempotencyPayloadHash: null });
    const unreadableIds = new Set(unreadable.map(({ uploadSessionId }) => uploadSessionId));
    expect(rows.filter(({ uploadSessionId }) => unreadableIds.has(uploadSessionId)))
      .toEqual(savedRows);
    const stored = new Set(await objects(firstBucket));
    expect(unreadable.filter(({ storageKey }) => !stored.has(storageKey))).toEqual([]);
  });

  it('advances after a stalled checkpoint insert and retires both checkpoints if it resumes', async () => {
    const { database, storage } = fixture;
    const { table, healthyId } = await seedLegacyKeyBacklog(fixture);
    const checkpoints = () => database.findMany<UploadSession>({ ...table,
      where: [{ field: 'scopedIdempotencyKey', operator: 'eq', value: 'filefn:legacy-key-sweep' }],
    });
    const start = () => createFileFn({ database: withPersistedBuckets(database), storage, policies: [DOCS_POLICY] });
    const create = database.create.bind(database);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(database, 'create').mockImplementationOnce(async (input) => {
      markStarted();
      await stalled;
      return create(input);
    });

    const first = start().cleanupExpiredSessions();
    await started;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const retry = start().cleanupExpiredSessions();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS);
      expect(await checkpoints()).toHaveLength(1);
    } finally {
      release();
      await Promise.all([first, retry]).finally(() => vi.useRealTimers());
    }

    // The memory adapter does not enforce the unique marker. Both completed
    // inserts must be harmless and independently retired when the scan wraps.
    expect(await checkpoints()).toHaveLength(2);
    await start().cleanupExpiredSessions();
    const healthy = await database.findOne({ ...table,
      where: [{ field: 'uploadSessionId', operator: 'eq', value: healthyId }],
    });
    expect(healthy).toMatchObject({ idempotencyKey: null, idempotencyPayloadHash: null });
    expect(await checkpoints()).toHaveLength(1);
    await start().cleanupExpiredSessions();
    expect(await checkpoints()).toHaveLength(0);
  });

  it('preserves a live upload whose custom ID matches the old sweep cursor ID', async () => {
    const { app, database, storage } = fixture;
    const customId = 'filefn:legacy-key-sweep';
    const uploads = createUploadSessionService({
      db: database,
      storage,
      policies: createPolicyRegistry([{ ...DOCS_POLICY, storageTarget: firstBucket }]),
      events: createEventEmitter(),
      generateId: () => customId,
    });
    const { uploadSessionId } = await uploads.createSession({
      policy: name, fileName: 'custom.txt', size: body.length, mimeType: 'text/plain',
    }, owner);
    expect(uploadSessionId).toBe(customId);
    const part = await uploads.uploadPartBytes(uploadSessionId, 1, body, body.length, owner);
    await uploads.completePart(uploadSessionId, 1, part.etag, part.size, owner);
    const query = {
      model: 'uploadSessions', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }],
    };
    const before = await database.findOne<UploadSession>(query);

    await app.cleanupExpiredSessions();

    expect(await database.findOne<UploadSession>(query)).toEqual(before);
    await expect(uploads.completeSession(uploadSessionId, owner)).resolves.toMatchObject({
      uploadSessionId, versionId: before!.completionVersionId,
    });
  });

  it('describes unconfirmed legacy cleanup during a live abort', async () => {
    const { start, uploadSessionId, key, put, updateSession, readSession, objects, warn } = fixture;
    const claim = previousClaim({ completionClaim: null }, 'test-legacy');
    await put(firstBucket, key);
    await updateSession({ completionClaim: claim });

    await start().services.uploads.abortSession(uploadSessionId, owner);

    expect(warn).toHaveBeenCalledWith('Upload cleanup deferred: its storage target could not be confirmed',
      expect.objectContaining({ uploadSessionId }));
    expect(await readSession()).toMatchObject({ status: 'aborted', completionClaim: claim });
    expect(await objects(firstBucket)).toContain(key);
  });

  it.each([false, true])('recovers an earlier publisher’s unused stitches after file deletion (referenced copy: %s)', async (referenced) => {
    const { app, database, storage, key, uploadSessionId, move, complete, put, readSession, updateSession, objects } = fixture;
    const failedStats = failStitchStats(fixture, () => undefined);
    const failedDelete = vi.spyOn(storage, 'deleteObject').mockRejectedValue(new Error('test delete failure'));
    await expect(complete()).rejects.toThrow();
    move(retryBucket);
    await put(retryBucket, `${key}.part1`);
    await expect(complete()).rejects.toThrow();
    const saved = (await readSession())!.completionStitchBuckets!;
    const unusedRetry = stitchKey(key, saved.nonce);
    expect(await objects(firstBucket)).toContain(key);
    expect(await objects(retryBucket)).toContain(unusedRetry);

    failedStats.mockRestore();
    const { fileId } = await complete();
    const publication = (await readSession())!.completionPublication!;
    expect(publication).toMatchObject({ finishedBy: expect.any(String), unusedKeys: expect.arrayContaining([key, unusedRetry]) });
    // 0.8.4 finished the journal without bucket data and dropped the part
    // rows before attempting the unused deletes. The earlier snapshot stays.
    await updateSession({ completionStitchBuckets: saved, completionPublication: { ...publication, unusedKeyTargets: undefined } });
    await database.deleteMany({
      model: 'uploadParts', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
    });
    failedDelete.mockRestore();
    await app.deleteFile({ fileId }, owner);
    expect(await readSession()).toMatchObject({ status: 'completed', completionClaim: 'file-deleted' });
    move(currentBucket);
    await put(currentBucket, key);
    await put(currentBucket, unusedRetry);
    if (referenced) {
      const live = await app.completeUploadSession({ uploadSessionId: await stage(app) }, owner);
      const version = await app.services.files.getVersion(live.fileId, live.versionId, owner);
      const query = {
        model: 'fileVersions', namespace: 'filefn',
        where: [{ field: 'versionId', operator: 'eq' as const, value: live.versionId }],
      };
      await database.update({ ...query, data: { storageKey: key } });
      expect(await app.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
      expect(await objects(firstBucket)).toContain(key);
      expect(await objects(retryBucket)).not.toContain(unusedRetry);
      expect(await readSession()).toMatchObject({
        completionClaim: 'file-deleted',
        completionPublication: { unusedKeys: expect.arrayContaining([key, unusedRetry]) },
      });
      await database.update({ ...query, data: { storageKey: version.storageKey } });
    }

    expect(await app.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
    expect(await objects(firstBucket)).not.toContain(key);
    expect(await objects(retryBucket)).not.toContain(unusedRetry);
    expect(await objects(currentBucket)).toEqual(expect.arrayContaining([key, unusedRetry]));
    expect(await readSession()).toMatchObject({ completionClaim: 'file-deleted', completionPublication: { unusedKeys: [] } });
  });

  it.each(['before cleanup', 'before removing the file row'])(
    'preserves a swept stitch journal when an overlapping delete was held %s', async (heldAt) => {
      const { app, database, storage, key, complete, put, readSession, updateSession, objects } = fixture;
      const { fileId } = await complete();
      const unused = stitchKey(key, 'test-unused');
      await put(firstBucket, unused);
      const publication = (await readSession())!.completionPublication!;
      await updateSession({ completionPublication: {
        ...publication, unusedKeys: [unused], unusedKeyTargets: { [unused]: firstBucket },
      } });

      const reachedMark = Promise.withResolvers<boolean>();
      const resumeMark = Promise.withResolvers<void>();
      let held = false;
      const update = database.update.bind(database);
      vi.spyOn(database, 'update').mockImplementation(async (params) => {
        if (!held && params.model === 'uploadSessions' && params.data.completionPublication?.fileDeleted &&
          (params.data.completionClaim === 'file-deleted') === (heldAt === 'before removing the file row')) {
          held = true;
          reachedMark.resolve(true);
          await resumeMark.promise;
        }
        return update(params);
      });
      const remove = vi.spyOn(storage, 'deleteObject');
      const first = app.deleteFile({ fileId }, owner);
      let afterSweep: UploadSession | null = null;
      try {
        expect(await Promise.race([reachedMark.promise, first.then(() => false)])).toBe(true);
        await app.deleteFile({ fileId }, owner);
        expect(await readSession()).toMatchObject({
          completionClaim: 'file-deleted',
          completionPublication: { fileDeleted: true, fileDeletedAt: expect.any(String), unusedKeys: [unused] },
        });
        await app.cleanupExpiredSessions();
        expect(remove).toHaveBeenCalledWith({ key: unused, target: firstBucket });
        expect(await objects(firstBucket)).not.toContain(unused);
        afterSweep = await readSession();
        expect(afterSweep).toMatchObject({ completionPublication: { unusedKeys: [] } });
      } finally {
        resumeMark.resolve();
        await first;
      }
      expect(await readSession()).toEqual(afterSweep);
      remove.mockClear();
      await app.cleanupExpiredSessions();
      expect(remove).not.toHaveBeenCalled();
    },
  );

  describe.each(['proxy', 'multipart-signed-url'])('legacy %s deduplication', (uploadMode) => {
    it.each(['no other user', 'aliased live version', 'unfinished publication'])('keeps the object with %s', async (use) => {
      const { start, database, storage, key, complete, updateSession, put, warn, recordDuplicate } = fixture;
      const app = start(firstBucket, storage, true);
      const original = await app.completeUploadSession({ uploadSessionId: await stage(app) }, owner);
      const source = await app.services.files.getVersion(original.fileId, original.versionId, owner);
      const uploadSessionId = await stage(app);
      const query = {
        model: 'uploadSessions', namespace: 'filefn', where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }],
      };
      const staged = (await database.findOne<UploadSession>(query))!;
      let storageKey = staged.storageKey;
      if (use === 'aliased live version') {
        await complete();
        // The earlier custom path could spell the same storage-local object differently.
        storageKey = key.replace('/', '//');
      } else if (use === 'unfinished publication') {
        storageKey = key;
        await updateSession({
          status: 'publishing', completionVersionId: null, completionClaim: `${new Date(0).toISOString()} test-resumed`,
          completionPublication: {
            versionId: staged.completionVersionId!, storageKey, storageTarget: firstBucket,
            checksumSha256Base64: null, baseVersionId: null, unusedKeys: [],
          },
        });
      }
      // That server chose the version ID at completion, so the key does not contain it.
      await recordDuplicate(uploadSessionId, {
        versionId: generateFileFnId('ver'), storageKey: source.storageKey, unusedKey: storageKey,
      }, {
        storageKey, completionVersionId: null, uploadMode,
        uploadtarget: uploadMode === 'multipart-signed-url' ? firstBucket : null,
      });
      if (uploadMode === 'proxy') await put(firstBucket, `${storageKey}.part1`);

      // Keep the part rows through completion so the first sweep retries the
      // completed session. After deleteFile, the journal drives the second sweep.
      const deleteMany = database.deleteMany.bind(database);
      const holdParts = vi.spyOn(database, 'deleteMany').mockImplementation(async (params) => {
        if (params.model === 'uploadParts') throw new Error('test part row cleanup failure');
        return deleteMany(params);
      });
      const completed = await app.completeUploadSession({ uploadSessionId }, owner);
      holdParts.mockRestore();
      expect(await app.services.files.getVersion(completed.fileId, completed.versionId, owner)).toMatchObject({ storageKey: source.storageKey });
      expect(await database.findOne(query)).toMatchObject({
        completionVersionId: completed.versionId, completionPublication: { unusedKeys: [storageKey] },
      });
      expect(warn).toHaveBeenCalledWith('Saved stitches kept: an older upload may have left an unused object', {
        uploadSessionId, keptKeys: 1,
      });

      const readObject = async (objectKey: string) => new Response(
        await storage.openDownloadStream!({ key: objectKey, target: firstBucket }),
      ).text();
      await expect(readObject(storageKey)).resolves.toBe(body.toString());
      await app.cleanupExpiredSessions();
      await expect(readObject(storageKey)).resolves.toBe(body.toString());
      await app.deleteFile({ fileId: completed.fileId }, owner);
      await app.cleanupExpiredSessions();
      await expect(readObject(storageKey)).resolves.toBe(body.toString());
      if (use === 'unfinished publication') {
        const resumed = await complete();
        expect(await app.services.files.getVersion(resumed.fileId, resumed.versionId, owner)).toMatchObject({ storageKey: key });
      }
      if (use !== 'no other user') await expect(readObject(key)).resolves.toBe(body.toString());
    });
  });

  it('keeps a legacy proxy key still referenced by a live version after deduplication', async () => {
    const { start, storage, key, complete, put, objects, recordDuplicate } = fixture;
    const live = await complete();
    const app = start(firstBucket, storage, true);
    const source = await app.completeUploadSession({ uploadSessionId: await stage(app) }, owner);
    const sourceVersion = await app.services.files.getVersion(source.fileId, source.versionId, owner);
    const uploadSessionId = await stage(app);
    // An old custom path could reuse a live key without recording a version ID.
    await recordDuplicate(uploadSessionId, {
      versionId: generateFileFnId('ver'), storageKey: sourceVersion.storageKey, unusedKey: key,
    }, { storageKey: key, completionVersionId: null });
    await put(firstBucket, `${key}.part1`);
    const deleted = vi.spyOn(storage, 'deleteObject');

    const completed = await app.completeUploadSession({ uploadSessionId }, owner);
    const published = await app.services.files.getVersion(completed.fileId, completed.versionId, owner);
    const liveVersion = await app.services.files.getVersion(live.fileId, live.versionId, owner);

    expect(sourceVersion.storageKey).not.toBe(key);
    expect(published.storageKey).toBe(sourceVersion.storageKey);
    expect(liveVersion.storageKey).toBe(key);
    expect(await objects(firstBucket)).toContain(key);
    expect(deleted).not.toHaveBeenCalledWith({ key, target: firstBucket });
  });

  it('cleans up valid stitches when a resumed publication also lists a non-string key', async () => {
    const { database, uploadSessionId, key, complete, put, readSession, updateSession, objects } = fixture;
    const unused = stitchKey(key, 'test-unused');
    await put(firstBucket, key);
    await put(firstBucket, unused);
    await updateSession({
      status: 'publishing', completionClaim: `${new Date(0).toISOString()} test-resumed`,
      completionPublication: {
        versionId: (await readSession())!.completionVersionId!, storageKey: key, storageTarget: firstBucket,
        checksumSha256Base64: null, baseVersionId: null,
        unusedKeys: [null, unused] as unknown as string[], unusedKeyTargets: { [unused]: firstBucket },
      },
    });

    await complete();

    expect(await objects(firstBucket)).toEqual([key]);
    expect(await database.findMany({ model: 'uploadParts', namespace: 'filefn', where: [
      { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
    ] })).toHaveLength(0);
  });

  it('reports a foreign key without a saved bucket on each sweep while keeping its journal', async () => {
    const { app, database, storage, key, uploadSessionId, updateSession, readSession, put, objects, warn } = fixture;
    const foreign = 'test-foreign-object';
    await put(firstBucket, foreign);
    await updateSession({
      status: 'completed', completionClaim: 'file-deleted', completionPublication: {
        versionId: 'test-version', storageKey: key, checksumSha256Base64: null, baseVersionId: null, unusedKeys: [foreign],
      },
    });
    await database.deleteMany({ model: 'uploadParts', namespace: 'filefn', where: [
      { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
    ] });
    const before = await readSession();
    const remove = vi.spyOn(storage, 'deleteObject');
    const update = vi.spyOn(database, 'update');
    const updateMany = vi.spyOn(database, 'updateMany');
    warn.mockClear();

    for (let sweep = 0; sweep < 2; sweep++) {
      await app.cleanupExpiredSessions();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('not confirmed as this upload'), { uploadSessionId, keptKeys: 1 },
      );
      warn.mockClear();
    }
    expect(remove).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(await readSession()).toEqual(before);
    expect(await objects(firstBucket)).toContain(foreign);
  });

  it.each(['storage delete', 'part lookup'] as const)('names the unused zero-byte dedup stitch after a failed %s', async (failure) => {
    const { start, storage, database, objects, put, warn, recordDuplicate } = fixture;
    const app = start(firstBucket, storage, true);
    const upload = { policy: name, fileName: 'empty.txt', size: 0, mimeType: 'text/plain' };
    const first = await app.createUploadSession(upload, owner);
    const existing = await app.completeUploadSession(first, owner);
    const second = await app.createUploadSession(upload, owner);
    const sessionQuery = {
      model: 'uploadSessions', namespace: 'filefn',
      where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: second.uploadSessionId }],
    };
    const readSecondSession = () => database.findOne<UploadSession>(sessionQuery);
    const session = (await readSecondSession())!;
    const original = await app.services.files.getVersion(existing.fileId, existing.versionId, owner);
    await recordDuplicate(second.uploadSessionId, {
      versionId: session.completionVersionId!, storageKey: original.storageKey, unusedKey: session.storageKey,
    });
    if (failure === 'storage delete') {
      vi.spyOn(storage, 'deleteObject').mockRejectedValue(new Error('test delete failure'));
    } else {
      const findMany = database.findMany.bind(database);
      vi.spyOn(database, 'findMany').mockImplementation((query) => {
        if (query.model === 'uploadParts' && query.select?.includes('partNumber')) {
          throw new Error('test part lookup failure');
        }
        return findMany(query);
      });
    }

    const completion = await app.completeUploadSession(second, owner);
    const published = await app.services.files.getVersion(completion.fileId, completion.versionId, owner);
    expect(published.storageKey).toBe(original.storageKey);
    expect(await objects(firstBucket)).toContain(session.storageKey);
    const message = failure === 'storage delete' ? 'Unused stitched upload object remains in storage'
      : 'Upload session cleanup failed; unused stitched objects remain in storage';
    const keys = failure === 'storage delete' ? { key: session.storageKey } : { keys: [session.storageKey] };
    expect(warn).toHaveBeenCalledWith(message, expect.objectContaining({ uploadSessionId: second.uploadSessionId, ...keys }));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('expiry sweep retries'), expect.anything());

    vi.restoreAllMocks();
    await app.deleteFile({ fileId: completion.fileId }, owner);
    expect(await readSecondSession()).toMatchObject({
      completionClaim: 'file-deleted',
      completionPublication: { unusedKeys: [session.storageKey], unusedKeyTargets: { [session.storageKey]: firstBucket } },
    });
    expect(await database.findMany({ ...sessionQuery, model: 'uploadParts' })).toHaveLength(0);

    app.definePolicy(name, { ...policy, storageTarget: currentBucket });
    await put(currentBucket, session.storageKey);
    await app.cleanupExpiredSessions();

    expect(await objects(firstBucket)).not.toContain(session.storageKey);
    expect(await objects(firstBucket)).toContain(original.storageKey);
    expect(await objects(currentBucket)).toContain(session.storageKey);
    expect(await readSecondSession()).toMatchObject({
      completionClaim: 'file-deleted', completionPublication: { unusedKeys: [] },
    });
  });
});
