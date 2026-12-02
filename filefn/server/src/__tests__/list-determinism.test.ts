import { describe, expect, it } from 'vitest';
import { createFileService } from '../files/service.js';
import { createEventEmitter } from '../events.js';
import type { Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import type { FileRecord } from '../index.js';

/** The memory adapter holding `files`; it orders, bounds and filters reads like a store. */
async function createDb(files: FileRecord[]): Promise<Adapter> {
  const db = memoryAdapter();
  await db.createMany({ model: 'files', data: files, namespace: 'filefn' });
  return db;
}

describe('PHASE_03 FILE-001 deterministic list semantics', () => {
  it('TV-FILE-LIST-001: listFiles should enforce stable sort and cursor-based pagination', async () => {
    const service = createFileService({
      db: await createDb([
        {
          fileId: 'file_002',
          currentVersionId: 'ver_002',
          ownerId: 'user_123',
          tenantId: 'org_123',
          visibility: 'private',
          policy: 'user-avatar',
          mimeType: 'image/png',
          size: 20,
          name: 'older.png',
          metadata: {},
          createdAt: '2026-03-20T12:00:00.000Z',
          updatedAt: '2026-03-20T12:00:00.000Z',
        },
        {
          fileId: 'file_003',
          currentVersionId: 'ver_003',
          ownerId: 'user_123',
          tenantId: 'org_123',
          visibility: 'private',
          policy: 'user-avatar',
          mimeType: 'image/png',
          size: 30,
          name: 'newer-b.png',
          metadata: {},
          createdAt: '2026-03-20T12:00:00.000Z',
          updatedAt: '2026-03-20T15:00:00.000Z',
        },
        {
          fileId: 'file_001',
          currentVersionId: 'ver_001',
          ownerId: 'user_123',
          tenantId: 'org_123',
          visibility: 'private',
          policy: 'user-avatar',
          mimeType: 'image/png',
          size: 10,
          name: 'newer-a.png',
          metadata: {},
          createdAt: '2026-03-20T12:00:00.000Z',
          updatedAt: '2026-03-20T15:00:00.000Z',
        },
      ]),
      storage: { capabilities: { signedDownloadUrls: true } } as any,
      events: createEventEmitter(),
      namespace: 'filefn',
    });

    const firstPage = await service.listFiles(
      { principalId: 'user_123', tenantId: 'org_123' },
      { limit: 2 }
    );

    expect(firstPage.files.map((file) => file.fileId)).toEqual(['file_001', 'file_003']);

    const secondPage = await service.listFiles(
      { principalId: 'user_123', tenantId: 'org_123' },
      { limit: 2, cursor: firstPage.nextCursor }
    );

    expect(secondPage.files.map((file) => file.fileId)).toEqual(['file_002']);
  });
});
