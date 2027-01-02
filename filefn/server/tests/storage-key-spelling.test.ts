import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter, type StorageAdapter, type StorageObjectStat } from '@superfunctions/storage';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFn, type QuotaProvider } from '../src/index.js';
import { deriveImportId } from '../src/ids.js';
import { storageRef } from '../src/storage-references.js';
import { DOCS_POLICY } from './local-storage-harness.js';

const NAMESPACE = 'filefn';
const TEXT = 'hello world!';
const KEY = 'external/a.txt';
const owner = { principalId: 'owner' };
const CHANGED_AT = '2020-01-01T00:00:00.000Z';

let rootDir: string;
let database: Adapter;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'filefn-spelling-'));
  database = memoryAdapter();
  await store(KEY);
});

afterEach(() => rm(rootDir, { recursive: true, force: true }));

async function store(key: string) {
  await mkdir(dirname(join(rootDir, key)), { recursive: true });
  await writeFile(join(rootDir, key), TEXT);
}

const stored = (key = KEY) => access(join(rootDir, key)).then(() => true, () => false);

const build = (storage: StorageAdapter = createLocalStorageAdapter({ rootDir }), quota?: QuotaProvider) =>
  createFileFn({ database, storage, quota, namespace: NAMESPACE, policies: [DOCS_POLICY] });

type App = ReturnType<typeof build>;

const importKey = (app: App, storageKey: string) => app.services.files.importObject({
  storageKey, principalId: owner.principalId, tenantId: null, fileName: 'a.txt', mimeType: 'text/plain', size: TEXT.length, policy: 'docs',
});

const read = async (app: App, fileId: string) =>
  new Response((await app.services.files.getDownloadStream(fileId, undefined, owner)).stream).text();

/** The file row an earlier server wrote before its import finished. */
async function unfinishedImport(storageKey: string): Promise<string> {
  const fileId = deriveImportId('file', storageRef('durable', storageKey));
  const versionId = deriveImportId('ver', storageRef('durable', storageKey));
  const createdAt = '2020-01-01T00:00:00.000Z';
  const common = { fileId, tenantId: null, mimeType: 'text/plain', size: TEXT.length, createdAt };
  await database.create({
    model: 'files',
    data: { ...common, currentVersionId: versionId, ownerId: owner.principalId, visibility: 'private', policy: 'docs', name: 'a.txt', metadata: {}, updatedAt: createdAt },
    namespace: NAMESPACE,
  });
  return fileId;
}

/** In-memory storage that takes every key literally, as S3 and R2 do, or rewrites it with `keep`. */
function literalStorage(keys: string[], keep = (key: string) => key) {
  const objects = new Map(keys.map((key) => [key, new TextEncoder().encode(TEXT)]));
  const missing = (key: string) => Object.assign(new Error('Object not found'), { code: 'STORAGE_NOT_FOUND', key: keep(key) });
  const storage: StorageAdapter = {
    name: 'memory-test',
    capabilities: { signedUploadUrls: false, signedDownloadUrls: false, multipart: false, proxyStreamingUpload: true, proxyStreamingDownload: true },
    async statObject({ key }) {
      const bytes = objects.get(keep(key));
      if (!bytes) throw missing(key);
      return { key: keep(key), size: bytes.byteLength, lastModifiedAt: CHANGED_AT, etag: 'test-etag' };
    },
    async deleteObject({ key }) { objects.delete(keep(key)); },
    async openDownloadStream({ key }) {
      const bytes = objects.get(keep(key));
      if (!bytes) throw missing(key);
      return new Blob([bytes]).stream();
    },
  };
  return { storage, objects };
}

const ignoresCase = () => stored(KEY.toUpperCase());

