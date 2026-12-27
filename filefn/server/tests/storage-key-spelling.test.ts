import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter, type StorageAdapter } from '@superfunctions/storage';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFn } from '../src/index.js';
import { deriveImportId } from '../src/ids.js';
import { respelledKey, storageRef } from '../src/storage-references.js';
import { DOCS_POLICY } from './local-storage-harness.js';

const NAMESPACE = 'filefn';
const TEXT = 'hello world!';
const KEY = 'external/a.txt';
const owner = { principalId: 'owner' };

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

const build = (storage: StorageAdapter = createLocalStorageAdapter({ rootDir })) =>
  createFileFn({ database, storage, namespace: NAMESPACE, policies: [DOCS_POLICY] });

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
      return { key: keep(key), size: bytes.byteLength };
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
  it.each(['external//a.txt', 'external///a.txt'])('refuses a new import of %s and names the key to use', async (spelling) => {
    const app = build();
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

  it('refuses it through a routed adapter too', async () => {
    const app = build(createRoutedStorageAdapter({ adapters: { durable: createLocalStorageAdapter({ rootDir }) } }));
    await expect(importKey(app, 'external//a.txt')).rejects.toMatchObject({ details: { storageKey: KEY } });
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

  it('does not take an answer with a prefix of the adapter for a spelling', async () => {
    const { storage } = literalStorage(['root/a.txt'], (key) => `root/${key}`);
    expect(await respelledKey(storage, 'durable', 'a.txt')).toBeUndefined();
    expect(await importKey(build(storage), 'a.txt')).toMatchObject({ created: true });
  });
});
