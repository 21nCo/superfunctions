import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter } from '@superfunctions/storage';
import { expect, it, vi } from 'vitest';
import { uploadText } from '../../tests/local-storage-harness.js';
import { createInspectableMemoryStorage } from '../../tests/workers/memory-storage.js';
import type { StoredFileVersionRecord } from '../files/service.js';
import { createFileFn } from '../index.js';

const content = 'uploaded bytes';
const otherContent = 'unrelated data';

it.each([
  { scenario: 'legacy key with different bytes', recorded: false, copy: otherContent, reuse: false },
  { scenario: 'legacy key with equal bytes', recorded: false, copy: content, reuse: true },
  { scenario: 'legacy key that cannot be read', recorded: false, copy: content, reuse: false, unreadable: true },
  { scenario: 'recorded target', recorded: true, copy: content, reuse: true },
])('publishes the uploaded bytes for a $scenario', async ({ recorded, copy, reuse, unreadable }) => {
  const database = memoryAdapter();
  const durable = createInspectableMemoryStorage();
  const temporary = createInspectableMemoryStorage();
  const storage = createRoutedStorageAdapter({ adapters: { durable: durable.storage, temporary: temporary.storage } });
  const ctx = { principalId: 'test-owner', tenantId: 'test-tenant' };
  const fileFn = createFileFn({
    database,
    storage,
    policies: [{ name: 'docs', storageTarget: 'durable' }],
    dedup: { enabled: true },
  });
  const upload = () => uploadText(fileFn, ctx, 'note.txt', content);
  const findVersion = (versionId: string) => ({
    model: 'fileVersions',
    where: [{ field: 'versionId', operator: 'eq' as const, value: versionId }],
    namespace: 'filefn',
  });
  const first = await upload();
  const prior = (await database.findOne<StoredFileVersionRecord>(findVersion(first.versionId)))!;
  const key = prior.storageKey;
  const target = recorded ? durable : temporary;
  if (!recorded) {
    await database.update({ ...findVersion(first.versionId), data: { storageTarget: null } });
    fileFn.definePolicy('docs', { storageTarget: 'temporary' });
    temporary.objects.set(key, Buffer.from(copy));
  }

  const open = target.storage.openDownloadStream!.bind(target.storage);
  const reads = vi.spyOn(target.storage, 'openDownloadStream').mockImplementation(async (input) => {
    if (unreadable && input.key === key) {
      return new ReadableStream({ start: (controller) => controller.error(new Error('test read failed')) });
    }
    return open(input);
  });
  const stats = vi.spyOn(target.storage, 'statObject');
  const second = await upload();
  const candidateReads = reads.mock.calls.filter(([input]) => input.key === key);
  const candidateStats = stats.mock.calls.filter(([input]) => input.key === key);
  const result = await fileFn.services.files.getDownloadStream(second.fileId, second.versionId, ctx);
  expect(await new Response(result.stream).text()).toBe(content);
  const published = (await database.findOne<StoredFileVersionRecord>(findVersion(second.versionId)))!;
  expect(published.storageTarget).toBe(recorded ? 'durable' : 'temporary');
  expect(published.storageKey === key).toBe(reuse);
  expect(target.objects.keys().sort()).toEqual(reuse ? [key] : [key, published.storageKey].sort());
  expect(candidateReads).toHaveLength(recorded ? 0 : 1);
  expect(candidateStats).toHaveLength(recorded ? 1 : 0);
});