describe('importObject with a key the adapter rewrites', () => {
  it.each([
    { spelling: 'external//a.txt', route: 'local' },
    { spelling: 'external///a.txt', route: 'local' },
    { spelling: 'external//a.txt', route: 'routed' },
  ])('refuses a new import of $spelling on $route storage and names the key to use', async ({ spelling, route }) => {
    const local = createLocalStorageAdapter({ rootDir });
    const app = build(route === 'routed' ? createRoutedStorageAdapter({ adapters: { durable: local } }) : local);
    const { file } = await importKey(app, KEY);
    await expect(importKey(app, spelling)).rejects.toMatchObject({
      code: 'FILEFN_INVALID_REQUEST',
      status: 400,
      message: expect.stringContaining(`"${KEY}"`),
      details: { field: 'storageKey', storageKey: KEY },
    });
    expect(await database.findMany({ model: 'files', where: [], namespace: NAMESPACE })).toHaveLength(1);
    expect(await database.findMany({ model: 'fileVersions', where: [], namespace: NAMESPACE })).toHaveLength(1);
    expect(await read(app, file.fileId)).toBe(TEXT);
    await app.services.files.deleteFile(file.fileId, owner);
    expect(await stored()).toBe(false);
  });

  it('refuses another letter case where the file system ignores it', async (test) => {
    if (!(await ignoresCase())) test.skip();
    await expect(importKey(build(), 'External/A.txt')).rejects.toMatchObject({ details: { storageKey: KEY } });
  });

  it.each([
    { route: 'local', replacement: null },
    { route: 'local', replacement: KEY },
    { route: 'local', replacement: 'external/A.txt' },
    { route: 'routed', replacement: 'external/A.txt' },
  ])('refuses the alias after one $route stat if the object is removed or replaced ($replacement)', async ({ route, replacement }) => {
    const storage = createLocalStorageAdapter({ rootDir });
    const stat = storage.statObject.bind(storage);
    const spelling = 'external//a.txt';
    const statObject = vi.spyOn(storage, 'statObject').mockImplementation(async (input) => {
      // Simulate a case-insensitive lookup of the replacement on any host.
      if (input.key === KEY && replacement) return stat({ key: replacement });
      const result = await stat(input);
      if (input.key === spelling) {
        await rm(join(rootDir, KEY));
        if (replacement) await store(replacement);
      }
      return result;
    });
    const app = build(route === 'routed' ? createRoutedStorageAdapter({ adapters: { durable: storage } }) : storage);
    await expect(importKey(app, spelling)).rejects.toMatchObject({ code: 'FILEFN_INVALID_REQUEST', details: { storageKey: KEY } });
    expect(statObject.mock.calls.map(([input]) => input.key)).toEqual([spelling]);
    expect(await database.findMany({ model: 'files', where: [], namespace: NAMESPACE })).toHaveLength(0);
    expect(await database.findMany({ model: 'fileVersions', where: [], namespace: NAMESPACE })).toHaveLength(0);
  });

  it('still returns or resumes an import registered under such a key, for its owner and tenant only', async () => {
    const app = build();
    const fileId = await unfinishedImport('external//a.txt');
    const input = { storageKey: 'external//a.txt', principalId: owner.principalId, tenantId: null, fileName: 'a.txt', mimeType: 'text/plain', size: TEXT.length, policy: 'docs' };
    for (const scope of [{ principalId: 'other' }, { tenantId: 'other-tenant' }]) {
      await expect(app.services.files.importObject({ ...input, ...scope })).rejects.toMatchObject({ code: 'FILEFN_INVALID_REQUEST' });
    }
    expect(await importKey(app, 'external//a.txt')).toMatchObject({ created: true, file: { fileId }, version: { storageKey: 'external//a.txt' } });
    expect(await importKey(app, 'external//a.txt')).toMatchObject({ created: false, file: { fileId } });
    expect(await read(app, fileId)).toBe(TEXT);
  });
});

