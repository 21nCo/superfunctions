import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter } from '@superfunctions/storage';
import { expect, it, vi } from 'vitest';
import { createFileFn, type FileFnConfig, type Policy } from '../index.js';
import type { StoredFileVersionRecord } from '../files/service.js';
import { uploadText } from '../../tests/local-storage-harness.js';
import { createInspectableMemoryStorage } from '../../tests/workers/memory-storage.js';

const owner = { principalId: 'owner', tenantId: 'tenant' };
const namespace = 'filefn';
const text = 'same bytes';
const where = (field: string, value: string) => [{ field, operator: 'eq' as const, value }];

const policies: Policy[] = [{ name: 'keep', storageTarget: 'durable' }, { name: 'stage', storageTarget: 'temporary' }];

type Stores = 'one store' | 'named stores';

function setup(stores: Stores = 'named stores', overrides: Partial<FileFnConfig> = {}) {
  const database = memoryAdapter();
  const { storage: store, objects } = createInspectableMemoryStorage();
  const storage = stores === 'one store' ? store : createRoutedStorageAdapter({
    adapters: { durable: store, temporary: createInspectableMemoryStorage().storage },
  });
  const fileFn = createFileFn({ database, storage, namespace, policies, ...overrides });
  const upload = (policy = 'keep') => uploadText(fileFn, owner, 'note.txt', text, policy, {});
  const version = async (versionId: string) =>
    (await database.findOne<StoredFileVersionRecord>({ model: 'fileVersions', where: where('versionId', versionId), namespace }))!;
  const remove = (fileId: string) => fileFn.deleteFile({ fileId }, owner);
  const read = async (fileId: string) =>
    new Response((await fileFn.services.files.getDownloadStream(fileId, undefined, owner)).stream).text();
  const rows = (model: string) => database.findMany<Record<string, unknown>>({ model, where: [], namespace });
  return { database, objects, fileFn, upload, version, remove, read, rows };
}

it('keeps a stored copy for every upload with dedup.enabled, records checksums and says so once', async () => {
  const warn = vi.fn();
  const { upload, version, objects, remove, read } = setup('named stores', {
    dedup: { enabled: true }, observability: { logger: { warn } },
  });
  const first = await upload();
  const second = await upload();
  const stored = [await version(first.versionId), await version(second.versionId)];
  expect(stored[0].storageKey).not.toBe(stored[1].storageKey);
  expect(stored[0].checksumSha256Base64).toEqual(expect.any(String));
  expect(stored[1].checksumSha256Base64).toBe(stored[0].checksumSha256Base64);
  expect([...objects.keys()].sort()).toEqual(stored.map(({ storageKey }) => storageKey).sort());
  expect(warn.mock.calls.filter((call) => JSON.stringify(call).includes('dedup.enabled'))).toHaveLength(1);

  await remove(first.fileId);
  expect(await read(second.fileId)).toBe(text);
});

it.each<Stores>(['one store', 'named stores'])('keeps an object that a publication of an earlier server took over but has not finished (%s)', async (stores) => {
  const { database, fileFn, upload, version, remove, read, rows } = setup(stores);
  const source = await upload();
  const { storageKey } = await version(source.versionId);
  const create = database.create.bind(database);
  const pause = vi.spyOn(database, 'create').mockImplementation(async (query) => {
    if (query.model === 'fileVersions') throw new Error('test interrupted version insert');
    return create(query);
  });
  await expect(upload()).rejects.toThrow('test interrupted version insert');
  pause.mockRestore();
  const session = (await rows('uploadSessions')).find(({ status }) => status === 'publishing')!;
  const publication = session.completionPublication as { storageKey: string };
  await database.update({
    model: 'uploadSessions', where: where('uploadSessionId', session.uploadSessionId as string), namespace,
    data: { completionPublication: { ...publication, storageKey, unusedKeys: [publication.storageKey] } },
  });

  await remove(source.fileId);
  const { fileId } = await fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId as string }, owner);
  expect(await read(fileId)).toBe(text);
});

it.each([['keep', 'stage'], ['stage', 'keep']])('keeps a copy an earlier server shared in one store until its last file is deleted (%s first)', async (...order) => {
  const { database, objects, upload, version, remove, read } = setup('one store');
  const files = { keep: await upload('keep'), stage: await upload('stage') };
  const { storageKey } = await version(files.keep.versionId);
  objects.delete((await version(files.stage.versionId)).storageKey);
  // An earlier server recorded no target; the policy of one file has moved since.
  for (const { versionId } of Object.values(files)) {
    await database.update({ model: 'fileVersions', where: where('versionId', versionId), data: { storageKey, storageTarget: null }, namespace });
  }
  const [first, last] = order.map((policy) => files[policy as keyof typeof files]);

  await remove(first.fileId);
  expect(await read(last.fileId)).toBe(text);
  await remove(last.fileId);
  expect(objects.has(storageKey)).toBe(false);
});

it('writes the dedup message to the console without a host logger', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  setup('named stores', { dedup: { enabled: true } });
  const messages = warn.mock.calls.filter(([line]) => String(line).includes('dedup.enabled'));
  warn.mockRestore();
  expect(messages).toHaveLength(1);
});

it.each([
  ['has no warn', {}],
  ['throws from warn', { warn: () => { throw new Error('test logger unavailable'); } }],
])('starts and gives the dedup message to info when the host logger %s', (_case, logger) => {
  const info = vi.fn();
  setup('named stores', { dedup: { enabled: true }, observability: { logger: { ...logger, info } } });
  expect(info.mock.calls.filter(([message]) => String(message).includes('dedup.enabled'))).toHaveLength(1);
});