describe('an adapter that takes keys literally', () => {
  it('keeps such keys apart on an adapter that does', async () => {
    const keys = [KEY, 'external//a.txt', 'External/A.txt'];
    const { storage, objects } = literalStorage(keys);
    const app = build(storage);
    const statObject = vi.spyOn(storage, 'statObject');
    const fileIds: string[] = [];
    for (const key of keys) fileIds.push((await importKey(app, key)).file.fileId);
    expect(statObject.mock.calls.map(([input]) => input.key)).toEqual(keys);
    for (const [index, fileId] of fileIds.entries()) {
      expect(await read(app, fileId)).toBe(TEXT);
      await app.services.files.deleteFile(fileId, owner);
      expect([...objects.keys()]).toEqual(keys.slice(index + 1));
    }
  });
});

describe('an adapter that rewrites keys in its own way', () => {
  const PLAIN = 'external/a b.txt';
  const ENCODED = 'external/a%20b.txt';

  it('refuses a new import of a key it rewrites', async () => {
    const { storage } = literalStorage([PLAIN], decodeURIComponent);
    await expect(importKey(build(storage), ENCODED)).rejects.toMatchObject({ details: { storageKey: PLAIN } });
  });

  it.each(['first stat', 'recheck'])('refuses an unfinished import of its own when the %s reveals an upload key', async (when) => {
    const uploadKey = `external/a.txt.c${'0'.repeat(12)}`;
    const fileId = await unfinishedImport(ENCODED);
    const { storage } = literalStorage([uploadKey], (key) => key === ENCODED ? uploadKey : key);
    if (when === 'recheck') {
      const stat = storage.statObject.bind(storage);
      vi.spyOn(storage, 'statObject').mockImplementationOnce(async (input) => ({ ...await stat(input), key: PLAIN }));
    }

    await expect(importKey(build(storage), ENCODED)).rejects.toMatchObject({
      code: 'FILEFN_INVALID_REQUEST',
      message: expect.stringContaining('belongs to a FileFn upload'),
    });
    expect(await database.findMany({ model: 'files', where: [], namespace: NAMESPACE })).toMatchObject([{ fileId }]);
    expect(await database.findMany({ model: 'fileVersions', where: [], namespace: NAMESPACE })).toHaveLength(0);
  });

  it('reports the requested key missing when the unmarked probe and recheck both miss', async () => {
    const { storage, objects } = literalStorage([PLAIN], decodeURIComponent);
    const stat = storage.statObject.bind(storage);
    vi.spyOn(storage, 'statObject').mockImplementation((input) => {
      if (input.key === PLAIN) objects.delete(PLAIN);
      return stat(input);
    });
    await expect(importKey(build(storage), ENCODED)).rejects.toMatchObject({ status: 404, details: { storageKey: ENCODED } });
    expect(await database.findMany({ model: 'files', where: [], namespace: NAMESPACE })).toHaveLength(0);
    expect(await database.findMany({ model: 'fileVersions', where: [], namespace: NAMESPACE })).toHaveLength(0);
  });

  it('imports a logical key through a wrapper that forwards a local spelling marker for its private key', async () => {
    const local = createLocalStorageAdapter({ rootDir });
    await store('uploads/a.txt');
    const storage: StorageAdapter = {
      ...local,
      statObject: async ({ key }) => ({ ...await local.statObject({ key: `uploads//${key}` }), etag: 'test-etag' }),
    };
    await expect(importKey(build(storage), 'a.txt')).resolves.toMatchObject({ created: true, version: { storageKey: 'a.txt' } });
  });

  it.each([
    { error: { code: 'STORAGE_NOT_FOUND', key: 'root/root/a.txt' }, recheck: true },
    { error: { code: 'STORAGE_NOT_FOUND', key: 'root/a.txt' }, recheck: true },
    { error: { statusCode: 404, Key: 'root/a.txt' }, recheck: true },
    { error: { code: 'STORAGE_INVALID_KEY', key: 'root/a.txt' }, recheck: false },
  ])('imports a logical key when its physical key returns $error', async ({ error, recheck }) => {
    const { storage } = literalStorage(['root/a.txt'], (input) => `root/${input}`);
    const stat = storage.statObject.bind(storage);
    const statObject = vi.spyOn(storage, 'statObject').mockImplementation(async (input) => {
      if (input.key === 'root/a.txt') throw Object.assign(new Error('Cannot use the physical key'), error);
      return stat(input);
    });
    const app = build(storage);
    const { file, version, created } = await importKey(app, 'a.txt');
    expect(created).toBe(true);
    expect(version.storageKey).toBe('a.txt');
    const expectedKeys = ['a.txt', 'root/a.txt'];
    if (recheck) expectedKeys.push('a.txt');
    expect(statObject.mock.calls.map(([input]) => input.key)).toEqual(expectedKeys);
    expect(await read(app, file.fileId)).toBe(TEXT);
  });

  /**
   * Storage that keeps `a.txt` under a private key and gives `answers` for `a.txt` in turn. Asked for
   * the private key, it answers with `thirdKey`, or finds nothing when there is none.
   */
  function privateKeyStorage(answers: Array<Partial<StorageObjectStat>>, thirdKey?: string) {
    const { storage } = literalStorage(['root/a.txt'], (input) => `root/${input}`);
    const left = [...answers];
    const statObject = vi.spyOn(storage, 'statObject').mockImplementation(async ({ key }) => {
      const answer = key === 'a.txt' ? left.shift() : thirdKey && { lastModifiedAt: CHANGED_AT, key: thirdKey };
      if (!answer) throw Object.assign(new Error('Object not found'), { code: 'STORAGE_NOT_FOUND' });
      return { key: 'root/a.txt', size: TEXT.length, ...answer };
    });
    return { storage, asked: () => statObject.mock.calls.map(([input]) => input.key) };
  }

  const FIRST = { lastModifiedAt: CHANGED_AT, etag: 'first' };
  const LATER = '2020-01-01T00:00:01.000Z';
  const THIRD_KEY = 'root/root/a.txt';

  async function expectRefused(storage: StorageAdapter) {
    await expect(importKey(build(storage), 'a.txt')).rejects.toMatchObject({
      code: 'FILEFN_INVALID_REQUEST', message: expect.stringContaining('try again'), details: { field: 'storageKey' },
    });
    expect(await database.findMany({ model: 'files', where: [], namespace: NAMESPACE })).toHaveLength(0);
    expect(await database.findMany({ model: 'fileVersions', where: [], namespace: NAMESPACE })).toHaveLength(0);
  }

  it.each<{ change: string; answers: Array<Partial<StorageObjectStat>>; thirdKey?: string }>([
    { change: 'other bytes', answers: [FIRST, { lastModifiedAt: LATER, etag: 'second' }] },
    { change: 'the same bytes at a later time', answers: [FIRST, { ...FIRST, lastModifiedAt: LATER }] },
    { change: 'other bytes at the same time', answers: [FIRST, { ...FIRST, etag: 'second' }] },
    { change: 'another size at first', answers: [{ ...FIRST, size: 1 }, FIRST] },
    { change: 'another reported key', answers: [FIRST, { ...FIRST, key: 'root/A.txt' }] },
    { change: 'no time in either answer', answers: [{ etag: 'first' }, { etag: 'first' }] },
    { change: 'no time in the first answer', answers: [{ etag: 'first' }, FIRST] },
    { change: 'no time in the second answer', answers: [FIRST, { etag: 'first' }] },
    { change: 'no etag in either answer', answers: [{ lastModifiedAt: CHANGED_AT }, { lastModifiedAt: CHANGED_AT }] },
    { change: 'an etag in the second answer only', answers: [{ lastModifiedAt: CHANGED_AT }, FIRST] },
    { change: 'other bytes and the reported key a third key', answers: [FIRST, { lastModifiedAt: LATER, etag: 'second' }], thirdKey: THIRD_KEY },
  ])('refuses a new import and writes nothing when the second answer shows $change', async ({ answers, thirdKey }) => {
    const { storage, asked } = privateKeyStorage(answers, thirdKey);
    await expectRefused(storage);
    expect(asked()).toEqual(['a.txt', 'root/a.txt', 'a.txt']);
  });

  it('refuses a new import when both answers are one object the adapter changes in between', async () => {
    const { storage } = literalStorage(['root/a.txt'], (input) => `root/${input}`);
    const shown: StorageObjectStat = { key: 'root/a.txt', size: TEXT.length, ...FIRST };
    vi.spyOn(storage, 'statObject').mockImplementation(async ({ key }) => {
      if (key === 'a.txt') return shown;
      Object.assign(shown, { lastModifiedAt: LATER, etag: 'second' });
      throw Object.assign(new Error('Object not found'), { code: 'STORAGE_NOT_FOUND' });
    });
    await expectRefused(storage);
  });

  it.each([
    { reported: 'finds nothing', thirdKey: undefined },
    { reported: 'answers with a third key', thirdKey: THIRD_KEY },
  ])('imports a logical key when both answers show the same object and the reported key $reported', async ({ thirdKey }) => {
    const { storage, asked } = privateKeyStorage([FIRST, FIRST], thirdKey);
    await expect(importKey(build(storage), 'a.txt')).resolves.toMatchObject({ created: true, version: { storageKey: 'a.txt' } });
    expect(asked()).toEqual(['a.txt', 'root/a.txt', 'a.txt']);
  });

  it('still resumes an unfinished import of its own when the answers give no time', async () => {
    const fileId = await unfinishedImport('a.txt');
    const { storage } = privateKeyStorage([{}, {}]);
    await expect(importKey(build(storage), 'a.txt')).resolves.toMatchObject({ created: true, file: { fileId } });
  });

  it('keeps the resumed version and its usage when all confirmation reads fail', async () => {
    const fileId = await unfinishedImport('a.txt');
    const { storage } = privateKeyStorage([{}, {}]);
    const recordUsage = vi.fn(async () => {});
    const failure = new Error('Cannot read the import claim');
    const base = database;
    let versionWritten = false;
    let failedReads = 0;
    database = {
      ...base,
      async create(input) {
        const row = await base.create(input);
        if (input.model === 'fileVersions') versionWritten = true;
        return row;
      },
      async findOne(input) {
        if (versionWritten && input.model === 'files' && failedReads < 3) {
          failedReads++;
          throw failure;
        }
        return base.findOne(input);
      },
    };
    const app = build(storage, {
      checkQuota: async () => ({ allowed: true, current: 0, limit: TEXT.length }),
      recordUsage,
    });

    await expect(importKey(app, 'a.txt')).rejects.toBe(failure);
    expect(failedReads).toBe(3);
    expect(await base.findMany({ model: 'fileVersions', where: [], namespace: NAMESPACE })).toMatchObject([{ fileId }]);
    await expect(importKey(app, 'a.txt')).resolves.toMatchObject({ created: false, file: { fileId } });
    expect(recordUsage.mock.calls).toEqual([[expect.objectContaining({ bytes: TEXT.length })]]);
  });

  it.each([
    { key: ENCODED, code: 'STORAGE_INVALID_KEY' },
    { key: PLAIN, code: 'EIO' },
  ])('propagates $code when statting $key', async ({ key, code }) => {
    const failure = Object.assign(new Error('Cannot stat the key'), { code });
    const { storage } = literalStorage([PLAIN], (input) => {
      if (input === key) throw failure;
      return decodeURIComponent(input);
    });
    await expect(importKey(build(storage), ENCODED)).rejects.toBe(failure);
    expect(await database.findMany({ model: 'files', where: [], namespace: NAMESPACE })).toHaveLength(0);
  });
});
